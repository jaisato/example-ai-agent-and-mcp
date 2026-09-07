import type { Server } from "node:http";
import type { Logger } from "../shared/logger.js";

export interface ShutdownDeps {
  server: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">;
  mcp: { stop(): Promise<void> };
  /** The task store, closed last so an in-flight request can still write to it. */
  tasks?: { close(): void };
  logger: Logger;
  /** Hard deadline for the whole shutdown, in ms; past it the process exits 1. */
  timeoutMs: number;
  exit: (code: number) => void;
}

export type Shutdown = (signal: string) => Promise<void>;

/**
 * How long the hard stop still gives the MCP child before exiting anyway.
 *
 * Short, because this path exists precisely because something is not finishing:
 * long enough for a child to notice its stdio close and go, and not long enough
 * to matter next to the shutdown budget it has already overrun.
 */
const HARD_STOP_MCP_MS = 2000;

/**
 * Graceful shutdown: stop accepting connections, let in-flight requests
 * finish, stop the MCP child, close the task store, exit 0.
 *
 * Idempotent: a second SIGTERM - an orchestrator's retry, an operator's
 * ctrl-c twice - joins the shutdown already in progress instead of starting
 * another and racing it to `process.exit`. Bounded: if a request will not
 * finish, the hard timeout closes what is left and exits 1, so a stuck process
 * cannot sit on its termination signal until the orchestrator escalates to
 * SIGKILL - at which point nothing gets to clean up at all.
 */
export function createShutdown(deps: ShutdownDeps): Shutdown {
  let inProgress: Promise<void> | undefined;
  return (signal) => {
    if (inProgress) {
      deps.logger.warn({ signal }, "shutdown already in progress");
      return inProgress;
    }
    inProgress = run(signal, deps);
    return inProgress;
  };
}

async function run(signal: string, deps: ShutdownDeps): Promise<void> {
  const { server, mcp, tasks, logger, timeoutMs, exit } = deps;
  logger.info({ signal, timeoutMs }, "shutting down");

  let exited = false;
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  /**
   * The hard stop still takes the MCP child down before it goes.
   *
   * Node does not terminate a spawned child when its parent exits, so a server
   * command that outlives its stdio - anything that does not quit on EOF - was
   * orphaned by the bare exit here and kept running for as long as the machine
   * did. Inside a container that kills the whole process group nobody notices;
   * run directly, that is a process nothing ever reaps.
   *
   * Bounded in its turn, because this path is reached exactly when something is
   * refusing to finish, and waiting on the child would be one more thing to
   * hang on. The exit happens either way.
   */
  const stopMcpThenExit = async (): Promise<void> => {
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      giveUp = setTimeout(resolve, Math.min(HARD_STOP_MCP_MS, timeoutMs));
    });

    await Promise.race([
      mcp.stop().catch((err: unknown) => {
        logger.warn({ err }, "stopping the MCP server failed");
      }),
      grace,
    ]);

    clearTimeout(giveUp);
    finish(1);
  };

  const hardStop = setTimeout(() => {
    logger.error({ timeoutMs }, "shutdown timed out; closing the remaining connections");
    server.closeAllConnections();
    void stopMcpThenExit();
  }, timeoutMs);
  hardStop.unref();

  // close() stops the listener and calls back once every connection has
  // ended. Idle keep-alive connections would hold that up until the client
  // dropped them, so they are cut straight away; requests in flight complete.
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
  await mcp.stop().catch((err: unknown) => {
    logger.warn({ err }, "stopping the MCP server failed");
  });
  // Last: a persistent store has a file handle and a WAL to check-point, and
  // nothing may still be mid-write by the time it goes.
  try {
    tasks?.close();
  } catch (err) {
    logger.warn({ err }, "closing the task store failed");
  }
  clearTimeout(hardStop);
  logger.info("shutdown complete");
  finish(0);
}

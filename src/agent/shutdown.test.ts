import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, Agent, type Server } from "node:http";
import { buildServer } from "./server.js";
import { InMemoryTaskStore } from "./task-store.js";
import { buildAgentCard } from "./agent-card.js";
import { createShutdown } from "./shutdown.js";
import type { AgentExecutor, ExecutorResult } from "./executor.js";
import type { Logger } from "../shared/logger.js";

type MockLogger = Logger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

function makeLogger(): MockLogger {
  // `child()` returns the same double, so a request-scoped child logger's
  // lines land on these spies too.
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as MockLogger;
}

function answer(text: string): ExecutorResult {
  return {
    text,
    toolCalls: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      calls: 0,
    },
    stopReason: "end_turn",
    truncated: false,
  };
}

const RPC_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "message/send",
  params: { message: { messageId: "m1", role: "user", parts: [{ kind: "text", text: "hi" }] } },
});

/** A real HTTP server on an ephemeral port, whose executor resolves when the test says so. */
async function liveServer() {
  let release: ((result: ExecutorResult) => void) | undefined;
  const run = vi.fn(
    () =>
      new Promise<ExecutorResult>((resolve) => {
        release = resolve;
      }),
  );
  const app = buildServer({
    card: buildAgentCard("http://localhost"),
    executor: { run } as unknown as AgentExecutor,
    tasks: new InMemoryTaskStore(),
    logger: makeLogger(),
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  return { server, base, run, release: (r: ExecutorResult) => release?.(r) };
}

/** One request over a keep-alive agent, so the connection stays open afterwards. */
function keepAliveGet(base: string, path: string, agent: Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { agent }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("createShutdown", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("lets an in-flight request finish, then stops the MCP child and exits 0", async () => {
    const { server, base, run, release } = await liveServer();
    servers.push(server);
    const logger = makeLogger();
    const exit = vi.fn();
    const mcp = { stop: vi.fn().mockResolvedValue(undefined) };

    const pending = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    const shutdown = createShutdown({ server, mcp, logger, timeoutMs: 5_000, exit });
    const done = shutdown("SIGTERM");

    // The listener is closed immediately: new connections are refused...
    await expect(fetch(`${base}/healthz`)).rejects.toThrow();
    // ...while the request already in flight still completes.
    expect(exit).not.toHaveBeenCalled();
    release(answer("late answer"));
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { status: { state: string } } };
    expect(body.result.status.state).toBe("completed");

    await done;
    expect(mcp.stop).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(exit).toHaveBeenCalledOnce();
  });

  it("does not wait for idle keep-alive connections", async () => {
    const { server, base } = await liveServer();
    servers.push(server);
    const agent = new Agent({ keepAlive: true });
    expect(await keepAliveGet(base, "/healthz", agent)).toBe(200);

    const exit = vi.fn();
    const started = Date.now();
    await createShutdown({
      server,
      mcp: { stop: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      timeoutMs: 5_000,
      exit,
    })("SIGTERM");

    // Without closeIdleConnections() this waits for the keep-alive timeout.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(exit).toHaveBeenCalledWith(0);
    agent.destroy();
  });

  it("is idempotent: a second signal joins the shutdown in progress", async () => {
    const { server } = await liveServer();
    servers.push(server);
    const logger = makeLogger();
    const exit = vi.fn();
    const mcp = { stop: vi.fn().mockResolvedValue(undefined) };
    const shutdown = createShutdown({ server, mcp, logger, timeoutMs: 5_000, exit });

    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT");
    expect(second).toBe(first);
    await first;

    expect(logger.warn).toHaveBeenCalledWith({ signal: "SIGINT" }, "shutdown already in progress");
    expect(mcp.stop).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("forces the exit with code 1 when a request never finishes", async () => {
    const { server, base, run } = await liveServer();
    servers.push(server);
    const logger = makeLogger();
    const exit = vi.fn();

    // Settles to the outcome either way, so the rejection that the forced close
    // causes is handled the moment it happens rather than after the assertions.
    const outcome = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    }).then(
      (res) => ({ answered: true as const, status: res.status }),
      (err: unknown) => ({ answered: false as const, err }),
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    const shutdown = createShutdown({
      server,
      mcp: { stop: vi.fn().mockResolvedValue(undefined) },
      logger,
      timeoutMs: 50,
      exit,
    });
    void shutdown("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(logger.error).toHaveBeenCalledWith(
      { timeoutMs: 50 },
      expect.stringMatching(/timed out/),
    );
    // The stuck request was cut, not answered.
    expect((await outcome).answered).toBe(false);
  });

  /**
   * Node does not take a spawned child down with its parent, so a `process.exit`
   * here left an MCP server command that does not quit on EOF running for as
   * long as the machine did. Inside a container that kills the process group
   * nobody notices; run directly, that is a process nothing ever reaps.
   */
  it("stops the MCP child before the forced exit, not after it", async () => {
    const { server, base, run } = await liveServer();
    servers.push(server);
    const order: string[] = [];
    const exit = vi.fn(() => {
      order.push("exit");
    });
    const stop = vi.fn(() => {
      order.push("stop");
      return Promise.resolve();
    });

    const outcome = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    }).then(
      () => ({ answered: true as const }),
      (err: unknown) => ({ answered: false as const, err }),
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    void createShutdown({
      server,
      mcp: { stop },
      logger: makeLogger(),
      timeoutMs: 50,
      exit,
    })("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    // Twice, sometimes: cutting the connections lets the graceful path finish
    // too, and it stops the child on its way past. stop() is idempotent, so
    // what matters is that one of them came before the exit.
    expect(stop).toHaveBeenCalled();
    expect(order.indexOf("stop")).toBeLessThan(order.indexOf("exit"));
    expect((await outcome).answered).toBe(false);
  });

  /**
   * The tidy exit code cannot be reported for a shutdown that timed out.
   *
   * Cutting the connections is what releases the `server.close()` await, so
   * from that moment the graceful path runs beside the hard stop. It called
   * `mcp.stop()` again; the real client clears its connection before awaiting
   * the child, so that second call returns at once and `finish(0)` beat the
   * hard stop's `finish(1)` - a failed shutdown reported as clean, while the
   * child was still being reaped. One shared stop, and the exit code belongs
   * to the deadline that passed.
   */
  it("exits 1 even when the graceful path finishes behind the hard stop", async () => {
    const { server, base, run } = await liveServer();
    servers.push(server);
    const exit = vi.fn();
    let calls = 0;
    // The real client's shape: the first stop reaps the child, a second one
    // finds nothing left to do and returns immediately.
    const stop = vi.fn(() =>
      ++calls === 1 ? new Promise<void>((resolve) => setTimeout(resolve, 300)) : Promise.resolve(),
    );

    const outcome = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    }).then(
      () => ({ answered: true as const }),
      (err: unknown) => ({ answered: false as const, err }),
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    void createShutdown({
      server,
      mcp: { stop },
      logger: makeLogger(),
      timeoutMs: 20,
      exit,
    })("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 2_000 });
    expect(exit).toHaveBeenCalledWith(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect((await outcome).answered).toBe(false);
  });

  /**
   * The store is closed on the forced path too, not only on the tidy one.
   *
   * Closing it was the graceful path's last step, behind `await stopMcp()`,
   * and the hard stop raced that same stop against a short grace before
   * exiting: a child that took longer than the grace to go meant `exit(1)`
   * came first, and `process.exit` runs nothing that was still queued behind
   * it. A SQLite store then lost its clean close - its WAL left for the next
   * open to recover - precisely on the shutdowns that were already going
   * badly, while the docblock promised the store especially would be seen to.
   */
  it("closes the task store before the forced exit as well", async () => {
    const { server, base, run } = await liveServer();
    servers.push(server);
    const order: string[] = [];
    const exit = vi.fn(() => {
      order.push("exit");
    });
    const close = vi.fn(() => {
      order.push("close");
    });
    let calls = 0;
    // A child that takes longer to stop than the hard stop is willing to wait.
    const stop = vi.fn(() =>
      ++calls === 1 ? new Promise<void>((resolve) => setTimeout(resolve, 300)) : Promise.resolve(),
    );

    const outcome = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    }).then(
      () => ({ answered: true as const }),
      (err: unknown) => ({ answered: false as const, err }),
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    void createShutdown({
      server,
      mcp: { stop },
      tasks: { close },
      logger: makeLogger(),
      timeoutMs: 20,
      exit,
    })("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 2_000 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(order.indexOf("close")).toBeLessThan(order.indexOf("exit"));
    expect((await outcome).answered).toBe(false);
  });

  /** And it is still bounded: a child that will not go does not hold the exit. */
  it("exits anyway when the MCP child will not stop", async () => {
    const { server, base, run } = await liveServer();
    servers.push(server);
    const exit = vi.fn();

    const outcome = fetch(`${base}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: RPC_BODY,
    }).then(
      () => ({ answered: true as const }),
      (err: unknown) => ({ answered: false as const, err }),
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    void createShutdown({
      server,
      mcp: { stop: () => new Promise<void>(() => undefined) },
      logger: makeLogger(),
      timeoutMs: 20,
      exit,
    })("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 2_000 });
    expect((await outcome).answered).toBe(false);
  });

  it("still exits 0 when stopping the MCP child fails", async () => {
    const { server } = await liveServer();
    servers.push(server);
    const logger = makeLogger();
    const exit = vi.fn();
    await createShutdown({
      server,
      mcp: { stop: vi.fn().mockRejectedValue(new Error("EPIPE")) },
      logger,
      timeoutMs: 5_000,
      exit,
    })("SIGTERM");

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringMatching(/MCP server failed/),
    );
    expect(exit).toHaveBeenCalledWith(0);
  });
});

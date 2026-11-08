import "dotenv/config";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { Express } from "express";
import { createLogger, type Logger } from "../shared/logger.js";
import { durationEnv, numberEnv, portEnv, trustProxyEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import { buildAgentCard } from "./agent-card.js";
import {
  AgentExecutor,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_TURNS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
} from "./executor.js";
import type { ToolProvider } from "./mcp-client.js";
import { McpServersConfigError, McpToolPool, parseMcpServers } from "./mcp-pool.js";
import {
  buildServer,
  DEFAULT_MAX_BATCH,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_MAX_PARTS,
  type ReadinessProbe,
  type SecurityOptions,
} from "./server.js";
import { DEFAULT_CONTEXT_MAX_CHARS, DEFAULT_CONTEXT_MAX_MESSAGES } from "./history.js";
import { createShutdown, type Shutdown } from "./shutdown.js";
import { DEFAULT_KEEP_ALIVE_MS } from "./stream.js";
import { InMemoryTaskStore, type TaskStore, type TaskStoreOptions } from "./task-store.js";

/** How long a shutdown may take before the process gives up waiting and exits 1. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * The model asked for when ANTHROPIC_MODEL is unset: the current Sonnet. The
 * executor sends nothing it rejects - no `thinking: {type: "disabled"}`, no
 * forced `tool_choice` (the final answer uses "none"), no sampling parameters -
 * and handles the `refusal` stop reason, so moving up from claude-sonnet-5 at
 * the same price needed no change in the loop.
 */
export const DEFAULT_MODEL = "claude-sonnet-5-5";

/** A missing or unusable configuration value; the entrypoint prints it and exits 1. */
export class ConfigError extends Error {}

/** Everything the bootstrap touches in the outside world, replaceable in tests. */
export interface AgentDeps {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** The tool provider; defaults to the pool described by MCP_SERVERS. */
  mcp?: ToolProvider;
  /** Binds the app; defaults to `app.listen(port)`. */
  listen?: (app: Express, port: number) => Promise<Server>;
  /** Where the tasks live; defaults to what A2A_TASK_STORE asks for. */
  tasks?: TaskStore;
  /** Where SIGINT/SIGTERM come from; defaults to `process`. */
  signals?: NodeJS.EventEmitter;
  exit?: (code: number) => void;
}

export interface RunningAgent {
  server: Server;
  mcp: ToolProvider;
  shutdown: Shutdown;
}

/**
 * Boots the agent: MCP child, executor, task store, HTTP server, signal
 * handlers. Rejects - after stopping whatever it had started - when the
 * configuration is unusable or the port cannot be bound.
 */
export async function startAgent(deps: AgentDeps = {}): Promise<RunningAgent> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? createLogger("agent");
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new ConfigError("ANTHROPIC_API_KEY is required (copy .env.example to .env)");

  const port = portEnv(env.A2A_PORT, 4000);
  const publicUrl = env.A2A_PUBLIC_URL || `http://localhost:${port}`;
  const model = env.ANTHROPIC_MODEL || DEFAULT_MODEL;

  const mcp = deps.mcp ?? toolPool(env, logger);
  // Outside the try so the catch can close it: the SQLite backend holds a file
  // handle (and its WAL) from the moment it opens, and a caller that catches
  // this rejection and retries in the same process would leak one per attempt.
  let tasks: TaskStore | undefined;

  await mcp.start();
  try {
    logger.info({ tools: (await mcp.listTools()).map((t) => t.name) }, "MCP tools loaded");

    const executor = new AgentExecutor(mcp, logger.child({ scope: "executor" }), {
      apiKey,
      model,
      maxTokens: numberEnv(env.ANTHROPIC_MAX_TOKENS, DEFAULT_MAX_TOKENS),
      maxToolTurns: numberEnv(env.A2A_MAX_TOOL_TURNS, DEFAULT_MAX_TOOL_TURNS),
      // Every upstream call is bounded: per-attempt timeout and retry count on
      // the model client, and a wall-clock deadline for the whole run (0 = off).
      requestTimeoutMs: durationEnv(env.ANTHROPIC_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
      maxRetries: numberEnv(env.ANTHROPIC_MAX_RETRIES, DEFAULT_MAX_RETRIES, 0),
      runTimeoutMs: durationEnv(env.A2A_EXECUTOR_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS, 0),
    });
    tasks = deps.tasks ?? (await createTaskStore(env));
    const security = securityFromEnv(env);
    const card = buildAgentCard(publicUrl, { authRequired: Boolean(security.authToken) });

    const app = buildServer({
      card,
      executor,
      tasks,
      logger,
      security,
      // Keep-alive comments hold a `message/stream` connection open through
      // proxies that drop idle sockets while the model is still thinking.
      streaming: { keepAliveMs: durationEnv(env.A2A_STREAM_KEEPALIVE_MS, DEFAULT_KEEP_ALIVE_MS) },
      // How much of a conversation a follow-up message replays to the model.
      // `0` on either bound answers every message on its own.
      context: {
        maxMessages: numberEnv(env.A2A_CONTEXT_MAX_MESSAGES, DEFAULT_CONTEXT_MAX_MESSAGES, 0),
        maxChars: numberEnv(env.A2A_CONTEXT_MAX_CHARS, DEFAULT_CONTEXT_MAX_CHARS, 0),
      },
      // The tool servers are the one dependency a request cannot do without.
      readiness: () => readiness(mcp),
    });
    const server = await (deps.listen ?? listen)(app, port);
    // The bind is done, and whatever the server emits now is a running
    // server's problem rather than a failure to start. It needs a listener of
    // its own either way: without one Node takes the process down on an
    // `error` event, and the startup one - which is removed above, and in any
    // injected listen() was never there - would have swallowed it into a
    // promise that had already settled.
    server.on("error", (err: Error) => logger.error({ err }, "HTTP server error"));
    logger.info(
      {
        port: boundPort(server) ?? port,
        publicUrl,
        model,
        agentCard: `${publicUrl}/.well-known/agent.json`,
      },
      "A2A agent listening",
    );

    const shutdown = createShutdown({
      server,
      mcp,
      tasks,
      logger,
      timeoutMs: durationEnv(env.A2A_SHUTDOWN_TIMEOUT_MS, DEFAULT_SHUTDOWN_TIMEOUT_MS),
      exit,
    });
    const signals = deps.signals ?? process;
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      signals.on(signal, () => {
        void shutdown(signal);
      });
    }
    return { server, mcp, shutdown };
  } catch (err) {
    // Do not leave the child process - or an open database - behind when the
    // agent itself cannot start.
    await mcp.stop().catch(() => undefined);
    try {
      tasks?.close();
    } catch {
      // Closing a store that never opened properly is not worth masking the
      // real failure for.
    }
    throw err;
  }
}

/** Where the SQLite backend keeps its file when A2A_TASK_STORE_PATH is unset. */
export const DEFAULT_TASK_STORE_PATH = "./data/tasks.sqlite";

/**
 * Opens the task store the environment asks for.
 *
 * Memory is the default: it needs no configuration and is right for a single
 * replica that can afford to lose tasks on restart, which is what an example
 * usually is. `A2A_TASK_STORE=sqlite` keeps them in a file instead, so a task
 * started before a deploy is still readable after it.
 *
 * Retention is bounded either way, so a long-running agent does not accumulate
 * every task it has ever served. `0` on either knob disables that half of the
 * policy; `0` on the grace period means an unfinished task is never evicted.
 */
export async function createTaskStore(env: NodeJS.ProcessEnv): Promise<TaskStore> {
  const options: TaskStoreOptions = {
    maxTasks: numberEnv(env.A2A_MAX_TASKS, 1000, 0),
    ttlMs: numberEnv(env.A2A_TASK_TTL_MS, 60 * 60 * 1000, 0),
    activeGraceMs: numberEnv(env.A2A_ACTIVE_TASK_GRACE_MS, 60 * 60 * 1000, 0),
  };
  const kind = (env.A2A_TASK_STORE ?? "").trim().toLowerCase();
  if (kind === "" || kind === "memory") return new InMemoryTaskStore(options);
  if (kind !== "sqlite") {
    throw new ConfigError(`A2A_TASK_STORE must be "memory" or "sqlite", not "${kind}"`);
  }

  // Imported only when it is asked for. better-sqlite3 is a native module, and
  // an install that could not provide a binary for this platform must not stop
  // the default store - which needs nothing of it - from booting.
  const { SqliteTaskStore } = await import("./sqlite-task-store.js").catch((err: unknown) => {
    throw new ConfigError(
      `A2A_TASK_STORE=sqlite needs better-sqlite3, which failed to load: ${describe(err)}`,
    );
  });
  return new SqliteTaskStore({
    ...options,
    path: env.A2A_TASK_STORE_PATH?.trim() || DEFAULT_TASK_STORE_PATH,
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The name the bundled knowledge server is given when MCP_SERVERS is unset. */
export const BUNDLED_SERVER_NAME = "kb";

/**
 * The tool servers this agent manages: whatever MCP_SERVERS names, or the
 * bundled knowledge server on its own so the example runs with no config.
 */
export function toolPool(env: NodeJS.ProcessEnv, logger: Logger): McpToolPool {
  let servers;
  try {
    servers = parseMcpServers(env.MCP_SERVERS);
  } catch (err) {
    throw err instanceof McpServersConfigError ? new ConfigError(err.message) : err;
  }
  return new McpToolPool({
    servers: servers ?? [bundledServer()],
    logger: logger.child({ scope: "mcp" }),
  });
}

/**
 * The bundled MCP server, spawned alongside the agent over stdio. In dev we run
 * the TypeScript source via tsx; from a compiled `dist` build we run the
 * emitted .js directly so no dev tooling is needed at runtime.
 */
function bundledServer() {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiled = import.meta.url.endsWith(".js");
  const mcpEntry = resolve(here, "..", "mcp-server", compiled ? "index.js" : "index.ts");
  return {
    name: BUNDLED_SERVER_NAME,
    command: process.execPath, // node binary running the agent
    args: compiled ? [mcpEntry] : ["--import", "tsx", mcpEntry],
  };
}

/**
 * `/readyz`, which with several tool servers has to say *which* one is down:
 * "not ready" alone leaves an operator to guess, and the answer decides
 * whether to restart the agent or fix something else.
 */
export function readiness(mcp: ToolProvider): ReturnType<ReadinessProbe> {
  const details =
    mcp instanceof McpToolPool
      ? {
          servers: Object.fromEntries(
            mcp.health().map(({ name, healthy }) => [name, healthy ? "ok" : "unavailable"]),
          ),
        }
      : undefined;
  if (mcp.isHealthy()) return { ready: true, ...(details ? { details } : {}) };

  const down =
    mcp instanceof McpToolPool
      ? mcp
          .health()
          .filter((s) => !s.healthy)
          .map((s) => s.name)
      : [];
  const reason = down.length
    ? `MCP servers not connected: ${down.join(", ")}`
    : "MCP server not connected";
  return { ready: false, reason, ...(details ? { details } : {}) };
}

/**
 * `app.listen` as a promise that rejects on bind errors (EADDRINUSE, EACCES)
 * instead of crashing later.
 *
 * The rejecting listener is taken off once the bind succeeds, because from
 * there on it is worse than nothing: an error a running server emits would call
 * reject() on a promise that settled long ago - which does nothing at all - and
 * Node, seeing that `error` had a listener, would not raise it either. The
 * failure would simply not exist. What replaces it is attached by the caller,
 * which has the logger, and which is also the one place an injected listen()
 * passes through.
 */
export function listen(app: Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);
    const failedToBind = (err: Error): void => reject(err);

    server.once("listening", () => {
      server.removeListener("error", failedToBind);
      resolve(server);
    });
    server.once("error", failedToBind);
  });
}

function boundPort(server: Server): number | undefined {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : undefined;
}

/** Build the optional security config from environment variables (all off by default). */
export function securityFromEnv(env: NodeJS.ProcessEnv): SecurityOptions {
  const sec: SecurityOptions = {};
  if (env.A2A_AUTH_TOKEN) sec.authToken = env.A2A_AUTH_TOKEN;
  if (env.A2A_ALLOWED_ORIGINS) {
    sec.allowedOrigins = env.A2A_ALLOWED_ORIGINS.split(",")
      .map((o) => o.trim())
      .filter(Boolean);
  }
  const rateLimit = numberEnv(env.A2A_RATE_LIMIT, 0, 0);
  if (rateLimit > 0) {
    sec.rateLimit = {
      windowMs: durationEnv(env.A2A_RATE_LIMIT_WINDOW_MS, 60_000),
      limit: rateLimit,
    };
  }
  sec.maxInputChars = numberEnv(env.A2A_MAX_INPUT_CHARS, DEFAULT_MAX_INPUT_CHARS);
  sec.maxParts = numberEnv(env.A2A_MAX_PARTS, DEFAULT_MAX_PARTS);
  sec.maxBatch = numberEnv(env.A2A_MAX_BATCH, DEFAULT_MAX_BATCH);
  const trustProxy = trustProxyEnv(env.A2A_TRUST_PROXY);
  if (trustProxy !== undefined) sec.trustProxy = trustProxy;
  // `true` tells Express to believe the whole X-Forwarded-For chain, so
  // req.ip becomes whatever the caller put at its left end - a new "address"
  // on every request, and the per-IP limit counts to one each time. It is the
  // configuration express-rate-limit itself refuses as
  // ERR_ERL_PERMISSIVE_TRUST_PROXY. Without a limiter it is merely imprecise
  // logging; with one it is the limiter switched off, so say so at boot.
  if (sec.rateLimit && sec.trustProxy === true) {
    throw new ConfigError(
      "A2A_TRUST_PROXY=true cannot be combined with A2A_RATE_LIMIT: a caller could set X-Forwarded-For " +
        "freely and never hit the limit. Set the number of proxies in front of this agent " +
        '(A2A_TRUST_PROXY=1), or name them (A2A_TRUST_PROXY="10.0.0.0/8").',
    );
  }
  return sec;
}

if (isDirectRun(import.meta.url)) {
  const logger = createLogger("agent");
  // Surface otherwise-silent async failures instead of exiting with code 0.
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "unhandled promise rejection");
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    logger.error({ err }, "uncaught exception");
    process.exit(1);
  });
  startAgent({ logger }).catch((err: unknown) => {
    if (err instanceof ConfigError) logger.error(err.message);
    else logger.error({ err }, "agent failed to start");
    process.exit(1);
  });
}

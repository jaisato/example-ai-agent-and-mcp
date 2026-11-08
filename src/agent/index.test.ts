import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import express, { type Express } from "express";
import request from "supertest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_SERVER_NAME,
  ConfigError,
  createTaskStore,
  DEFAULT_TASK_STORE_PATH,
  listen,
  readiness,
  securityFromEnv,
  startAgent,
  toolPool,
  type RunningAgent,
} from "./index.js";
import { McpToolPool } from "./mcp-pool.js";
import { InMemoryTaskStore, type TaskStore } from "./task-store.js";
import type { McpToolClient } from "./mcp-client.js";
import type { Logger } from "../shared/logger.js";

type MockLogger = Logger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

function makeLogger(): MockLogger {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as MockLogger;
}

function fakeMcp(healthy = true) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    listTools: vi
      .fn()
      .mockResolvedValue([{ name: "kb_search", description: "", inputSchema: { type: "object" } }]),
    callTool: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isHealthy: vi.fn(() => healthy),
  } as unknown as McpToolClient & {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  };
}

/** Binds to an ephemeral loopback port instead of the configured one. */
function ephemeralListen(app: Express, _port: number): Promise<Server> {
  return new Promise((resolve) => {
    const server = createServer(app);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const BASE_ENV: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "test-key" };

describe("startAgent", () => {
  const running: RunningAgent[] = [];
  afterEach(async () => {
    for (const agent of running.splice(0)) {
      agent.server.closeAllConnections();
      await new Promise<void>((resolve) => agent.server.close(() => resolve()));
    }
  });

  async function boot(env: NodeJS.ProcessEnv, mcp = fakeMcp()) {
    const logger = makeLogger();
    const signals = new EventEmitter();
    const exit = vi.fn();
    const agent = await startAgent({ env, logger, mcp, listen: ephemeralListen, signals, exit });
    running.push(agent);
    return { agent, logger, signals, exit, mcp };
  }

  /**
   * And an error the running server emits reaches the log.
   *
   * It had no listener of its own before, and what that cost depended on who
   * bound the port. Under the real listen() the startup listener was still
   * attached, calling reject() on a promise that had settled - which does
   * nothing, while being enough of a listener that Node did not raise the
   * error either, so the failure existed nowhere at all. Under an injected
   * listen(), which never attached one, the same event took the process down.
   * Neither is the server telling anyone what happened.
   */
  it("reports an error the server emits after it has bound", async () => {
    const { agent, logger } = await boot(BASE_ENV);
    const err = new Error("EMFILE: too many open files");

    agent.server.emit("error", err);

    expect(logger.error).toHaveBeenCalledWith({ err }, "HTTP server error");
  });

  it("boots against injected dependencies and serves the A2A surface", async () => {
    const { agent, logger, mcp } = await boot({ ...BASE_ENV, A2A_AUTH_TOKEN: "s3cret" });

    expect(mcp.start).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith({ tools: ["kb_search"] }, "MCP tools loaded");
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ publicUrl: "http://localhost:4000", model: "claude-sonnet-5-5" }),
      "A2A agent listening",
    );

    const card = await request(agent.server).get("/.well-known/agent.json");
    expect(card.status).toBe(200);
    expect(card.body.securitySchemes).toBeDefined();
    expect((await request(agent.server).get("/readyz")).status).toBe(200);
    // The token from the environment protects the endpoint.
    expect((await request(agent.server).post("/").send({})).status).toBe(401);
  });

  it("reports the MCP connection state through /readyz", async () => {
    const { agent } = await boot(BASE_ENV, fakeMcp(false));
    const res = await request(agent.server).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.reason).toMatch(/MCP server/);
  });

  it("honours the public URL and model from the environment", async () => {
    const { agent, logger } = await boot({
      ...BASE_ENV,
      A2A_PUBLIC_URL: "https://agent.example.com",
      ANTHROPIC_MODEL: "claude-test-model",
    });
    const card = await request(agent.server).get("/.well-known/agent.json");
    expect(card.body.url).toBe("https://agent.example.com");
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-test-model" }),
      "A2A agent listening",
    );
  });

  it("shuts down on SIGTERM, once, even if the signal repeats", async () => {
    const { agent, signals, exit, mcp, logger } = await boot(BASE_ENV);

    signals.emit("SIGTERM");
    signals.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

    expect(exit).toHaveBeenCalledOnce();
    expect(mcp.stop).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({ signal: "SIGTERM" }, "shutdown already in progress");
    // The server is closed; drop it from the cleanup list.
    running.splice(running.indexOf(agent), 1);
  });

  it("refuses to start without an API key, before touching the MCP child", async () => {
    const mcp = fakeMcp();
    await expect(startAgent({ env: {}, logger: makeLogger(), mcp })).rejects.toThrow(ConfigError);
    expect(mcp.start).not.toHaveBeenCalled();
  });

  it("stops the MCP child again when the port cannot be bound", async () => {
    const mcp = fakeMcp();
    const listen = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("bind"), { code: "EADDRINUSE" }));
    await expect(
      startAgent({ env: BASE_ENV, logger: makeLogger(), mcp, listen, signals: new EventEmitter() }),
    ).rejects.toThrow("bind");
    expect(mcp.stop).toHaveBeenCalledOnce();
  });

  /**
   * The SQLite backend holds a file handle - and its WAL - from the moment it
   * opens. Only the MCP child used to be cleaned up here, so a caller that
   * caught this rejection and retried in the same process leaked one store per
   * attempt.
   */
  it("closes the task store too when the port cannot be bound", async () => {
    const mcp = fakeMcp();
    const tasks = { ...new InMemoryTaskStore(), close: vi.fn() } as unknown as TaskStore;
    const listen = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("bind"), { code: "EADDRINUSE" }));

    await expect(
      startAgent({
        env: BASE_ENV,
        logger: makeLogger(),
        mcp,
        tasks,
        listen,
        signals: new EventEmitter(),
      }),
    ).rejects.toThrow("bind");

    expect(mcp.stop).toHaveBeenCalledOnce();
    expect(tasks.close).toHaveBeenCalledOnce();
  });

  it("propagates an MCP start failure", async () => {
    const mcp = fakeMcp();
    mcp.start.mockRejectedValue(new Error("spawn ENOENT"));
    await expect(startAgent({ env: BASE_ENV, logger: makeLogger(), mcp })).rejects.toThrow(
      "spawn ENOENT",
    );
  });
});

describe("securityFromEnv", () => {
  it("leaves every guard off with an empty environment, keeping only the caps", () => {
    expect(securityFromEnv({})).toEqual({ maxInputChars: 8000, maxParts: 16, maxBatch: 20 });
  });

  it("parses every knob", () => {
    expect(
      securityFromEnv({
        A2A_AUTH_TOKEN: "tok",
        A2A_ALLOWED_ORIGINS: " http://a.test, http://b.test ,",
        A2A_RATE_LIMIT: "30",
        A2A_RATE_LIMIT_WINDOW_MS: "1000",
        A2A_MAX_INPUT_CHARS: "500",
        A2A_MAX_PARTS: "4",
        A2A_MAX_BATCH: "2",
        A2A_TRUST_PROXY: "1",
      }),
    ).toEqual({
      authToken: "tok",
      allowedOrigins: ["http://a.test", "http://b.test"],
      rateLimit: { windowMs: 1000, limit: 30 },
      maxInputChars: 500,
      maxParts: 4,
      maxBatch: 2,
      trustProxy: 1,
    });
  });

  /**
   * `trust proxy: true` makes Express believe the whole X-Forwarded-For chain,
   * so req.ip is whatever the caller puts at its left end: a fresh "address"
   * per request, and the per-IP limit counts to one every time. Off on its own
   * that is imprecise logging; with a limiter it is the limiter disabled, and
   * silently. express-rate-limit calls the same pairing
   * ERR_ERL_PERMISSIVE_TRUST_PROXY.
   */
  it("refuses to trust every proxy while rate limiting", () => {
    expect(() => securityFromEnv({ A2A_TRUST_PROXY: "true", A2A_RATE_LIMIT: "30" })).toThrow(
      ConfigError,
    );
    expect(() => securityFromEnv({ A2A_TRUST_PROXY: "true", A2A_RATE_LIMIT: "30" })).toThrow(
      /X-Forwarded-For/,
    );

    // A bounded hop count is what the limiter can count on, and no limiter
    // means nothing to bypass.
    expect(securityFromEnv({ A2A_TRUST_PROXY: "1", A2A_RATE_LIMIT: "30" }).trustProxy).toBe(1);
    expect(securityFromEnv({ A2A_TRUST_PROXY: "true" }).trustProxy).toBe(true);
  });

  it("treats a zero or garbage rate limit as disabled", () => {
    expect(securityFromEnv({ A2A_RATE_LIMIT: "0" }).rateLimit).toBeUndefined();
    expect(securityFromEnv({ A2A_RATE_LIMIT: "lots" }).rateLimit).toBeUndefined();
  });
});

describe("createTaskStore", () => {
  const dirs: string[] = [];
  const stores: { close(): void }[] = [];

  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempPath() {
    const dir = mkdtempSync(join(tmpdir(), "a2a-store-"));
    dirs.push(dir);
    return join(dir, "tasks.sqlite");
  }

  async function open(env: NodeJS.ProcessEnv) {
    const store = await createTaskStore(env);
    stores.push(store);
    return store;
  }

  it("keeps tasks in memory by default", async () => {
    expect(await open({})).toBeInstanceOf(InMemoryTaskStore);
    expect(await open({ A2A_TASK_STORE: "" })).toBeInstanceOf(InMemoryTaskStore);
    expect(await open({ A2A_TASK_STORE: " MEMORY " })).toBeInstanceOf(InMemoryTaskStore);
  });

  it("opens the SQLite backend at the configured path", async () => {
    const path = tempPath();
    const store = await open({ A2A_TASK_STORE: "sqlite", A2A_TASK_STORE_PATH: path });

    expect(store).not.toBeInstanceOf(InMemoryTaskStore);
    const task = store.create({
      userMessage: { messageId: "m", role: "user", parts: [{ kind: "text", text: "hi" }] },
    });
    expect(store.get(task.id)?.id).toBe(task.id);
    expect(existsSync(path)).toBe(true);
  });

  it("passes the retention settings through to whichever backend is chosen", async () => {
    const store = await open({
      A2A_TASK_STORE: "sqlite",
      A2A_TASK_STORE_PATH: tempPath(),
      A2A_MAX_TASKS: "1",
      A2A_TASK_TTL_MS: "0",
    });
    const message = { messageId: "m", role: "user" as const, parts: [] };
    const first = store.create({ userMessage: message });
    store.setStatus(first.id, "completed");
    const second = store.create({ userMessage: message });
    store.setStatus(second.id, "completed");

    expect(store.size).toBe(1);
    expect(store.get(first.id)).toBeUndefined();
  });

  it("rejects a backend name it does not know", async () => {
    await expect(createTaskStore({ A2A_TASK_STORE: "postgres" })).rejects.toBeInstanceOf(
      ConfigError,
    );
    await expect(createTaskStore({ A2A_TASK_STORE: "postgres" })).rejects.toThrow(
      /"memory" or "sqlite"/,
    );
  });

  it("has a default path so sqlite needs only the one variable", () => {
    expect(DEFAULT_TASK_STORE_PATH).toMatch(/\.sqlite$/);
  });
});

describe("toolPool", () => {
  const logger = makeLogger();

  it("manages the bundled knowledge server when MCP_SERVERS is unset", () => {
    const pool = toolPool({}, logger);
    expect(pool).toBeInstanceOf(McpToolPool);
    expect(pool.servers).toEqual([BUNDLED_SERVER_NAME]);
  });

  it("manages exactly what MCP_SERVERS names", () => {
    const pool = toolPool(
      {
        MCP_SERVERS: JSON.stringify([
          { name: "kb", command: "node", args: ["kb.js"] },
          { name: "tickets", command: "./tickets" },
        ]),
      },
      logger,
    );
    expect(pool.servers).toEqual(["kb", "tickets"]);
  });

  it("reports a malformed MCP_SERVERS as a configuration error", () => {
    // The entrypoint prints a ConfigError and exits 1 rather than logging a
    // stack, so a typo in the server list reads as what it is.
    expect(() => toolPool({ MCP_SERVERS: "{not json" }, logger)).toThrow(ConfigError);
    expect(() => toolPool({ MCP_SERVERS: '[{"name":"kb"}]' }, logger)).toThrow(/MCP_SERVERS/);
  });
});

describe("readiness", () => {
  function pool(health: Record<string, boolean>) {
    return toolPoolDouble(health);
  }

  function toolPoolDouble(health: Record<string, boolean>) {
    const p = toolPool(
      {
        MCP_SERVERS: JSON.stringify(Object.keys(health).map((name) => ({ name, command: "node" }))),
      },
      logger,
    );
    vi.spyOn(p, "health").mockReturnValue(
      Object.entries(health).map(([name, healthy]) => ({ name, healthy })),
    );
    vi.spyOn(p, "isHealthy").mockReturnValue(Object.values(health).every(Boolean));
    return p;
  }

  const logger = makeLogger();

  it("is ready with a per-server breakdown when every server is up", () => {
    expect(readiness(pool({ kb: true, tickets: true }))).toEqual({
      ready: true,
      details: { servers: { kb: "ok", tickets: "ok" } },
    });
  });

  it("names the servers that are down", () => {
    expect(readiness(pool({ kb: true, tickets: false, docs: false }))).toEqual({
      ready: false,
      reason: "MCP servers not connected: tickets, docs",
      details: { servers: { kb: "ok", tickets: "unavailable", docs: "unavailable" } },
    });
  });

  it("falls back to a plain reason for a provider that is not a pool", () => {
    const provider = {
      isHealthy: () => false,
      start: vi.fn(),
      stop: vi.fn(),
      listTools: vi.fn(),
      callTool: vi.fn(),
    };
    expect(readiness(provider)).toEqual({ ready: false, reason: "MCP server not connected" });
  });
});

describe("listen", () => {
  /**
   * The rejecting listener is a startup one, and it has to go when startup is
   * over. Left attached it made an error a running server emits disappear
   * twice over: reject() on a settled promise does nothing, and Node, seeing
   * that `error` had a listener, does not raise it either.
   */
  it("stops watching for a bind failure once it has bound", async () => {
    const app = express();
    const server = await listen(app, 0);

    try {
      expect(server.listenerCount("error")).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** And what a bind failure does is still reject, with the bind's own error. */
  it("rejects with the error when the port cannot be bound", async () => {
    const taken = await listen(express(), 0);
    const address = taken.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      await expect(listen(express(), port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { Express } from "express";
import request from "supertest";
import { ConfigError, securityFromEnv, startAgent, type RunningAgent } from "./index.js";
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

  it("boots against injected dependencies and serves the A2A surface", async () => {
    const { agent, logger, mcp } = await boot({ ...BASE_ENV, A2A_AUTH_TOKEN: "s3cret" });

    expect(mcp.start).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith({ tools: ["kb_search"] }, "MCP tools loaded");
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ publicUrl: "http://localhost:4000", model: "claude-sonnet-5" }),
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

  it("treats a zero or garbage rate limit as disabled", () => {
    expect(securityFromEnv({ A2A_RATE_LIMIT: "0" }).rateLimit).toBeUndefined();
    expect(securityFromEnv({ A2A_RATE_LIMIT: "lots" }).rateLimit).toBeUndefined();
  });
});

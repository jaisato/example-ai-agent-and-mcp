import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import { buildServer, type ReadinessProbe, type SecurityOptions } from "./server.js";
import { TaskStore } from "./task-store.js";
import { buildAgentCard } from "./agent-card.js";
import { ExecutorAbortedError, type AgentExecutor, type ExecutorResult } from "./executor.js";
import type { Logger } from "../shared/logger.js";
import type { Message } from "../shared/types.js";

const noopLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

function makeApp(
  opts: {
    run?: () => Promise<ExecutorResult>;
    security?: SecurityOptions;
    tasks?: TaskStore;
    readiness?: ReadinessProbe;
  } = {},
) {
  const executor = {
    run: vi.fn(opts.run ?? (async () => answer("answer"))),
  } as unknown as AgentExecutor;
  const tasks = opts.tasks ?? new TaskStore();
  const app = buildServer({
    card: buildAgentCard("http://localhost:4000"),
    executor,
    tasks,
    logger: noopLogger,
    security: opts.security,
    readiness: opts.readiness,
  });
  return { app, executor, tasks };
}

function answer(text: string, extra: Partial<ExecutorResult> = {}): ExecutorResult {
  return { text, toolCalls: [], stopReason: "end_turn", truncated: false, ...extra };
}

function sendMessage(text = "hello", role = "user") {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: { message: { messageId: "m1", role, parts: [{ kind: "text", text }] } },
  };
}

function userMessage(text = "x"): Message {
  return { messageId: "other", role: "user", parts: [{ kind: "text", text }] };
}

describe("discovery + health", () => {
  it("serves the agent card", async () => {
    const { app } = makeApp();
    const res = await request(app).get("/.well-known/agent.json");
    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Knowledge Agent");
  });

  it("serves a health check", async () => {
    const { app } = makeApp();
    const res = await request(app).get("/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  it("reports readiness separately from liveness", async () => {
    let mcpUp = false;
    const { app } = makeApp({
      readiness: () => (mcpUp ? { ready: true } : { ready: false, reason: "MCP server down" }),
    });

    const notReady = await request(app).get("/readyz");
    expect(notReady.status).toBe(503);
    expect(notReady.body).toEqual({ status: "unavailable", reason: "MCP server down" });
    // The process itself is fine - it is reconnecting - so liveness stays green.
    expect((await request(app).get("/healthz")).status).toBe(200);

    mcpUp = true;
    const ready = await request(app).get("/readyz");
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: "ok" });
  });

  it("is ready by default when no probe is configured", async () => {
    const { app } = makeApp();
    expect((await request(app).get("/readyz")).status).toBe(200);
  });
});

describe("JSON-RPC dispatch", () => {
  it("rejects non-JSON-RPC bodies with -32600 over HTTP 200", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send({ hello: "world" });
    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32600);
    expect(res.body.id).toBeNull();
  });

  it("returns -32601 for unknown methods", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 7, method: "does/notexist" });
    expect(res.body.error.code).toBe(-32601);
    expect(res.body.id).toBe(7);
  });

  it("completes a message/send happy path", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send(sendMessage("what is a2a?"));
    expect(res.status).toBe(200);
    expect(res.body.result.status.state).toBe("completed");
    const agentReply = res.body.result.history.find((m: { role: string }) => m.role === "agent");
    expect(agentReply.parts[0].text).toBe("answer");
  });

  it("records the stop reason and truncation flag in the answer artifact", async () => {
    const { app } = makeApp({
      run: async () => answer("partial", { stopReason: "max_tokens", truncated: true }),
    });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.body.result.status.state).toBe("completed");
    const data = res.body.result.artifacts[0].parts.find(
      (p: { kind: string }) => p.kind === "data",
    );
    expect(data.data).toEqual({ toolCalls: [], stopReason: "max_tokens", truncated: true });
  });

  it("returns -32602 for a non-user message", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send(sendMessage("hi", "agent"));
    expect(res.body.error.code).toBe(-32602);
  });

  it("returns -32602 for an empty message", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send(sendMessage(""));
    expect(res.body.error.code).toBe(-32602);
  });

  it("enforces the max input length", async () => {
    const { app } = makeApp({ security: { maxInputChars: 5 } });
    const res = await request(app).post("/").send(sendMessage("way too long"));
    expect(res.body.error.code).toBe(-32602);
    expect(res.body.error.message).toMatch(/limit/);
  });

  it("returns -32001 for an unknown task", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { id: "missing" } });
    expect(res.body.error.code).toBe(-32001);
  });

  it("returns -32602 for tasks/get with missing or empty id", async () => {
    const { app } = makeApp();
    const noParams = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 3, method: "tasks/get" });
    expect(noParams.body.error.code).toBe(-32602);

    const emptyId = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 4, method: "tasks/get", params: { id: "  " } });
    expect(emptyId.body.error.code).toBe(-32602);
  });

  it("serves a completed task back through tasks/get", async () => {
    const { app } = makeApp();
    const sent = await request(app).post("/").send(sendMessage());
    const taskId = sent.body.result.id as string;

    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: "g", method: "tasks/get", params: { id: taskId } });

    expect(res.body.id).toBe("g");
    expect(res.body.result.id).toBe(taskId);
    expect(res.body.result.status.state).toBe("completed");
  });
});

describe("JSON-RPC 2.0 envelope", () => {
  it("processes a notification but answers 204 with no body", async () => {
    const { app, executor } = makeApp();
    const { id: _id, ...notification } = sendMessage("fire and forget");

    const res = await request(app).post("/").send(notification);

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expect(executor.run).toHaveBeenCalledOnce();
  });

  it("stays silent about a notification that fails", async () => {
    // The spec forbids a response to a notification even when it errors.
    const { app } = makeApp();
    const res = await request(app).post("/").send({ jsonrpc: "2.0", method: "does/notexist" });
    expect(res.status).toBe(204);
    expect(res.text).toBe("");
  });

  it("echoes string, number and null ids", async () => {
    const { app } = makeApp();
    for (const id of ["abc", 42, null]) {
      const res = await request(app)
        .post("/")
        .send({ jsonrpc: "2.0", id, method: "tasks/get", params: { id: "missing" } });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(id);
      expect(res.body.error.code).toBe(-32001);
    }
  });

  it("rejects ids of any other type with -32600 and a null id", async () => {
    const { app } = makeApp();
    for (const id of [true, { a: 1 }, [1]]) {
      const res = await request(app)
        .post("/")
        .send({ jsonrpc: "2.0", id, method: "tasks/get", params: { id: "missing" } });
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(-32600);
      expect(res.body.error.message).toMatch(/id must be/);
      expect(res.body.id).toBeNull();
    }
  });

  it("rejects params that are neither an object nor an array", async () => {
    const { app } = makeApp();
    for (const params of ["text", 42, true, null]) {
      const res = await request(app)
        .post("/")
        .send({ jsonrpc: "2.0", id: 1, method: "tasks/get", params });
      expect(res.body.error.code).toBe(-32600);
      expect(res.body.error.message).toMatch(/params must be/);
    }
  });

  it("answers -32602 when params are an array but the method takes an object", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: ["t1"] });
    expect(res.body.error.code).toBe(-32602);
  });

  it("rejects a wrong jsonrpc version and a non-string method", async () => {
    const { app } = makeApp();
    const v1 = await request(app).post("/").send({ jsonrpc: "1.0", id: 1, method: "tasks/get" });
    expect(v1.body.error.code).toBe(-32600);
    const badMethod = await request(app).post("/").send({ jsonrpc: "2.0", id: 1, method: 5 });
    expect(badMethod.body.error.code).toBe(-32600);
  });

  it("processes a batch, one response per request and none for notifications", async () => {
    const { app, executor } = makeApp();
    const { id: _id, ...notification } = sendMessage("in a batch");
    const res = await request(app)
      .post("/")
      .send([
        { jsonrpc: "2.0", id: "a", method: "tasks/get", params: { id: "missing" } },
        notification,
        { foo: "boo" },
        { jsonrpc: "2.0", id: 2, method: "does/notexist" },
      ]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({ id: "a", error: expect.objectContaining({ code: -32001 }) }),
      expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32600 }) }),
      expect.objectContaining({ id: 2, error: expect.objectContaining({ code: -32601 }) }),
    ]);
    expect(executor.run).toHaveBeenCalledOnce();
  });

  it("rejects an empty batch with a single -32600 object", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send([]);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(false);
    expect(res.body.error.code).toBe(-32600);
    expect(res.body.id).toBeNull();
  });

  it("answers 204 to a batch made only of notifications", async () => {
    const { app, executor } = makeApp();
    const { id: _id, ...notification } = sendMessage("one");
    const res = await request(app).post("/").send([notification, notification]);
    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expect(executor.run).toHaveBeenCalledTimes(2);
  });

  it("refuses a batch over the configured size", async () => {
    const { app, executor } = makeApp({ security: { maxBatch: 2 } });
    const call = { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "x" } };
    const res = await request(app).post("/").send([call, call, call]);
    expect(res.body.error.code).toBe(-32600);
    expect(res.body.error.message).toMatch(/batch exceeds 2/);
    expect(executor.run).not.toHaveBeenCalled();
  });
});

describe("input caps", () => {
  it("counts data parts against the size cap, not just the text", async () => {
    const { app } = makeApp({ security: { maxInputChars: 200 } });
    const res = await request(app)
      .post("/")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: {
          message: {
            messageId: "m1",
            role: "user",
            parts: [
              { kind: "text", text: "hi" },
              { kind: "data", data: { blob: "x".repeat(500) } },
            ],
          },
        },
      });
    expect(res.body.error.code).toBe(-32602);
    expect(res.body.error.message).toMatch(/200-character limit/);
  });

  it("rejects a message with more parts than allowed", async () => {
    const { app, executor } = makeApp({ security: { maxParts: 2 } });
    const part = { kind: "text", text: "p" };
    const res = await request(app)
      .post("/")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { messageId: "m1", role: "user", parts: [part, part, part] } },
      });
    expect(res.body.error.code).toBe(-32602);
    expect(res.body.error.message).toMatch(/more than 2 parts/);
    expect(executor.run).not.toHaveBeenCalled();
  });
});

describe("error sanitizing", () => {
  it("marks the task failed with a generic message and never leaks internals", async () => {
    const { app } = makeApp({
      run: async () => {
        throw new Error("SECRET stack-trace detail");
      },
    });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.body.result.status.state).toBe("failed");
    const reply = res.body.result.status.message.parts[0].text;
    expect(reply).not.toContain("SECRET");
    expect(reply).toMatch(/could not be completed/);
  });

  it("names a timeout for what it is", async () => {
    const { app } = makeApp({
      run: async () => {
        throw new ExecutorAbortedError("timeout", "executor deadline of 5ms exceeded");
      },
    });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.body.result.status.state).toBe("failed");
    expect(res.body.result.status.message.parts[0].text).toMatch(/timed out/);
  });

  it("moves a canceled run to the canceled state", async () => {
    const { app } = makeApp({
      run: async () => {
        throw new ExecutorAbortedError("canceled", "executor run was canceled");
      },
    });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.body.result.status.state).toBe("canceled");
  });

  it("answers -32603 without details when the store itself fails", async () => {
    const tasks = new TaskStore();
    vi.spyOn(tasks, "create").mockImplementation(() => {
      throw new Error("disk on fire at /var/secret");
    });
    const { app } = makeApp({ tasks });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32603);
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });
});

describe("tasks evicted while in flight", () => {
  // A store whose in-flight protection lapses after 1s, so a request that
  // advances the clock past it and pushes the store over its cap evicts the
  // very task being worked on. Both write-back paths used to throw here, so
  // the caller got -32603 instead of the outcome that had already been
  // computed.
  function evictingStore(clock: () => number) {
    return new TaskStore({ maxTasks: 1, ttlMs: 0, activeGraceMs: 1_000, clock });
  }

  it("still reports the failure when the store dropped the task", async () => {
    let clockValue = 0;
    const tasks = evictingStore(() => clockValue);
    const { app } = makeApp({
      tasks,
      run: async () => {
        clockValue += 5_000;
        tasks.create({ userMessage: userMessage() });
        throw new Error("upstream failed");
      },
    });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.result.status.state).toBe("failed");
    expect(res.body.result.status.message.parts[0].text).toMatch(/could not be completed/);
  });

  it("still returns the answer when the store dropped the task", async () => {
    let clockValue = 0;
    const tasks = evictingStore(() => clockValue);
    const { app } = makeApp({
      tasks,
      run: async () => {
        clockValue += 5_000;
        tasks.create({ userMessage: userMessage() });
        return answer("late but correct");
      },
    });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.result.status.state).toBe("completed");
    const agentReply = res.body.result.history.find((m: { role: string }) => m.role === "agent");
    expect(agentReply.parts[0].text).toBe("late but correct");
    expect(res.body.result.artifacts).toHaveLength(1);
  });
});

describe("bearer auth (flag-gated)", () => {
  it("rejects the JSON-RPC endpoint without a valid token", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
    expect(res.body.error.message).toBe("Unauthorized");
  });

  it("rejects wrong tokens of any length without throwing", async () => {
    // timingSafeEqual throws on inputs of different length; the comparison
    // hashes both sides first so a short or long guess is a clean 401.
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    for (const guess of ["x", "s3cret-but-longer", "S3CRET", "s3cre7"]) {
      const res = await request(app)
        .post("/")
        .set("authorization", `Bearer ${guess}`)
        .send(sendMessage());
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe(-32000);
    }
  });

  it("allows requests with the correct bearer token", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const res = await request(app)
      .post("/")
      .set("authorization", "Bearer s3cret")
      .send(sendMessage());
    expect(res.status).toBe(200);
    expect(res.body.result.status.state).toBe("completed");
  });

  it("answers 401 before the body is parsed", async () => {
    // An unauthenticated caller must not get a parse error back: that would
    // both do work on their behalf and reveal how the body was read.
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const res = await request(app)
      .post("/")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe(-32000);
  });

  it("keeps discovery public even when auth is enabled", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const res = await request(app).get("/.well-known/agent.json");
    expect(res.status).toBe(200);
  });
});

describe("rate limiting (flag-gated)", () => {
  it("answers 429 with Retry-After and a JSON-RPC body once the limit is hit", async () => {
    const { app } = makeApp({ security: { rateLimit: { windowMs: 60_000, limit: 1 } } });

    const first = await request(app).post("/").send(sendMessage());
    expect(first.status).toBe(200);

    const second = await request(app).post("/").send(sendMessage());
    expect(second.status).toBe(429);
    expect(second.headers["retry-after"]).toBeDefined();
    expect(second.headers["ratelimit-limit"] ?? second.headers["ratelimit"]).toBeDefined();
    expect(second.body.error.code).toBe(-32000);
    expect(second.body.error.message).toBe("Too many requests");
    // The body is not parsed before the limiter runs, so the id is unknown.
    expect(second.body.id).toBeNull();
  });

  it("applies the configured trust proxy setting", () => {
    const { app } = makeApp({ security: { trustProxy: 1 } });
    expect(app.get("trust proxy")).toBe(1);
    // Express's own default: nothing in front of the agent is trusted.
    expect(makeApp().app.get("trust proxy")).toBe(false);
  });
});

describe("CORS (flag-gated)", () => {
  it("sends CORS headers only for allowed origins", async () => {
    const { app } = makeApp({ security: { allowedOrigins: ["http://ok.test"] } });

    const allowed = await request(app)
      .get("/.well-known/agent.json")
      .set("Origin", "http://ok.test");
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://ok.test");

    const denied = await request(app)
      .get("/.well-known/agent.json")
      .set("Origin", "http://evil.test");
    expect(denied.status).toBe(200);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers a preflight for an allowed origin", async () => {
    const { app } = makeApp({ security: { allowedOrigins: ["http://ok.test"] } });
    const res = await request(app)
      .options("/")
      .set("Origin", "http://ok.test")
      .set("Access-Control-Request-Method", "POST");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://ok.test");
  });

  it("sends no CORS headers when the allow-list is off", async () => {
    const { app } = makeApp();
    const res = await request(app).get("/.well-known/agent.json").set("Origin", "http://ok.test");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("malformed bodies", () => {
  it("answers a JSON-RPC parse error instead of Express's HTML page", async () => {
    // Before the error handler existed this fell through to Express's default
    // one, which returns HTML - and, whenever NODE_ENV is not "production",
    // includes the stack trace in it. A body that reached the JSON-RPC layer
    // is answered 200 with an envelope, even when that envelope is -32700.
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32700);
    expect(res.body.id).toBeNull();
    expect(res.text).not.toContain("SyntaxError");
  });

  it("answers 413 for a body over the size limit", async () => {
    // Transport-level: the body was refused before the JSON-RPC layer saw it.
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("Content-Type", "application/json")
      .send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "message/send",
          pad: "x".repeat(1_200_000),
        }),
      );

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe(-32600);
  });

  it("answers -32600, not -32700, for valid JSON that is not a Request object", async () => {
    // `null` is well-formed JSON. -32700 "Parse error" is for JSON that could
    // not be parsed at all; a value that parses but is not a Request object is
    // -32600 "Invalid Request".
    const { app } = makeApp();
    const res = await request(app).post("/").set("Content-Type", "application/json").send("null");

    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32600);
  });

  it("keeps body-parser's own 4xx status rather than reporting a server error", async () => {
    // An unsupported charset is the caller's mistake. Answering 500 would both
    // mislabel it and log it as though this server had failed.
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("Content-Type", "application/json; charset=utf-32")
      .send("{}");

    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe(-32600);
  });
});

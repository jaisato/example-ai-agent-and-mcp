import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import { buildServer, type SecurityOptions } from "./server.js";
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
});

describe("JSON-RPC dispatch", () => {
  it("rejects non-JSON-RPC bodies with -32600", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send({ hello: "world" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32600);
  });

  it("returns -32601 for unknown methods", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 7, method: "does/notexist" });
    expect(res.body.error.code).toBe(-32601);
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
    expect(res.body.error.message).toBe("Unauthorized");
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

  it("keeps discovery public even when auth is enabled", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const res = await request(app).get("/.well-known/agent.json");
    expect(res.status).toBe(200);
  });
});

describe("malformed bodies", () => {
  it("answers a JSON-RPC parse error instead of Express's HTML page", async () => {
    // Before the error handler existed this fell through to Express's default
    // one, which returns HTML - and, whenever NODE_ENV is not "production",
    // includes the stack trace in it.
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32700);
    expect(res.text).not.toContain("SyntaxError");
  });

  it("answers -32600 for a body over the size limit", async () => {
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

    expect(res.status).toBe(400);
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

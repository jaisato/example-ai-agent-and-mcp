import { afterEach, describe, it, expect, vi } from "vitest";
import { createServer, type Server } from "node:http";
import request from "supertest";
import { MemoryStore, type Store } from "express-rate-limit";
import {
  buildServer,
  type ContextOptions,
  type ReadinessProbe,
  type SecurityOptions,
  type StreamingOptions,
} from "./server.js";
import { InMemoryTaskStore, TERMINAL_STATES, type TaskStore } from "./task-store.js";
import { buildAgentCard } from "./agent-card.js";
import {
  ExecutorAbortedError,
  type AgentExecutor,
  type ExecutorResult,
  type ExecutorRunOptions,
} from "./executor.js";
import type { Logger } from "../shared/logger.js";
import { parseSseEvents } from "../shared/sse.js";
import type { Artifact, JsonRpcResponse, Message, StreamResult, Task } from "../shared/types.js";

// `child()` returns the same double, so assertions on these spies also see the
// lines a request-scoped child logger wrote.
const noopLogger: Logger = (() => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as Logger;
})();

type RunFn = (text: string, opts: ExecutorRunOptions) => Promise<ExecutorResult>;

function makeApp(
  opts: {
    run?: RunFn;
    security?: SecurityOptions;
    streaming?: StreamingOptions;
    context?: ContextOptions;
    tasks?: TaskStore;
    readiness?: ReadinessProbe;
  } = {},
) {
  const executor = {
    run: vi.fn<RunFn>(opts.run ?? (async () => answer("answer"))),
  } as unknown as AgentExecutor & { run: ReturnType<typeof vi.fn<RunFn>> };
  const tasks = opts.tasks ?? new InMemoryTaskStore();
  const app = buildServer({
    card: buildAgentCard("http://localhost:4000"),
    executor,
    tasks,
    logger: noopLogger,
    security: opts.security,
    streaming: opts.streaming,
    context: opts.context,
    readiness: opts.readiness,
  });
  return { app, executor, tasks };
}

function answer(text: string, extra: Partial<ExecutorResult> = {}): ExecutorResult {
  return {
    text,
    toolCalls: [],
    usage: noUsage(),
    stopReason: "end_turn",
    truncated: false,
    ...extra,
  };
}

function noUsage(): ExecutorResult["usage"] {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    calls: 0,
  };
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

function streamMessage(text = "hello", id: string | number = "s1") {
  return {
    jsonrpc: "2.0",
    id,
    method: "message/stream",
    params: { message: { messageId: "m1", role: "user", parts: [{ kind: "text", text }] } },
  };
}

/**
 * SSE needs a real socket: supertest buffers a response, and half of what
 * matters here (ordering, a client hanging up mid-stream) only exists on the
 * wire. Every server started this way is closed in `afterEach`.
 */
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(app: ReturnType<typeof makeApp>["app"]): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return `http://127.0.0.1:${address.port}/`;
}

function post(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
}

type StreamEnvelope = JsonRpcResponse<StreamResult>;

/** Every envelope of a stream that runs to completion. */
async function collectStream(url: string, body: unknown): Promise<StreamEnvelope[]> {
  const res = await post(url, body);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
  if (!res.body) throw new Error("no response body");
  const events: StreamEnvelope[] = [];
  for await (const payload of parseSseEvents(res.body)) {
    events.push(JSON.parse(payload) as StreamEnvelope);
  }
  return events;
}

/** The `result` of each envelope; fails the test if the agent sent an error. */
function results(events: StreamEnvelope[]): StreamResult[] {
  return events.map((e) => {
    if ("error" in e) throw new Error(`unexpected stream error: ${e.error.message}`);
    return e.result;
  });
}

async function* fromReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    if (value) yield value;
  }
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

  it("does not announce the framework, not even to an unauthenticated caller", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const responses = [
      await request(app).get("/.well-known/agent.json"),
      await request(app).get("/healthz"),
      await request(app).post("/").send({ jsonrpc: "2.0", id: 1, method: "tasks/get" }),
      await request(app).get("/no-such-path"),
    ];

    expect(responses.map((res) => res.status)).toEqual([200, 200, 401, 404]);
    for (const res of responses) expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("reports per-server detail, ready or not", async () => {
    // With several tool servers, "not ready" alone leaves an operator guessing
    // which one to look at.
    const details = { servers: { kb: "ok", tickets: "unavailable" } };
    const notReady = await request(
      makeApp({
        readiness: () => ({ ready: false, reason: "MCP servers not connected: tickets", details }),
      }).app,
    ).get("/readyz");
    expect(notReady.status).toBe(503);
    expect(notReady.body).toEqual({
      status: "unavailable",
      reason: "MCP servers not connected: tickets",
      details,
    });

    const ready = await request(
      makeApp({ readiness: () => ({ ready: true, details: { servers: { kb: "ok" } } }) }).app,
    ).get("/readyz");
    expect(ready.body).toEqual({ status: "ok", details: { servers: { kb: "ok" } } });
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

  it("puts the run's token usage on the answer artifact", async () => {
    const usage = {
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadInputTokens: 1000,
      cacheCreationInputTokens: 0,
      calls: 2,
    };
    const { app } = makeApp({ run: async () => answer("hi", { usage }) });
    const res = await request(app).post("/").send(sendMessage());
    expect(res.body.result.artifacts[0].metadata).toEqual({ usage });
  });

  it("keeps the structured tool error in the answer artifact", async () => {
    // The artifact is the audit trail of a task: a caller reading it later must
    // see why a tool call failed, in the same shape the model was given.
    const { app } = makeApp({
      run: async () =>
        answer("I could not reach the knowledge base.", {
          toolCalls: [
            {
              name: "kb_search",
              input: { query: "a2a" },
              output: '{"code":"unavailable"}',
              error: {
                code: "unavailable",
                message: "the tool server is not connected",
                retryable: false,
              },
            },
          ],
        }),
    });
    const res = await request(app).post("/").send(sendMessage());

    const data = res.body.result.artifacts[0].parts.find(
      (p: { kind: string }) => p.kind === "data",
    );
    expect(data.data.toolCalls[0].error).toEqual({
      code: "unavailable",
      message: "the tool server is not connected",
      retryable: false,
    });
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

describe("message/stream (SSE)", () => {
  /** A run that reports a tool call and then streams its answer in two deltas. */
  const chatty: RunFn = async (_text, opts) => {
    opts.onEvent?.({ type: "turn_start", turn: 0 });
    opts.onEvent?.({ type: "tool_call", name: "kb_search" });
    opts.onEvent?.({ type: "tool_result", name: "kb_search", isError: false });
    opts.onEvent?.({ type: "turn_start", turn: 1 });
    opts.onEvent?.({ type: "text", delta: "Hel" });
    opts.onEvent?.({ type: "text", delta: "lo" });
    return answer("Hello");
  };

  it("streams the task, its status changes, the deltas and the final artifact", async () => {
    const { app, executor } = makeApp({ run: chatty });
    const events = results(await collectStream(await listen(app), streamMessage()));

    expect(events.map((e) => e.kind)).toEqual([
      "task",
      "status-update", // working
      "status-update", // calling kb_search
      "artifact-update", // "Hel"
      "artifact-update", // "lo"
      "artifact-update", // the complete answer
      "status-update", // completed, final
    ]);

    const first = events[0];
    if (first?.kind !== "task") throw new Error("the first event is the task");
    expect(first.status.state).toBe("submitted");

    const states = events
      .filter((e) => e.kind === "status-update")
      .map((e) => (e as { status: { state: string } }).status.state);
    expect(states).toEqual(["working", "working", "completed"]);

    // Deltas concatenate to the answer, and the last artifact carries it whole.
    const artifacts = events.filter((e) => e.kind === "artifact-update");
    const chunks = artifacts.filter((a) => !("lastChunk" in a && a.lastChunk));
    expect(chunks.map((a) => (a as { artifact: Artifact }).artifact.parts[0])).toEqual([
      { kind: "text", text: "Hel" },
      { kind: "text", text: "lo" },
    ]);
    expect(chunks.map((a) => (a as { append?: boolean }).append)).toEqual([false, true]);

    const last = artifacts.at(-1) as { artifact: Artifact; lastChunk?: boolean };
    expect(last.lastChunk).toBe(true);
    expect(last.artifact.parts[0]).toEqual({ kind: "text", text: "Hello" });

    // `final: true` marks the terminal event, and only it.
    const finals = events.map((e) => ("final" in e ? e.final : undefined));
    expect(finals).toEqual([undefined, false, false, undefined, undefined, undefined, true]);

    // The observer is what turns the executor's streaming path on.
    expect(executor.run.mock.calls[0]?.[1]?.onEvent).toBeTypeOf("function");
  });

  it("carries the request id on every event and echoes the tool name", async () => {
    const { app } = makeApp({ run: chatty });
    const events = await collectStream(await listen(app), streamMessage("hi", 77));
    expect(events.every((e) => e.id === 77)).toBe(true);

    const toolUpdate = results(events).find(
      (e) => e.kind === "status-update" && e.metadata?.tool === "kb_search",
    );
    expect(toolUpdate).toBeDefined();
    const message = (toolUpdate as { status: { message?: Message } }).status.message;
    expect(message?.parts[0]).toEqual({ kind: "text", text: "Calling tool kb_search" });
  });

  it("keeps the task retrievable through tasks/get after the stream closes", async () => {
    const { app } = makeApp({ run: chatty });
    const url = await listen(app);
    const events = results(await collectStream(url, streamMessage()));
    const task = events[0];
    if (task?.kind !== "task") throw new Error("the first event is the task");

    const res = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: "g", method: "tasks/get", params: { id: task.id } });
    expect(res.body.result.status.state).toBe("completed");
    expect(res.body.result.artifacts[0].parts[0].text).toBe("Hello");
  });

  it("ends the stream with a failed status and no artifact when the run throws", async () => {
    const { app } = makeApp({
      run: async () => {
        throw new Error("SECRET upstream detail");
      },
    });
    const events = results(await collectStream(await listen(app), streamMessage()));

    expect(events.some((e) => e.kind === "artifact-update")).toBe(false);
    const last = events.at(-1);
    if (last?.kind !== "status-update") throw new Error("the last event is a status update");
    expect(last.final).toBe(true);
    expect(last.status.state).toBe("failed");
    expect(JSON.stringify(events)).not.toContain("SECRET");
  });

  it("answers invalid params as one JSON envelope, not as a stream", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/").send(streamMessage(""));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error.code).toBe(-32602);
    expect(res.body.id).toBe("s1");
  });

  it("refuses to stream inside a batch or as a notification", async () => {
    const { app, executor } = makeApp();
    const batched = await request(app).post("/").send([streamMessage()]);
    expect(batched.body[0].error.code).toBe(-32600);
    expect(batched.body[0].error.message).toMatch(/must be a single request/);

    const { id: _id, ...notification } = streamMessage();
    const asNotification = await request(app).post("/").send(notification);
    expect(asNotification.status).toBe(204);
    expect(executor.run).not.toHaveBeenCalled();
  });

  it("aborts the run and cancels the task when the client hangs up", async () => {
    let signal: AbortSignal | undefined;
    const { app, tasks } = makeApp({
      run: (_text, opts) =>
        new Promise((_resolve, reject) => {
          signal = opts.signal;
          opts.signal?.addEventListener(
            "abort",
            () => reject(new ExecutorAbortedError("canceled", "executor run was canceled")),
            { once: true },
          );
        }),
    });
    const url = await listen(app);

    const controller = new AbortController();
    const res = await post(url, streamMessage(), controller.signal);
    if (!res.body) throw new Error("no response body");
    const reader = res.body.getReader();
    const events = parseSseEvents(fromReader(reader));
    const first = await events.next();
    if (first.done) throw new Error("stream ended before the task event");
    const envelope = JSON.parse(first.value) as StreamEnvelope;
    if ("error" in envelope) throw new Error(envelope.error.message);
    const task = envelope.result;
    if (task.kind !== "task") throw new Error("the first event is the task");

    controller.abort();

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await vi.waitFor(() => expect(tasks.get(task.id)?.status.state).toBe("canceled"));
  });
});

describe("tasks/cancel", () => {
  function cancelCall(taskId: string, id: string | number = "c1") {
    return { jsonrpc: "2.0", id, method: "tasks/cancel", params: { id: taskId } };
  }

  /**
   * A store that hands back the tasks it creates. `message/send` only reveals a
   * task id when it answers, which is exactly what a cancel has to beat.
   */
  function recordingStore() {
    const tasks = new InMemoryTaskStore();
    const created: Task[] = [];
    const create = tasks.create.bind(tasks);
    vi.spyOn(tasks, "create").mockImplementation((opts) => {
      const task = create(opts);
      created.push(task);
      return task;
    });
    return { tasks, created };
  }

  /** A run that blocks until its signal aborts, like a real model call does. */
  function blockingRun(): { run: RunFn; started: Promise<void> } {
    let ready: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const run: RunFn = (_text, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal?.addEventListener(
          "abort",
          () => reject(new ExecutorAbortedError("canceled", "executor run was canceled")),
          { once: true },
        );
        ready();
      });
    return { run, started };
  }

  it("cancels a task in flight and answers both callers with the canceled task", async () => {
    const { run, started } = blockingRun();
    const { tasks, created } = recordingStore();
    const { app } = makeApp({ run, tasks });

    // Promise.resolve fires the supertest request: on its own it is a lazy
    // thenable, and nothing would be in flight to cancel.
    const send = Promise.resolve(request(app).post("/").send(sendMessage("slow question")));
    await started;
    const taskId = created[0]?.id;
    if (!taskId) throw new Error("no task was created");

    const canceled = await request(app).post("/").send(cancelCall(taskId));
    expect(canceled.body.result.status.state).toBe("canceled");
    expect(canceled.body.result.status.message.parts[0].text).toMatch(/canceled/i);

    // The request that was still running returns the same canceled task, not
    // an error and not a completed answer.
    const sent = await send;
    expect(sent.status).toBe(200);
    expect(sent.body.result.id).toBe(taskId);
    expect(sent.body.result.status.state).toBe("canceled");
  });

  it("ends an in-flight stream with a canceled status and no artifact", async () => {
    const { run, started } = blockingRun();
    const { tasks, created } = recordingStore();
    const { app } = makeApp({ run, tasks });
    const url = await listen(app);

    const streamed = collectStream(url, streamMessage("slow question"));
    await started;
    const taskId = created[0]?.id;
    if (!taskId) throw new Error("no task was created");
    await request(app).post("/").send(cancelCall(taskId));

    const events = results(await streamed);
    const last = events.at(-1);
    if (last?.kind !== "status-update") throw new Error("the last event is a status update");
    expect(last.final).toBe(true);
    expect(last.status.state).toBe("canceled");
    expect(events.some((e) => e.kind === "artifact-update")).toBe(false);
  });

  it("keeps a late answer out of a task that was already canceled", async () => {
    // The model finished just after the cancel was recorded. The task must not
    // come back to life, and the caller is told what actually happened.
    const { tasks, created } = recordingStore();
    const { app } = makeApp({
      tasks,
      run: async () => {
        const taskId = created[0]?.id;
        if (!taskId) throw new Error("no task was created");
        tasks.cancel(taskId);
        return answer("too late");
      },
    });

    const sent = await request(app).post("/").send(sendMessage());

    expect(sent.body.result.status.state).toBe("canceled");
    expect(sent.body.result.artifacts).toEqual([]);
    expect(sent.body.result.history.some((m: Message) => m.role === "agent")).toBe(false);
  });

  it("answers -32002 for a task that already finished", async () => {
    const { app } = makeApp();
    const sent = await request(app).post("/").send(sendMessage());
    const taskId = sent.body.result.id as string;

    const res = await request(app).post("/").send(cancelCall(taskId));
    expect(res.body.error.code).toBe(-32002);
    expect(res.body.error.message).toMatch(/not cancelable: it is already completed/);
    // The task keeps the state it reached.
    const after = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: "g", method: "tasks/get", params: { id: taskId } });
    expect(after.body.result.status.state).toBe("completed");
  });

  it("answers -32001 for an unknown task and -32602 for a missing id", async () => {
    const { app } = makeApp();
    const unknown = await request(app).post("/").send(cancelCall("missing"));
    expect(unknown.body.error.code).toBe(-32001);

    const noParams = await request(app)
      .post("/")
      .send({ jsonrpc: "2.0", id: 1, method: "tasks/cancel" });
    expect(noParams.body.error.code).toBe(-32602);
  });

  it("cancels a task nothing is running for", async () => {
    // A replica that holds the task but not the run must still record the
    // decision rather than reporting that there was nothing to cancel.
    const tasks = new InMemoryTaskStore();
    const { app } = makeApp({ tasks });
    const task = tasks.create({ userMessage: userMessage() });

    const res = await request(app).post("/").send(cancelCall(task.id));
    expect(res.body.result.status.state).toBe("canceled");
  });
});

describe("request tracing", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("generates an id and echoes it on every response", async () => {
    const { app } = makeApp();
    for (const res of [
      await request(app).get("/healthz"),
      await request(app).get("/.well-known/agent.json"),
      await request(app).post("/").send(sendMessage()),
    ]) {
      expect(res.headers["x-request-id"]).toMatch(UUID);
    }
  });

  it("keeps the caller's id when it is a safe token", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("x-request-id", "trace-abc.123")
      .send(sendMessage());
    expect(res.headers["x-request-id"]).toBe("trace-abc.123");
  });

  it("replaces an id that could poison a log line or a header", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/")
      .set("x-request-id", "not a safe id")
      .send(sendMessage());
    expect(res.headers["x-request-id"]).toMatch(UUID);
  });

  it("stores the id on the task, so tasks/get produces it later", async () => {
    const { app } = makeApp();
    const sent = await request(app).post("/").set("x-request-id", "trace-1").send(sendMessage());
    expect(sent.body.result.metadata).toEqual({ requestId: "trace-1" });

    const fetched = await request(app)
      .post("/")
      .set("x-request-id", "trace-2")
      .send({
        jsonrpc: "2.0",
        id: "g",
        method: "tasks/get",
        params: { id: sent.body.result.id },
      });
    // The task keeps the id of the request that created it, not of the one
    // asking about it - that is the whole point of storing it.
    expect(fetched.body.result.metadata).toEqual({ requestId: "trace-1" });
  });

  it("binds the id to the logger the executor is given", async () => {
    let bound: Logger | undefined;
    const { app } = makeApp({
      run: async (_text, opts) => {
        bound = opts.logger;
        opts.logger?.info({ tool: "kb_search" }, "calling MCP tool");
        return answer("ok");
      },
    });
    await request(app).post("/").set("x-request-id", "trace-9").send(sendMessage());

    expect(bound).toBeDefined();
    // The double's child() returns itself, so the call lands on the base spy.
    expect(noopLogger.info).toHaveBeenCalledWith({ tool: "kb_search" }, "calling MCP tool");
  });

  it("traces a stream and a rejected request too", async () => {
    const { app } = makeApp({ security: { authToken: "s3cret" } });
    const unauthorized = await request(app).post("/").send(sendMessage());
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers["x-request-id"]).toMatch(UUID);

    const streamed = await fetch(await listen(makeApp().app), {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "stream-1" },
      body: JSON.stringify(streamMessage()),
    });
    expect(streamed.headers.get("x-request-id")).toBe("stream-1");
    await streamed.text();
  });
});

describe("conversation continuity", () => {
  function sendInContext(text: string, contextId?: string, taskId?: string) {
    return {
      jsonrpc: "2.0",
      id: 1,
      method: "message/send",
      params: {
        message: {
          messageId: `m-${text}`,
          role: "user",
          parts: [{ kind: "text", text }],
          ...(contextId ? { contextId } : {}),
          ...(taskId ? { taskId } : {}),
        },
      },
    };
  }

  /** The `history` the executor was handed on its n-th run. */
  function historyOf(executor: ReturnType<typeof makeApp>["executor"], n: number) {
    return executor.run.mock.calls[n]?.[1]?.history;
  }

  it("replays the earlier turns of the same context to the executor", async () => {
    const { app, executor } = makeApp({ run: async (text) => answer(`re: ${text}`) });

    const first = await request(app).post("/").send(sendInContext("what is a2a?"));
    const contextId = first.body.result.contextId as string;
    await request(app).post("/").send(sendInContext("and mcp?", contextId));

    expect(historyOf(executor, 0)).toEqual([]);
    expect(historyOf(executor, 1)).toEqual([
      { role: "user", text: "what is a2a?" },
      { role: "assistant", text: "re: what is a2a?" },
    ]);
  });

  it("does not feed the new message back as though it had been asked already", async () => {
    const { app, executor } = makeApp();
    const first = await request(app).post("/").send(sendInContext("one"));
    await request(app)
      .post("/")
      .send(sendInContext("two", first.body.result.contextId as string));

    expect(JSON.stringify(historyOf(executor, 1))).not.toContain('"two"');
  });

  it("starts a fresh conversation under a contextId it has never seen", async () => {
    const { app, executor } = makeApp();
    const res = await request(app).post("/").send(sendInContext("hello", "client-chosen-id"));

    expect(res.body.result.contextId).toBe("client-chosen-id");
    expect(historyOf(executor, 0)).toEqual([]);
  });

  it("finds the conversation through a taskId when no contextId is given", async () => {
    const { app, executor } = makeApp({ run: async (text) => answer(`re: ${text}`) });
    const first = await request(app).post("/").send(sendInContext("first"));
    const taskId = first.body.result.id as string;

    const second = await request(app)
      .post("/")
      .send(sendInContext("second", undefined, taskId));

    expect(second.body.result.contextId).toBe(first.body.result.contextId);
    expect(historyOf(executor, 1)).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "re: first" },
    ]);
  });

  it("starts a fresh conversation when the taskId is unknown", async () => {
    const { app, executor } = makeApp();
    const res = await request(app)
      .post("/")
      .send(sendInContext("hi", undefined, "gone"));
    expect(res.body.result.contextId).toBeTypeOf("string");
    expect(historyOf(executor, 0)).toEqual([]);
  });

  it("keeps separate conversations apart", async () => {
    const { app, executor } = makeApp({ run: async (text) => answer(`re: ${text}`) });
    await request(app).post("/").send(sendInContext("about cats", "ctx-cats"));
    await request(app).post("/").send(sendInContext("about dogs", "ctx-dogs"));
    await request(app).post("/").send(sendInContext("more", "ctx-dogs"));

    expect(JSON.stringify(historyOf(executor, 2))).not.toContain("cats");
    expect(JSON.stringify(historyOf(executor, 2))).toContain("dogs");
  });

  it("bounds the replay with the configured limits", async () => {
    const { app, executor } = makeApp({
      context: { maxMessages: 2 },
      run: async (text) => answer(`re: ${text}`),
    });
    for (const text of ["one", "two", "three"]) {
      await request(app).post("/").send(sendInContext(text, "ctx"));
    }
    expect(historyOf(executor, 3 - 1)).toEqual([
      { role: "user", text: "two" },
      { role: "assistant", text: "re: two" },
    ]);
  });

  it("answers every message on its own when continuity is turned off", async () => {
    const { app, executor } = makeApp({ context: { maxMessages: 0 } });
    await request(app).post("/").send(sendInContext("one", "ctx"));
    await request(app).post("/").send(sendInContext("two", "ctx"));
    expect(historyOf(executor, 1)).toEqual([]);
  });

  it("continues a conversation over message/stream too", async () => {
    const { app, executor } = makeApp({ run: async (text) => answer(`re: ${text}`) });
    const first = await request(app).post("/").send(sendInContext("first"));
    const contextId = first.body.result.contextId as string;

    const events = results(
      await collectStream(await listen(app), {
        jsonrpc: "2.0",
        id: "s",
        method: "message/stream",
        params: {
          message: {
            messageId: "m2",
            role: "user",
            parts: [{ kind: "text", text: "second" }],
            contextId,
          },
        },
      }),
    );

    const task = events[0];
    if (task?.kind !== "task") throw new Error("the first event is the task");
    expect(task.contextId).toBe(contextId);
    expect(historyOf(executor, 1)).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "re: first" },
    ]);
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
    const tasks = new InMemoryTaskStore();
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
    return new InMemoryTaskStore({ maxTasks: 1, ttlMs: 0, activeGraceMs: 1_000, clock });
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

  /**
   * A store that cannot write is not a store that dropped the task, and the
   * detached copy above must not cover for it: the task is still there, still
   * `working`, and answering `completed` hands the client a state every later
   * tasks/get contradicts.
   */
  function storeThatCannotWrite(): { tasks: InMemoryTaskStore; created: string[] } {
    const tasks = new InMemoryTaskStore();
    const created: string[] = [];
    const create = tasks.create.bind(tasks);
    vi.spyOn(tasks, "create").mockImplementation((input) => {
      const task = create(input);
      created.push(task.id);
      return task;
    });
    // The one write the completion path makes: the message, the artifacts and
    // the terminal state, together.
    vi.spyOn(tasks, "complete").mockImplementation(() => {
      throw new Error("database is locked");
    });
    return { tasks, created };
  }

  /**
   * The answer is not reported, and the task does not stay `working` either.
   * Left to propagate, the write failure became a -32603 with the run already
   * finished and nothing left to move the task on: it sat in `working` for as
   * long as the store kept it, and for ever with A2A_ACTIVE_TASK_GRACE_MS at 0,
   * since a task in an active state is never swept. The streaming path below
   * has always ended such a run at `failed`; this one now does too.
   */
  it("fails the task when the store refused to record the answer", async () => {
    const { tasks, created } = storeThatCannotWrite();
    const { app } = makeApp({ tasks });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.result.status.state).toBe("failed");
    expect(res.body.result.artifacts ?? []).toHaveLength(0);
    expect(tasks.get(created[0]!)?.status.state).toBe("failed");
  });

  /**
   * A store that takes `create` and then refuses the `working` write: a second
   * trip to the store, which a SQLite file locked in between is enough to fail
   * on its own. The terminal write still lands, which is what leaves the task
   * somewhere it can be swept from.
   */
  function storeThatCannotStart(): { tasks: InMemoryTaskStore; created: string[] } {
    const tasks = new InMemoryTaskStore();
    const created: string[] = [];
    const create = tasks.create.bind(tasks);
    vi.spyOn(tasks, "create").mockImplementation((input) => {
      const task = create(input);
      created.push(task.id);
      return task;
    });
    const setStatus = tasks.setStatus.bind(tasks);
    vi.spyOn(tasks, "setStatus").mockImplementation((id, state, message) => {
      if (state === "working") throw new Error("database is locked");
      return setStatus(id, state, message);
    });
    return { tasks, created };
  }

  /**
   * The same rule at the other end of the run. Left to propagate, the failure
   * of the write that follows `create` was a -32603 over a task still sitting
   * in `submitted` - an active state, so retention holds it for the whole grace
   * period, and for ever with A2A_ACTIVE_TASK_GRACE_MS at 0. Nothing had
   * started, so what the task needed was simply a terminal state.
   */
  it("fails the task when the store refused the first status write", async () => {
    const { tasks, created } = storeThatCannotStart();
    const { app, executor } = makeApp({ tasks });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.result.status.state).toBe("failed");
    expect(tasks.get(created[0]!)?.status.state).toBe("failed");
    // Nothing ran: the task was over before the executor was asked.
    expect(executor.run).not.toHaveBeenCalled();
  });

  /**
   * And the streaming path, where the same write sits behind an open stream.
   * Outside the failure handling it left through the `finally` that closes the
   * SSE: the task stayed in `submitted` - active, so never swept - and the
   * client, already told a task had started, was never told how it ended.
   */
  it("ends the stream with a failure when the store refused the first status write", async () => {
    const { tasks, created } = storeThatCannotStart();
    const url = await listen(makeApp({ tasks }).app);

    const events = await collectStream(url, streamMessage());

    const last = results(events).at(-1);
    expect(last).toMatchObject({ kind: "status-update", final: true });
    expect(last).toHaveProperty("status.state", "failed");
    expect(tasks.get(created[0]!)?.status.state).toBe("failed");
  });

  /** A store that cannot write at all has nothing left to answer with. */
  it("still reports an internal error when even the failure cannot be recorded", async () => {
    const { tasks } = storeThatCannotWrite();
    vi.spyOn(tasks, "setStatus").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const { app } = makeApp({ tasks });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32603);
  });

  it("ends the stream with a failure when the store refused to record the answer", async () => {
    const { tasks } = storeThatCannotWrite();
    const url = await listen(makeApp({ tasks }).app);

    const events = await collectStream(url, streamMessage());

    const last = results(events).at(-1);
    expect(last).toMatchObject({ kind: "status-update", final: true });
    expect(last).toHaveProperty("status.state", "failed");
    // And no artifact was announced for an answer nothing recorded.
    expect(results(events).some((e) => e.kind === "artifact-update")).toBe(false);
  });

  /**
   * A store that takes `working` and then refuses every terminal write: the
   * shape of a write failure that only bites at the end of the run, and the one
   * where reporting the failure is itself impossible.
   */
  function storeThatCannotFinish(): { tasks: InMemoryTaskStore; created: string[] } {
    const tasks = new InMemoryTaskStore();
    const created: string[] = [];
    const create = tasks.create.bind(tasks);
    vi.spyOn(tasks, "create").mockImplementation((input) => {
      const task = create(input);
      created.push(task.id);
      return task;
    });
    const setStatus = tasks.setStatus.bind(tasks);
    vi.spyOn(tasks, "setStatus").mockImplementation((id, state, message) => {
      if (TERMINAL_STATES.has(state)) throw new Error("database is locked");
      return setStatus(id, state, message);
    });
    return { tasks, created };
  }

  /**
   * A store that would not write is not a store that dropped the task, and the
   * detached copy the eviction path answers with must not cover for it. The
   * task is still there and still `working`: reporting `failed` from a copy
   * handed the client a terminal answer for a task every later `tasks/get`
   * contradicts, and nothing was ever going to move it on.
   */
  it("reports an internal error rather than a failure the store never recorded", async () => {
    const { tasks, created } = storeThatCannotFinish();
    const { app } = makeApp({
      tasks,
      run: async () => {
        throw new Error("upstream failed");
      },
    });

    const res = await request(app).post("/").send(sendMessage());

    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32603);
    expect(res.body.result).toBeUndefined();
    expect(tasks.get(created[0]!)?.status.state).toBe("working");
  });

  /**
   * The same on the stream, where it cannot travel the same way: the response
   * is already committed to SSE, so an exception out of the handler reaches
   * express with the headers long sent and the client is left holding a stream
   * that never ends. The error envelope goes down the stream instead.
   */
  it("ends the stream with an error when the store refused to record the failure", async () => {
    const { tasks } = storeThatCannotFinish();
    const url = await listen(
      makeApp({
        tasks,
        run: async () => {
          throw new Error("upstream failed");
        },
      }).app,
    );

    const events = await collectStream(url, streamMessage());

    expect(events.at(-1)).toHaveProperty("error.code", -32603);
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

  /**
   * The limiter runs before the body is parsed, so a batch had counted as one
   * request however many calls it carried: a limit of one a window still
   * bought a whole batch of model executions, and a batch of notifications
   * bought them without waiting for an answer.
   */
  it("charges a batch for every call it carries", async () => {
    const { app } = makeApp({ security: { rateLimit: { windowMs: 60_000, limit: 3 } } });

    // Three calls, three of the window's allowance.
    const batch = await request(app)
      .post("/")
      .send([sendMessage("one"), sendMessage("two"), sendMessage("three")]);
    expect(batch.status).toBe(200);
    expect(batch.body).toHaveLength(3);

    const next = await request(app).post("/").send(sendMessage());
    expect(next.status).toBe(429);
  });

  /**
   * The headers are the caller's copy of the count, and they were written by
   * the middleware from its single hit - before the batch was even parsed. A
   * batch of three against a limit of three therefore went out saying two
   * requests were still available, and the very next one was rejected.
   */
  it("tells the caller what a batch actually spent", async () => {
    const { app } = makeApp({ security: { rateLimit: { windowMs: 60_000, limit: 4 } } });

    const batch = await request(app)
      .post("/")
      .send([sendMessage("one"), sendMessage("two"), sendMessage("three")]);

    expect(batch.status).toBe(200);
    expect(batch.headers["ratelimit-remaining"]).toBe("1");

    const next = await request(app).post("/").send(sendMessage());
    expect(next.status).toBe(200);
    expect(next.headers["ratelimit-remaining"]).toBe("0");
  });

  it("refuses a batch that does not fit rather than running part of it", async () => {
    const { app, executor } = makeApp({ security: { rateLimit: { windowMs: 60_000, limit: 2 } } });

    const batch = await request(app)
      .post("/")
      .send([sendMessage("one"), sendMessage("two"), sendMessage("three")]);

    expect(batch.status).toBe(429);
    expect(batch.body.error.code).toBe(-32000);
    expect(executor.run).not.toHaveBeenCalled();
    // This 429 never reaches the limiter's own handler, which is what sets
    // Retry-After: without it the caller was told to go away with no idea
    // when a batch this size would fit.
    expect(batch.headers["retry-after"]).toBeDefined();
  });

  /**
   * Two batches from one key, in flight together, cannot spend more than the
   * window holds.
   *
   * The check used to read `remaining` off the snapshot the middleware took
   * for that request and then increment without looking again: against a
   * limit of three, two two-call batches each saw room for their extra call
   * and four model executions ran on a budget of three. Charging first and
   * judging the total the charge produced makes the store the one place that
   * decides.
   */
  it("does not let two concurrent batches spend the same allowance twice", async () => {
    // The store sets the order, because a client cannot: the first batch's
    // reservation is parked until the second request has taken its own
    // snapshot, so both read the counter before either has charged for its
    // extra call. That is the interleaving, and on this store it is exact.
    let secondHasCounted!: () => void;
    const secondCounted = new Promise<void>((resolve) => (secondHasCounted = resolve));
    const inner = new MemoryStore();
    let hits = 0;
    const store: Store = {
      init: (options) => inner.init(options),
      async increment(key) {
        // 1: the first request's own hit. 2: its batch reserving the extra
        // call. 3: the second request's own hit, which 2 waits for.
        const hit = ++hits;
        if (hit === 3) secondHasCounted();
        if (hit === 2) await secondCounted;

        return inner.increment(key);
      },
      decrement: (key) => inner.decrement(key),
      resetKey: (key) => inner.resetKey(key),
    };
    const { app, executor } = makeApp({
      security: { rateLimit: { windowMs: 60_000, limit: 3, store } },
    });
    const url = await listen(app);

    const [first, second] = await Promise.all([
      post(url, [sendMessage("a1"), sendMessage("a2")]),
      post(url, [sendMessage("b1"), sendMessage("b2")]),
    ]);

    // One batch of two fits in a window of three; the other does not.
    expect([first.status, second.status]).toEqual([200, 429]);
    // Two calls ran, not four: the batch that lost is not partly executed.
    expect(executor.run).toHaveBeenCalledTimes(2);
    // And what the winner is told is what the store holds. Judged from the
    // snapshot its own middleware took, it answered "1 left" while the third
    // and last of the window had already been spent by the other request -
    // and the next single call it was invited to make came back 429.
    expect(first.headers.get("ratelimit-remaining")).toBe("0");
  });

  /** And the loser's reservation goes back, so the window is not left short. */
  it("gives back the quota of a batch it refused", async () => {
    const { app } = makeApp({ security: { rateLimit: { windowMs: 60_000, limit: 2 } } });

    const refused = await request(app)
      .post("/")
      .send([sendMessage("one"), sendMessage("two"), sendMessage("three")]);
    expect(refused.status).toBe(429);

    // The refusal cost the window one hit - the middleware's, for the request
    // itself - and nothing more: the call it reserved and did not run is back.
    const next = await request(app).post("/").send(sendMessage("after"));
    expect(next.status).toBe(200);
    expect(next.headers["ratelimit-remaining"]).toBe("0");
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

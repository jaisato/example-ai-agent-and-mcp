import { describe, it, expect, vi } from "vitest";
import {
  isValidHttpUrl,
  parseArgs,
  printable,
  runClient,
  sameOrigin,
  UsageError,
} from "./index.js";
import type { AgentCard, Task } from "../shared/types.js";

const noEnv: NodeJS.ProcessEnv = {};

describe("parseArgs", () => {
  it("joins positional words into the message text", () => {
    const args = parseArgs(["what", "is", "a2a"], noEnv);
    expect(args.text).toBe("what is a2a");
    expect(args.agent).toBe("http://localhost:4000");
  });

  it("reads the agent URL from the --agent flag", () => {
    const args = parseArgs(["--agent", "http://example.test", "hello"], noEnv);
    expect(args.agent).toBe("http://example.test");
    expect(args.text).toBe("hello");
  });

  it("falls back to A2A_AGENT_URL from the environment", () => {
    const args = parseArgs(["hi"], { A2A_AGENT_URL: "http://from-env:9000" });
    expect(args.agent).toBe("http://from-env:9000");
  });

  it("rejects a flag with no value instead of folding it into the message", () => {
    // `client "hi" --agent` used to send the text "hi --agent" to the default agent.
    expect(() => parseArgs(["hi", "--agent"], noEnv)).toThrow(UsageError);
    expect(() => parseArgs(["--token"], noEnv)).toThrow(/--token requires a value/);
  });
});

describe("parseArgs token", () => {
  it("reads the bearer token from --token", () => {
    const args = parseArgs(["--token", "s3cret", "hello"], noEnv);
    expect(args.token).toBe("s3cret");
    expect(args.text).toBe("hello");
  });

  it("falls back to A2A_AUTH_TOKEN from the environment", () => {
    expect(parseArgs(["hi"], { A2A_AUTH_TOKEN: "env-token" }).token).toBe("env-token");
  });

  it("prefers --token over the environment", () => {
    const env = { A2A_AUTH_TOKEN: "env-token" };
    expect(parseArgs(["--token", "flag-token", "hi"], env).token).toBe("flag-token");
  });

  it("is undefined when no token is provided", () => {
    expect(parseArgs(["hi"], noEnv).token).toBeUndefined();
  });
});

describe("parseArgs --cancel", () => {
  it("takes the task id as its value and needs no message", () => {
    const args = parseArgs(["--cancel", "task-7"], noEnv);
    expect(args.cancel).toBe("task-7");
    expect(args.text).toBe("");
  });

  it("rejects --cancel with nothing after it", () => {
    expect(() => parseArgs(["--cancel"], noEnv)).toThrow(/--cancel requires a value/);
  });

  it("is undefined for an ordinary message", () => {
    expect(parseArgs(["hello"], noEnv).cancel).toBeUndefined();
  });
});

describe("isValidHttpUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isValidHttpUrl("http://localhost:4000")).toBe(true);
    expect(isValidHttpUrl("https://example.com/path")).toBe(true);
  });

  it("rejects non-http(s) and malformed URLs", () => {
    expect(isValidHttpUrl("ftp://example.com")).toBe(false);
    expect(isValidHttpUrl("not a url")).toBe(false);
    expect(isValidHttpUrl("")).toBe(false);
  });
});

describe("sameOrigin", () => {
  it("compares scheme, host and port only", () => {
    expect(sameOrigin("http://a.test:4000/x", "http://a.test:4000/y")).toBe(true);
    expect(sameOrigin("http://a.test:4000", "https://a.test:4000")).toBe(false);
    expect(sameOrigin("http://a.test:4000", "http://a.test:4001")).toBe(false);
    expect(sameOrigin("http://a.test", "http://b.test")).toBe(false);
  });
});

describe("printable", () => {
  it("drops C0, DEL and C1 control characters but keeps newlines, tabs and any letter", () => {
    expect(printable("a\u001b[2Jb\u0007c\rd\u007fe\u009b31mf")).toBe("a[2Jbcde31mf");
    expect(printable("línea 1\n\tñandú 🦤")).toBe("línea 1\n\tñandú 🦤");
  });
});

describe("runClient", () => {
  const AGENT = "http://localhost:4000";

  function completedTask(text: string, extra: Partial<Task> = {}): Task {
    return {
      kind: "task",
      id: "task-1",
      contextId: "ctx-1",
      status: { state: "completed", timestamp: "2024-01-01T00:00:00.000Z" },
      history: [
        { messageId: "u", role: "user", parts: [{ kind: "text", text: "q" }] },
        { messageId: "a", role: "agent", parts: [{ kind: "text", text }] },
      ],
      artifacts: [],
      ...extra,
    };
  }

  /**
   * A fetch double serving one Agent Card and one JSON-RPC response, and
   * recording what the client sent where.
   */
  function fakeFetch(opts: { card?: Partial<AgentCard>; rpcStatus?: number; rpcBody?: unknown }) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const card: AgentCard = {
      ...({ name: "Agent", description: "", version: "1.0.0", url: AGENT } as AgentCard),
      ...opts.card,
    };
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
      calls.push({ url, init });
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url.endsWith("/.well-known/agent.json")) return json(card);
      return json(
        opts.rpcBody ?? { jsonrpc: "2.0", id: "1", result: completedTask("the answer") },
        opts.rpcStatus ?? 200,
      );
    });
    return { fetchFn: fetchFn as unknown as typeof fetch, calls };
  }

  function io(fetchFn: typeof fetch) {
    const out: string[] = [];
    const err: string[] = [];
    return {
      deps: {
        fetch: fetchFn,
        stdout: (l: string) => out.push(l),
        stderr: (l: string) => err.push(l),
        env: noEnv,
      },
      out,
      err,
    };
  }

  function rpcHeaders(calls: { init: RequestInit | undefined }[]): Record<string, string> {
    const rpcCall = calls[1];
    if (!rpcCall) throw new Error("no JSON-RPC call was made");
    return (rpcCall.init?.headers ?? {}) as Record<string, string>;
  }

  it("prints the agent's answer and exits 0", async () => {
    const { fetchFn, calls } = fakeFetch({});
    const { deps, out, err } = io(fetchFn);

    const code = await runClient(["what", "is", "a2a?"], deps);

    expect(code).toBe(0);
    expect(out).toEqual(["the answer"]);
    expect(err.at(-1)).toMatch(/state=completed/);
    expect(calls[0]?.url).toBe(`${AGENT}/.well-known/agent.json`);
    expect(calls[1]?.url).toBe(`${AGENT}/`);
    const body = JSON.parse(calls[1]?.init?.body as string) as { method: string };
    expect(body.method).toBe("message/send");
  });

  it("does not pass terminal escape sequences from the card or the answer through", async () => {
    // Whoever serves the card picks its name, and an answer can quote a note
    // anyone wrote. Printed raw, an ESC there retitled the window, cleared the
    // screen or moved the cursor up to rewrite what was already shown.
    const { fetchFn } = fakeFetch({
      card: { name: "Agent\u001b]0;pwned\u0007", version: "1\u001b[1A\u001b[2K" },
      rpcBody: { jsonrpc: "2.0", id: "1", result: completedTask("the\u001b[2J answer\u009b") },
    });
    const { deps, out, err } = io(fetchFn);

    expect(await runClient(["hello"], deps)).toBe(0);

    expect(out).toEqual(["the[2J answer"]);
    expect(err[0]).toBe(`→ Agent]0;pwned v1[1A[2K @ ${AGENT}`);
    expect([...out, ...err].join("")).not.toMatch(/(?![\n\t])\p{Cc}/u);
  });

  it("sends the bearer token when the card's url shares the agent's origin", async () => {
    const { fetchFn, calls } = fakeFetch({ card: { url: `${AGENT}/rpc` } });
    const { deps } = io(fetchFn);

    await runClient(["--token", "s3cret", "hello"], deps);

    expect(rpcHeaders(calls).authorization).toBe("Bearer s3cret");
    expect(calls[1]?.url).toBe(`${AGENT}/rpc`);
  });

  it("does not send the bearer token to a card url on a different origin", async () => {
    // Whoever serves the card controls where the client posts. The token was
    // issued for the agent the user named, so a card pointing elsewhere must
    // not be able to collect it.
    const { fetchFn, calls } = fakeFetch({ card: { url: "http://elsewhere.test:4000" } });
    const { deps, err } = io(fetchFn);

    const code = await runClient(["--token", "s3cret", "hello"], deps);

    expect(code).toBe(0);
    expect(rpcHeaders(calls)).not.toHaveProperty("authorization");
    expect(err.some((l) => /not sent to a different origin/.test(l))).toBe(true);
  });

  it("prints the status message of a task that failed", async () => {
    // A failed task has no agent reply in its history; the reason lives in
    // status.message. Printing "(no answer)" there hid it from the user.
    const failed = completedTask("unused", {
      status: {
        state: "failed",
        timestamp: "2024-01-01T00:00:00.000Z",
        message: {
          messageId: "s",
          role: "agent",
          parts: [{ kind: "text", text: "Agent error: the request timed out." }],
        },
      },
      history: [{ messageId: "u", role: "user", parts: [{ kind: "text", text: "q" }] }],
    });
    const { fetchFn } = fakeFetch({ rpcBody: { jsonrpc: "2.0", id: "1", result: failed } });
    const { deps, out, err } = io(fetchFn);

    const code = await runClient(["hello"], deps);

    // And exits non-zero: reaching a final state is not reaching a good one,
    // and a script that only checks the exit code read the agent's own report
    // of failure as success.
    expect(code).toBe(1);
    expect(out).toEqual(["Agent error: the request timed out."]);
    expect(err.at(-1)).toMatch(/state=failed/);
  });

  it("flags a truncated answer in the status line", async () => {
    const task = completedTask("partial", {
      artifacts: [
        {
          artifactId: "a1",
          parts: [
            { kind: "data", data: { toolCalls: [], stopReason: "max_tokens", truncated: true } },
          ],
        },
      ],
    });
    const { fetchFn } = fakeFetch({ rpcBody: { jsonrpc: "2.0", id: "1", result: task } });
    const { deps, err } = io(fetchFn);

    await runClient(["hello"], deps);

    expect(err.at(-1)).toMatch(/truncated/);
  });

  it("exits 2 with usage when --agent is the last argument", async () => {
    const { fetchFn } = fakeFetch({});
    const { deps, err } = io(fetchFn);

    const code = await runClient(["hello", "--agent"], deps);

    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/--agent requires a value/);
    expect(err.join("\n")).toMatch(/usage:/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("exits 2 without a message or with an invalid agent URL", async () => {
    const { fetchFn } = fakeFetch({});
    expect(await runClient([], io(fetchFn).deps)).toBe(2);
    expect(await runClient(["--agent", "ftp://x", "hi"], io(fetchFn).deps)).toBe(2);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("exits 1 when the agent answers with a non-200 status", async () => {
    const { fetchFn } = fakeFetch({ rpcStatus: 503, rpcBody: {} });
    const { deps, err } = io(fetchFn);

    const code = await runClient(["hello"], deps);

    expect(code).toBe(1);
    expect(err).toContain("agent returned HTTP 503");
  });

  it("exits 1 on a JSON-RPC error envelope", async () => {
    const { fetchFn } = fakeFetch({
      rpcBody: { jsonrpc: "2.0", id: "1", error: { code: -32602, message: "Invalid params" } },
    });
    const { deps, err } = io(fetchFn);

    expect(await runClient(["hello"], deps)).toBe(1);
    expect(err).toContain("agent error: Invalid params");
  });

  it("exits 1 when the agent card cannot be fetched", async () => {
    const fetchFn = vi.fn(
      async () => new Response("nope", { status: 404 }),
    ) as unknown as typeof fetch;
    const { deps, err } = io(fetchFn);

    expect(await runClient(["hello"], deps)).toBe(1);
    expect(err.join("\n")).toMatch(/Failed to fetch agent card: HTTP 404/);
  });

  it("exits 1 when the card does not carry a usable url", async () => {
    const { fetchFn } = fakeFetch({ card: { url: "not a url" } });
    const { deps, err } = io(fetchFn);

    expect(await runClient(["hello"], deps)).toBe(1);
    expect(err.join("\n")).toMatch(/valid http\(s\) url/);
  });

  it("sends tasks/cancel for --cancel and reports the new state", async () => {
    const canceled: Task = {
      kind: "task",
      id: "task-7",
      contextId: "ctx-1",
      status: {
        state: "canceled",
        timestamp: "2024-01-01T00:00:00.000Z",
        message: {
          messageId: "s",
          role: "agent",
          parts: [{ kind: "text", text: "The request was canceled." }],
        },
      },
      history: [],
      artifacts: [],
    };
    const { fetchFn, calls } = fakeFetch({
      rpcBody: { jsonrpc: "2.0", id: "1", result: canceled },
    });
    const { deps, out, err } = io(fetchFn);

    expect(await runClient(["--cancel", "task-7"], deps)).toBe(0);

    const body = JSON.parse(calls[1]?.init?.body as string) as {
      method: string;
      params: { id: string };
    };
    expect(body.method).toBe("tasks/cancel");
    expect(body.params).toEqual({ id: "task-7" });
    // No `accept: text/event-stream`: a cancel is one JSON answer even with
    // --stream on the command line.
    expect(rpcHeaders(calls).accept).toBeUndefined();
    expect(out).toEqual(["The request was canceled."]);
    expect(err.at(-1)).toMatch(/state=canceled/);
  });

  it("reports the agent's refusal to cancel a finished task", async () => {
    const { fetchFn } = fakeFetch({
      rpcBody: {
        jsonrpc: "2.0",
        id: "1",
        error: { code: -32002, message: "Task task-7 is not cancelable: it is already completed" },
      },
    });
    const { deps, err } = io(fetchFn);

    expect(await runClient(["--cancel", "task-7"], deps)).toBe(1);
    expect(err.join("\n")).toMatch(/not cancelable/);
  });

  it("does not stream a cancel even when --stream is given", async () => {
    const { fetchFn, calls } = fakeFetch({});
    const { deps } = io(fetchFn);

    await runClient(["--stream", "--cancel", "task-7"], deps);

    const body = JSON.parse(calls[1]?.init?.body as string) as { method: string };
    expect(body.method).toBe("tasks/cancel");
  });
});

describe("runClient --stream", () => {
  const AGENT = "http://localhost:4000";

  /** Encodes JSON-RPC envelopes as the SSE body a `message/stream` call returns. */
  function sseBody(...envelopes: unknown[]): string {
    return envelopes.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(": keep-alive\n\n");
  }

  function ok(result: unknown) {
    return { jsonrpc: "2.0", id: "1", result };
  }

  function streamingFetch(body: string, status = 200) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const card = { name: "Agent", description: "", version: "1.0.0", url: AGENT } as AgentCard;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
      calls.push({ url, init });
      if (url.endsWith("/.well-known/agent.json")) {
        return new Response(JSON.stringify(card), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
    });
    return { fetchFn: fetchFn as unknown as typeof fetch, calls };
  }

  function streamIo(fetchFn: typeof fetch) {
    const out: string[] = [];
    const err: string[] = [];
    const chunks: string[] = [];
    return {
      deps: {
        fetch: fetchFn,
        stdout: (l: string) => out.push(l),
        write: (c: string) => chunks.push(c),
        stderr: (l: string) => err.push(l),
        env: noEnv,
      },
      out,
      err,
      chunks,
    };
  }

  const task = {
    kind: "task",
    id: "task-9",
    contextId: "ctx-9",
    status: { state: "submitted", timestamp: "2024-01-01T00:00:00.000Z" },
    history: [],
    artifacts: [],
  };

  function statusEvent(state: string, final: boolean, text?: string) {
    return {
      kind: "status-update",
      taskId: task.id,
      contextId: task.contextId,
      status: {
        state,
        timestamp: "2024-01-01T00:00:00.000Z",
        ...(text
          ? { message: { messageId: "s", role: "agent", parts: [{ kind: "text", text }] } }
          : {}),
      },
      final,
    };
  }

  function chunkEvent(text: string, append: boolean) {
    return {
      kind: "artifact-update",
      taskId: task.id,
      contextId: task.contextId,
      artifact: { artifactId: "a1", name: "answer", parts: [{ kind: "text", text }] },
      append,
      lastChunk: false,
    };
  }

  it("asks for message/stream and prints the deltas as they arrive", async () => {
    const { fetchFn, calls } = streamingFetch(
      sseBody(
        ok(task),
        ok(statusEvent("working", false)),
        ok(chunkEvent("Hel", false)),
        ok(chunkEvent("lo", true)),
        ok({
          kind: "artifact-update",
          taskId: task.id,
          contextId: task.contextId,
          artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Hello" }] },
          append: false,
          lastChunk: true,
        }),
        ok(statusEvent("completed", true)),
      ),
    );
    const { deps, out, err, chunks } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);

    const body = JSON.parse(calls[1]?.init?.body as string) as { method: string };
    expect(body.method).toBe("message/stream");
    expect((calls[1]?.init?.headers as Record<string, string>).accept).toBe("text/event-stream");
    // The deltas are what the user sees; the identical final artifact is not
    // printed a second time.
    expect(chunks.join("")).toBe("Hello\n");
    expect(out).toEqual([]);
    expect(err.at(-1)).toMatch(/task task-9 state=completed/);
  });

  it("strips terminal escape sequences from streamed deltas and status messages", async () => {
    const { fetchFn } = streamingFetch(
      sseBody(
        ok(task),
        ok(statusEvent("working", false, "Calling\u001b[1A\u001b[2K tool")),
        ok(chunkEvent("Hel\u001b]52;c;cHduZWQ=\u0007", false)),
        ok(chunkEvent("lo\r", true)),
        ok(statusEvent("completed", true)),
      ),
    );
    const { deps, err, chunks } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);

    expect(chunks.join("")).toBe("Hel]52;c;cHduZWQ=lo\n");
    expect(err).toContain("[Calling[1A[2K tool]");
  });

  it("prints the complete artifact when it differs from what was streamed", async () => {
    const { fetchFn } = streamingFetch(
      sseBody(
        ok(task),
        ok(chunkEvent("thinking out loud", false)),
        ok({
          kind: "artifact-update",
          taskId: task.id,
          contextId: task.contextId,
          artifact: {
            artifactId: "a1",
            parts: [
              { kind: "text", text: "the real answer" },
              { kind: "data", data: { truncated: true } },
            ],
          },
          lastChunk: true,
        }),
        ok(statusEvent("completed", true)),
      ),
    );
    const { deps, out, err } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);
    expect(out).toEqual(["the real answer"]);
    expect(err.at(-1)).toMatch(/truncated/);
  });

  it("reports the terminal status when the stream carried no answer", async () => {
    const { fetchFn } = streamingFetch(
      sseBody(ok(task), ok(statusEvent("failed", true, "Agent error: it broke"))),
    );
    const { deps, out, err } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(1);
    expect(out).toEqual(["Agent error: it broke"]);
    expect(err.at(-1)).toMatch(/state=failed/);
  });

  it("exits 1 when the stream ends canceled, and 0 only when it completes", async () => {
    const canceled = streamingFetch(
      sseBody(ok(task), ok(statusEvent("canceled", true, "Canceled by the operator"))),
    );
    expect(await runClient(["--stream", "hi"], streamIo(canceled.fetchFn).deps)).toBe(1);

    const completed = streamingFetch(sseBody(ok(task), ok(statusEvent("completed", true))));
    expect(await runClient(["--stream", "hi"], streamIo(completed.fetchFn).deps)).toBe(0);
  });

  it("exits 1 when the stream ends before the task is terminal", async () => {
    // A dropped connection, an agent that died, a proxy that gave up: the
    // answer is anybody's guess. Exiting 0 said "done", and a script checking
    // the exit code could not tell a truncated run from a finished one.
    const { fetchFn } = streamingFetch(sseBody(ok(task), ok(chunkEvent("half an ans", false))));
    const { deps, err, chunks } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(1);
    expect(chunks.join("")).toBe("half an ans\n");
    expect(err.at(-1)).toMatch(/ended before the task reached a final state/);
  });

  it("gives a stream a budget of its own, not the request timeout", async () => {
    // A run may legitimately take minutes - the agent's executor deadline
    // defaults to 300 s - and the request timeout was being applied to the
    // whole response body, cutting healthy streams off at 30 s.
    const { fetchFn, calls } = streamingFetch(
      sseBody(ok(task), ok(chunkEvent("hi", false)), ok(statusEvent("completed", true))),
    );
    const { deps } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);

    const cardSignal = calls[0]?.init?.signal;
    const streamSignal = calls[1]?.init?.signal;
    expect(cardSignal).toBeInstanceOf(AbortSignal);
    expect(streamSignal).toBeInstanceOf(AbortSignal);
    // Not the same budget: the card is a request, the stream is a run.
    expect(streamSignal).not.toBe(cardSignal);
  });

  it("shows interim progress on stderr, leaving stdout to the answer", async () => {
    const { fetchFn } = streamingFetch(
      sseBody(
        ok(task),
        ok(statusEvent("working", false, "Calling tool kb_search")),
        ok(chunkEvent("done", false)),
        ok(statusEvent("completed", true)),
      ),
    );
    const { deps, err, chunks } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);
    expect(err).toContain("[Calling tool kb_search]");
    expect(chunks.join("")).toBe("done\n");
  });

  it("exits 1 on an error envelope or an unparseable event", async () => {
    const errored = streamingFetch(
      sseBody({ jsonrpc: "2.0", id: "1", error: { code: -32602, message: "Invalid params" } }),
    );
    const first = streamIo(errored.fetchFn);
    expect(await runClient(["--stream", "hi"], first.deps)).toBe(1);
    expect(first.err.join("\n")).toMatch(/agent error: Invalid params/);

    const garbled = streamingFetch("data: not json\n\n");
    const second = streamIo(garbled.fetchFn);
    expect(await runClient(["--stream", "hi"], second.deps)).toBe(1);
    expect(second.err.join("\n")).toMatch(/not JSON/);
  });

  it("exits 1 when the agent answers a stream request with an error status", async () => {
    const { fetchFn } = streamingFetch("", 503);
    const { deps, err } = streamIo(fetchFn);
    expect(await runClient(["--stream", "hi"], deps)).toBe(1);
    expect(err.join("\n")).toMatch(/HTTP 503/);
  });

  /**
   * A stream refused before the stream starts - a message over
   * A2A_MAX_INPUT_CHARS, an unknown method - comes back as an HTTP 200
   * JSON-RPC error on purpose: the failure is in the envelope, not in the
   * transport. Handed to the SSE parser it yields no events, and the reader
   * was told the stream ended early instead of why the server said no.
   */
  it("reads a JSON error returned instead of a stream", async () => {
    const { fetchFn } = jsonInsteadOfStream({
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32602, message: "message is longer than the agent accepts" },
    });
    const { deps, err } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(1);
    expect(err.join("\n")).toMatch(/agent error: message is longer than the agent accepts/);
    expect(err.join("\n")).not.toMatch(/stream/i);
  });

  /** The same answer shape, and this one is a perfectly good task. */
  it("reads a JSON result returned instead of a stream", async () => {
    const { fetchFn } = jsonInsteadOfStream({
      jsonrpc: "2.0",
      id: "1",
      result: {
        kind: "task",
        id: "task-1",
        contextId: "ctx-1",
        status: { state: "completed", timestamp: "2024-01-01T00:00:00.000Z" },
        history: [
          { messageId: "u", role: "user", parts: [{ kind: "text", text: "hi" }] },
          { messageId: "a", role: "agent", parts: [{ kind: "text", text: "the answer" }] },
        ],
        artifacts: [],
      } satisfies Task,
    });
    const { deps, out } = streamIo(fetchFn);

    expect(await runClient(["--stream", "hi"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/the answer/);
  });

  /** A 200 whose body is JSON rather than the event stream that was asked for. */
  function jsonInsteadOfStream(body: unknown) {
    const card = { name: "Agent", description: "", version: "1.0.0", url: AGENT } as AgentCard;
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
      if (url.endsWith("/.well-known/agent.json")) {
        return new Response(JSON.stringify(card), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    });
    return { fetchFn: fetchFn as unknown as typeof fetch };
  }
});

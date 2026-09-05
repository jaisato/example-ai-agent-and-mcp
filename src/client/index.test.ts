import { describe, it, expect, vi } from "vitest";
import { isValidHttpUrl, parseArgs, runClient, sameOrigin, UsageError } from "./index.js";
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

    expect(code).toBe(0);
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
});

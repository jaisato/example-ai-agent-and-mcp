import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  childEnv,
  collectText,
  describeResult,
  forwardLines,
  McpToolClient,
  McpToolFailed,
  McpUnavailableError,
} from "./mcp-client.js";
import type { Logger } from "../shared/logger.js";

describe("collectText", () => {
  it("joins text blocks and ignores non-text content", () => {
    const content = [
      { type: "text", text: "first" },
      { type: "image", data: "..." },
      { type: "text", text: "second" },
    ];
    expect(collectText(content)).toBe("first\nsecond");
  });

  it("returns an empty string for non-array input", () => {
    expect(collectText(undefined)).toBe("");
    expect(collectText("nope")).toBe("");
    expect(collectText(null)).toBe("");
  });
});

describe("describeResult", () => {
  /**
   * A tool may legitimately answer with structured output and, per the spec, an
   * empty `content` beside it. Reading text blocks alone turned that into
   * "(empty tool response)": the model lost the answer it had asked for and
   * either invented one or called the tool again - which for a tool with side
   * effects is the worse half of the two.
   */
  it("serialises structured output when there are no blocks to read", () => {
    expect(describeResult({ content: [], structuredContent: { total: 3 } })).toBe(
      '{\n  "total": 3\n}',
    );
  });

  it("does not repeat structured output a server already mirrored into text", () => {
    const out = describeResult({
      content: [{ type: "text", text: "3 notes" }],
      structuredContent: { total: 3 },
    });
    expect(out).toBe("3 notes");
  });

  /**
   * Only text can be the structured payload written out again, so only text
   * suppresses it. A marker names a block and carries none of its fields:
   * suppressing on any block at all sent the model "[image (image/png)]" and
   * nothing else, which is a description of the envelope in place of the
   * answer inside it.
   */
  it("keeps structured output beside a block that only names itself", () => {
    expect(
      describeResult({
        content: [{ type: "image", mimeType: "image/png", data: "iVBOR" }],
        structuredContent: { total: 3 },
      }),
    ).toBe('[image (image/png)]\n{\n  "total": 3\n}');

    // And still not beside text, whichever else the result carries.
    expect(
      describeResult({
        content: [
          { type: "text", text: "3 notes" },
          { type: "image", mimeType: "image/png", data: "iVBOR" },
        ],
        structuredContent: { total: 3 },
      }),
    ).toBe("3 notes\n[image (image/png)]");
  });

  it("names a resource and carries its text", () => {
    expect(
      describeResult({
        content: [{ type: "resource", resource: { uri: "kb://notes/1", text: "the note" } }],
      }),
    ).toBe("[resource kb://notes/1]\nthe note");
  });

  /** An image belongs in the context as "there is one", never as its base64. */
  it("names a non-text block instead of dropping it or inlining it", () => {
    const out = describeResult({
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo".repeat(500) }],
    });
    expect(out).toBe("[image (image/png)]");
  });

  /**
   * A resource link is a pointer, and both halves of it are required by the
   * protocol. Named "[resource_link]" and nothing else, the model was told a
   * resource exists and not which one: it could neither say so to the user nor
   * read it with the tool that takes a uri.
   */
  it("carries the name and uri of a resource link", () => {
    expect(
      describeResult({
        content: [
          {
            type: "resource_link",
            uri: "kb://notes/7",
            name: "Deploy runbook",
            mimeType: "text/markdown",
          },
        ],
      }),
    ).toBe("[resource_link Deploy runbook -> kb://notes/7 (text/markdown)]");
  });

  it("adds the description of a resource link when it has one", () => {
    expect(
      describeResult({
        content: [
          {
            type: "resource_link",
            uri: "kb://notes/7",
            name: "Deploy runbook",
            description: "How the agent is released",
          },
        ],
      }),
    ).toBe("[resource_link Deploy runbook -> kb://notes/7]\nHow the agent is released");
  });

  it("keeps text blocks exactly as they were", () => {
    expect(describeResult({ content: [{ type: "text", text: "plain" }] })).toBe("plain");
    expect(describeResult({ content: [] })).toBe("");
    expect(describeResult(undefined)).toBe("");
  });

  it("says so rather than throwing when the structured output will not serialise", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(describeResult({ content: [], structuredContent: cyclic })).toMatch(
      /could not be serialised/,
    );
  });
});

describe("childEnv", () => {
  it("keeps only string-valued entries", () => {
    const out = childEnv({ PATH: "/bin", HOME: undefined, LOG_LEVEL: "debug" }, [
      "PATH",
      "HOME",
      "LOG_LEVEL",
    ]);
    expect(out).toEqual({ PATH: "/bin", LOG_LEVEL: "debug" });
  });

  it("does not forward the agent's credentials to the child process", () => {
    const out = childEnv({
      ANTHROPIC_API_KEY: "sk-secret",
      A2A_AUTH_TOKEN: "bearer-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      MCP_KB_PATH: "/data/kb.json",
      PATH: "/usr/bin",
    });

    expect(out).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(out).not.toHaveProperty("A2A_AUTH_TOKEN");
    expect(out).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(Object.values(out)).not.toContain("sk-secret");
  });

  it("forwards what the knowledge-base server needs to run", () => {
    const out = childEnv({
      MCP_KB_PATH: "/data/kb.json",
      LOG_LEVEL: "debug",
      NODE_ENV: "production",
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-secret",
    });

    expect(out).toEqual({
      MCP_KB_PATH: "/data/kb.json",
      LOG_LEVEL: "debug",
      NODE_ENV: "production",
      PATH: "/usr/bin",
    });
  });
});

describe("forwardLines", () => {
  it("emits complete non-empty lines and flushes the last partial line on end", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    forwardLines(stream, (line) => lines.push(line));
    const ended = new Promise<void>((resolve) => stream.on("end", resolve));

    stream.write("first\nsec");
    stream.write("ond  \n\n   \nthird");
    stream.end();
    await ended;

    expect(lines).toEqual(["first", "second", "third"]);
  });

  /**
   * A child that never writes a newline - a JSON blob on the wrong descriptor,
   * a progress bar made of carriage returns - had every byte of it held here,
   * and the agent's memory grew with a stream it does not control.
   */
  it("cuts a line that never ends rather than buffering it without limit", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    forwardLines(stream, (line) => lines.push(line));
    const ended = new Promise<void>((resolve) => stream.on("end", resolve));

    // Three chunks of six kilobytes, and not one newline among them.
    for (let i = 0; i < 3; i++) stream.write("x".repeat(6 * 1024));
    stream.end();
    await ended;

    // Nothing is lost: 18 KB arrive as two full lines and the remainder.
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.length <= 8 * 1024)).toBe(true);
    expect(lines.join("").length).toBe(18 * 1024);
  });
});

type MockLogger = Logger & {
  debug: ReturnType<typeof vi.fn>;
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

interface FakeClient {
  onclose?: () => void;
  onerror?: (err: Error) => void;
  connect: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setNotificationHandler: ReturnType<typeof vi.fn>;
  /** Fires the handler the client registered for `notifications/tools/list_changed`. */
  notifyToolsChanged: () => void;
}

function fakeClient(overrides: Partial<FakeClient> = {}): FakeClient {
  const handlers = new Map<string, () => void>();
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({
      tools: [{ name: "kb_search", description: "search", inputSchema: { type: "object" } }],
    }),
    callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "hit" }] }),
    close: vi.fn().mockResolvedValue(undefined),
    // The SDK keys handlers by the `method` its schema pins; the fake does the
    // same so a test fires the one the client actually registered.
    setNotificationHandler: vi.fn((schema: unknown, handler: () => void) => {
      handlers.set(methodOf(schema), handler);
    }),
    notifyToolsChanged: () => handlers.get("notifications/tools/list_changed")?.(),
    ...overrides,
  };
}

/** The literal `method` a notification schema accepts. */
function methodOf(schema: unknown): string {
  const shape = (schema as { shape?: { method?: { value?: unknown } } }).shape;
  return typeof shape?.method?.value === "string" ? shape.method.value : "";
}

function fakeTransport(stderr: PassThrough | null = null, pid: number | null = 4242) {
  return {
    stderr,
    pid,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as StdioClientTransport;
}

/**
 * Builds a McpToolClient over fake SDK objects. `clients` are handed out in
 * order, one per connection attempt; the last one repeats.
 */
function makeMcp(
  opts: {
    clients?: FakeClient[];
    transport?: StdioClientTransport;
    reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
    stopTimeoutMs?: number;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
) {
  const logger = makeLogger();
  const clients = opts.clients ?? [fakeClient()];
  const created: FakeClient[] = [];
  const mcp = new McpToolClient({
    command: "node",
    args: ["server.js"],
    logger,
    reconnect: opts.reconnect ?? { baseDelayMs: 100, maxDelayMs: 1_000, maxAttempts: 0 },
    stopTimeoutMs: opts.stopTimeoutMs,
    kill: opts.kill,
    createTransport: () => opts.transport ?? fakeTransport(),
    createClient: () => {
      const next = clients[Math.min(created.length, clients.length - 1)];
      if (!next) throw new Error("no fake client configured");
      created.push(next);
      return next as unknown as Client;
    },
  });
  return { mcp, logger, created };
}

describe("McpToolClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("connects, lists tools once and serves the cached list afterwards", async () => {
    const { mcp, logger, created } = makeMcp();

    await mcp.start();
    const first = await mcp.listTools();
    const second = await mcp.listTools();

    expect(mcp.isHealthy()).toBe(true);
    expect(first).toEqual([
      { name: "kb_search", description: "search", inputSchema: { type: "object" } },
    ]);
    expect(second).toBe(first);
    expect(created[0]?.listTools).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith({ pid: 4242 }, "MCP client connected");
  });

  /**
   * `tools/list` is paginated. Reading one page cached it as the whole set, so
   * the tools after it were never shown to the model and could not be called
   * for the life of the connection.
   */
  it("follows every tools/list cursor before caching", async () => {
    const client = fakeClient({
      listTools: vi
        .fn()
        .mockResolvedValueOnce({ tools: [{ name: "one" }], nextCursor: "page-2" })
        .mockResolvedValueOnce({ tools: [{ name: "two" }], nextCursor: "page-3" })
        .mockResolvedValueOnce({ tools: [{ name: "three" }] }),
    });
    const { mcp } = makeMcp({ clients: [client] });

    await mcp.start();
    const tools = await mcp.listTools();

    expect(tools.map((t) => t.name)).toEqual(["one", "two", "three"]);
    expect(client.listTools).toHaveBeenNthCalledWith(2, { cursor: "page-2" }, expect.anything());
  });

  /**
   * A server may add or remove tools while connected, and the cache was only
   * dropped when the connection was. Every turn after such a change offered
   * the model the tools of a server that no longer has them.
   */
  it("reads the tool list again after the server says it changed", async () => {
    const client = fakeClient({
      listTools: vi
        .fn()
        .mockResolvedValueOnce({ tools: [{ name: "one" }] })
        .mockResolvedValueOnce({ tools: [{ name: "one" }, { name: "two" }] }),
    });
    const { mcp, logger } = makeMcp({ clients: [client] });

    await mcp.start();
    expect((await mcp.listTools()).map((t) => t.name)).toEqual(["one"]);

    client.notifyToolsChanged();

    expect((await mcp.listTools()).map((t) => t.name)).toEqual(["one", "two"]);
    expect(client.listTools).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledWith(
      "MCP server changed its tool list; it will be read again",
    );
  });

  /**
   * The notification lands while the listing is on the wire. It cleared a
   * cache that was already empty, and the answer already in flight then wrote
   * the pre-change list into it - so the invalidation was undone by the very
   * read it was meant to invalidate, and the stale list stood for the life of
   * the connection.
   */
  it("does not cache a tool list the server changed while it was being read", async () => {
    let changed = () => {};
    const client = fakeClient({
      listTools: vi
        .fn()
        .mockImplementationOnce(async () => {
          changed();

          return { tools: [{ name: "one" }] };
        })
        .mockResolvedValue({ tools: [{ name: "one" }, { name: "two" }] }),
    });
    const { mcp, logger } = makeMcp({ clients: [client] });

    await mcp.start();
    changed = () => client.notifyToolsChanged();

    // What was read is still answered - it is a moment old, not wrong.
    expect((await mcp.listTools()).map((t) => t.name)).toEqual(["one"]);
    expect(logger.info).toHaveBeenCalledWith(
      "the MCP tool list changed while it was being read; it will be read again",
    );

    // But it was not kept, so the next turn sees the server's list.
    expect((await mcp.listTools()).map((t) => t.name)).toEqual(["one", "two"]);
    expect(client.listTools).toHaveBeenCalledTimes(2);
  });

  /** A notification from a connection already replaced says nothing about this one. */
  it("ignores a tool-list notification from a connection it has moved on from", async () => {
    const first = fakeClient();
    const second = fakeClient();
    const { mcp } = makeMcp({ clients: [first, second], reconnect: { baseDelayMs: 1 } });

    await mcp.start();
    await mcp.listTools();
    first.onclose?.();
    await vi.waitFor(() => expect(mcp.isHealthy()).toBe(true));
    await mcp.listTools();
    const readsSoFar = second.listTools.mock.calls.length;

    first.notifyToolsChanged();
    await mcp.listTools();

    expect(second.listTools).toHaveBeenCalledTimes(readsSoFar);
  });

  /**
   * The page guard bounds the work; caching what it cut short would make that
   * prefix this connection's tool list for good - the permanence the
   * pagination fix was about, reached from the other side.
   */
  it("does not cache a tool list the page guard cut short", async () => {
    // Always another page, and always a new cursor, so the guard is what ends
    // the loop rather than the server.
    let page = 0;
    const client = fakeClient({
      listTools: vi.fn().mockImplementation(() => {
        page += 1;

        return Promise.resolve({ tools: [{ name: `t${page}` }], nextCursor: `page-${page}` });
      }),
    });
    const { mcp, logger } = makeMcp({ clients: [client] });

    await mcp.start();
    const first = await mcp.listTools();

    expect(first).toHaveLength(50);
    expect(client.listTools).toHaveBeenCalledTimes(50);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ pages: 50 }),
      expect.stringContaining("will not be cached"),
    );

    // Read again rather than served from a cache, so a server that comes back
    // under the bound is read whole.
    await mcp.listTools();
    expect(client.listTools).toHaveBeenCalledTimes(100);
  });

  it("stops rather than spinning on a server whose cursor never advances", async () => {
    const client = fakeClient({
      listTools: vi.fn().mockResolvedValue({ tools: [{ name: "one" }], nextCursor: "same" }),
    });
    const { mcp } = makeMcp({ clients: [client] });

    await mcp.start();
    const tools = await mcp.listTools();

    // The first page, then one more that repeats the cursor, and no third.
    expect(client.listTools).toHaveBeenCalledTimes(2);
    expect(tools).toHaveLength(2);
  });

  it("normalises tool results and surfaces tool errors with their text", async () => {
    const client = fakeClient({
      callTool: vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: "hit" }] })
        .mockResolvedValueOnce({ content: [] })
        .mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: "bad input" }] }),
    });
    const { mcp } = makeMcp({ clients: [client] });
    await mcp.start();

    expect(await mcp.callTool("kb_search", { query: "x" })).toBe("hit");
    expect(await mcp.callTool("kb_search", {})).toBe("(empty tool response)");
    // A tool that ran and failed is its own error type, carrying the tool's
    // own words: `tool-error.ts` classifies it apart from a transport failure.
    const failure: unknown = await mcp.callTool("kb_add", {}).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(McpToolFailed);
    expect((failure as McpToolFailed).tool).toBe("kb_add");
    expect((failure as Error).message).toBe("bad input");
  });

  it("cuts an oversized tool result and says it cut it", async () => {
    const huge = "x".repeat(250_000);
    const client = fakeClient({
      callTool: vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: huge }] })
        .mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: huge }] }),
    });
    const { mcp } = makeMcp({ clients: [client] });
    await mcp.start();

    // The whole thing would go into the next model request and stay in the
    // task's artifact; the marker is what stops the model reading half a
    // document as a whole one.
    const out = await mcp.callTool("kb_search", { query: "x" });
    expect(out.length).toBeLessThan(huge.length);
    expect(out.startsWith("x".repeat(100_000))).toBe(true);
    expect(out).toContain("truncated: the tool returned 250000 characters");

    const failure: unknown = await mcp.callTool("kb_add", {}).catch((e: unknown) => e);
    expect((failure as Error).message.length).toBeLessThan(huge.length);
    expect((failure as Error).message).toContain("truncated");
  });

  it("names a tool failure with no text at all", async () => {
    const client = fakeClient({
      callTool: vi.fn().mockResolvedValue({ isError: true, content: [] }),
    });
    const { mcp } = makeMcp({ clients: [client] });
    await mcp.start();
    await expect(mcp.callTool("kb_add", {})).rejects.toThrow(/reported an error/);
  });

  it("threads the caller's signal through to the SDK request", async () => {
    const { mcp, created } = makeMcp();
    await mcp.start();
    const controller = new AbortController();

    await mcp.listTools({ signal: controller.signal });
    await mcp.callTool("kb_search", { query: "x" }, { signal: controller.signal });

    expect(created[0]?.listTools).toHaveBeenCalledWith(undefined, { signal: controller.signal });
    expect(created[0]?.callTool).toHaveBeenCalledWith(
      { name: "kb_search", arguments: { query: "x" } },
      undefined,
      { signal: controller.signal },
    );
  });

  /**
   * The transport spawns the child before the handshake begins, so a handshake
   * that rejects leaves a running child nobody is holding: start() propagates,
   * the pool only stops the clients whose start() fulfilled, and the
   * entrypoint exits. Closed here, before the caller hears about it.
   */
  it("closes the child when the handshake rejects after the spawn", async () => {
    const transport = fakeTransport();
    const client = fakeClient({
      connect: vi.fn().mockRejectedValue(new Error("unsupported protocol version")),
    });
    const { mcp } = makeMcp({ clients: [client], transport });

    await expect(mcp.start()).rejects.toThrow("unsupported protocol version");

    expect(client.close).toHaveBeenCalledOnce();
    expect(transport.close).toHaveBeenCalledOnce();
    expect(mcp.isHealthy()).toBe(false);
  });

  /**
   * Fifty pages bounded the round trips and nothing else: every descriptor and
   * input schema was appended without a total, and the executor puts the whole
   * catalogue in each model request - so a large but valid catalogue took the
   * memory of the process and then the room in the request. Cut at the budget
   * and, like a list the page bound cut short, not cached: what is served is a
   * prefix, and a prefix must not become this connection's tool list for good.
   */
  it("stops reading a catalogue past what it will hold, and does not cache it", async () => {
    const page = (from: number) =>
      Array.from({ length: 100 }, (_, i) => ({
        name: `tool_${from + i}`,
        description: "x".repeat(2_000),
      }));
    const listTools = vi
      .fn()
      .mockResolvedValueOnce({ tools: page(0), nextCursor: "a" })
      .mockResolvedValueOnce({ tools: page(100), nextCursor: "b" })
      .mockResolvedValue({ tools: page(200), nextCursor: "c" });
    const { mcp, logger } = makeMcp({ clients: [fakeClient({ listTools })] });

    await mcp.start();
    const tools = await mcp.listTools();

    // Bounded, and short of everything the server offered.
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBeLessThanOrEqual(200);
    expect(listTools.mock.calls.length).toBeLessThan(50);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ overBudget: true }),
      expect.stringContaining("more tools than we will hold"),
    );

    // Not cached: the next turn asks again rather than keeping the prefix.
    const afterFirst = listTools.mock.calls.length;
    await mcp.listTools();
    expect(listTools.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it("rejects start() when the child cannot be spawned, and schedules no reconnect", async () => {
    vi.useFakeTimers();
    const client = fakeClient({ connect: vi.fn().mockRejectedValue(new Error("spawn ENOENT")) });
    const { mcp } = makeMcp({ clients: [client] });

    await expect(mcp.start()).rejects.toThrow("spawn ENOENT");

    expect(mcp.isHealthy()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(mcp.callTool("kb_search", {})).rejects.toBeInstanceOf(McpUnavailableError);
  });

  it("marks itself unhealthy, drops the tool cache and reconnects when the child exits", async () => {
    vi.useFakeTimers();
    const second = fakeClient({
      listTools: vi.fn().mockResolvedValue({
        tools: [{ name: "kb_search", description: "v2", inputSchema: { type: "object" } }],
      }),
    });
    const { mcp, logger, created } = makeMcp({ clients: [fakeClient(), second] });
    await mcp.start();
    await mcp.listTools();

    // The SDK reports the child's exit through the client's onclose hook.
    created[0]?.onclose?.();

    expect(mcp.isHealthy()).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("MCP server connection closed unexpectedly");
    await expect(mcp.callTool("kb_search", {})).rejects.toBeInstanceOf(McpUnavailableError);
    await expect(mcp.listTools()).rejects.toBeInstanceOf(McpUnavailableError);

    await vi.advanceTimersByTimeAsync(100);

    expect(mcp.isHealthy()).toBe(true);
    expect(created).toHaveLength(2);
    // The cache was dropped with the old connection: the new server's tools are what is served.
    expect((await mcp.listTools())[0]?.description).toBe("v2");
  });

  it("backs off exponentially while reconnects keep failing", async () => {
    vi.useFakeTimers();
    const failing = () =>
      fakeClient({ connect: vi.fn().mockRejectedValue(new Error("still down")) });
    const { mcp, logger, created } = makeMcp({
      clients: [fakeClient(), failing(), failing(), fakeClient()],
    });
    await mcp.start();
    created[0]?.onclose?.();

    await vi.advanceTimersByTimeAsync(100); // attempt 1 fails
    await vi.advanceTimersByTimeAsync(200); // attempt 2 fails
    expect(mcp.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(400); // attempt 3 connects

    expect(mcp.isHealthy()).toBe(true);
    const delays = logger.warn.mock.calls
      .filter((c) => c[1] === "reconnecting to the MCP server")
      .map((c) => (c[0] as { delayMs: number }).delayMs);
    expect(delays).toEqual([100, 200, 400]);
  });

  it("stops retrying after maxAttempts and says so", async () => {
    vi.useFakeTimers();
    const failing = fakeClient({ connect: vi.fn().mockRejectedValue(new Error("down")) });
    const { mcp, logger, created } = makeMcp({
      clients: [fakeClient(), failing],
      reconnect: { baseDelayMs: 100, maxDelayMs: 1_000, maxAttempts: 2 },
    });
    await mcp.start();
    created[0]?.onclose?.();

    await vi.advanceTimersByTimeAsync(100 + 200 + 1);

    expect(mcp.isHealthy()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      { attempts: 2 },
      expect.stringMatching(/attempts exhausted/),
    );
  });

  it("logs each line the child writes to stderr at warn", async () => {
    const stderr = new PassThrough();
    const { mcp, logger } = makeMcp({ transport: fakeTransport(stderr) });
    await mcp.start();
    const drained = new Promise<void>((resolve) => stderr.on("end", resolve));

    stderr.write("[kb-mcp-server] ready on stdio\nsecond ");
    stderr.write("line\n");
    stderr.end();
    await drained;

    expect(logger.warn).toHaveBeenCalledWith(
      { src: "mcp-server" },
      "[kb-mcp-server] ready on stdio",
    );
    expect(logger.warn).toHaveBeenCalledWith({ src: "mcp-server" }, "second line");
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it("stop() closes once, is idempotent and suppresses the reconnect the close would trigger", async () => {
    vi.useFakeTimers();
    const { mcp, logger, created } = makeMcp();
    await mcp.start();

    await mcp.stop();
    await mcp.stop();
    // The SDK fires onclose as part of close(); it must not read as a crash.
    created[0]?.onclose?.();

    expect(created[0]?.close).toHaveBeenCalledOnce();
    expect(mcp.isHealthy()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    await expect(mcp.callTool("kb_search", {})).rejects.toBeInstanceOf(McpUnavailableError);
  });

  it("stop() before start() is a no-op", async () => {
    const { mcp, created } = makeMcp();
    await expect(mcp.stop()).resolves.toBeUndefined();
    expect(created).toHaveLength(0);
  });

  it("stop() cancels a pending reconnect", async () => {
    vi.useFakeTimers();
    const { mcp, created } = makeMcp();
    await mcp.start();
    created[0]?.onclose?.();
    expect(vi.getTimerCount()).toBe(1);

    await mcp.stop();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(created).toHaveLength(1);
  });

  /**
   * stop() can only close what it can see. A reconnect timer that fired just
   * before shutdown leaves a connect() in flight, and publishing its result
   * afterwards marked the pool healthy again and left the child it had just
   * spawned running past the agent's own exit.
   */
  it("closes a connection that finishes after stop() instead of publishing it", async () => {
    vi.useFakeTimers();
    let letTheSlowConnectFinish: (() => void) | undefined;
    const slow = fakeClient({
      connect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            letTheSlowConnectFinish = resolve;
          }),
      ),
    });
    const { mcp, created } = makeMcp({ clients: [fakeClient(), slow] });
    await mcp.start();

    // The child exits, a reconnect is scheduled and starts connecting...
    created[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(created).toHaveLength(2);

    // ...and the agent shuts down while that connect is still pending. The
    // handshake lands during the shutdown, which is what stop() now waits for.
    const stopping = mcp.stop();
    letTheSlowConnectFinish?.();
    await stopping;

    expect(slow.close).toHaveBeenCalledOnce();
    expect(mcp.isHealthy()).toBe(false);
  });

  /**
   * And it waits for that connect rather than returning ahead of it. Closing
   * the attempt afterwards is only half the job: stop() resolving first is
   * what let the shutdown path run to the end of the process while the child
   * was still starting, and nothing closes a child whose parent is gone.
   */
  it("waits for a reconnect already in its handshake before returning", async () => {
    vi.useFakeTimers();
    let letTheSlowConnectFinish: (() => void) | undefined;
    const slow = fakeClient({
      connect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            letTheSlowConnectFinish = resolve;
          }),
      ),
    });
    const { mcp, created } = makeMcp({ clients: [fakeClient(), slow] });
    await mcp.start();

    created[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(created).toHaveLength(2);

    let returned = false;
    const stopping = mcp.stop().then(() => {
      returned = true;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(returned).toBe(false);
    expect(slow.close).not.toHaveBeenCalled();

    letTheSlowConnectFinish?.();
    await stopping;

    expect(returned).toBe(true);
    expect(slow.close).toHaveBeenCalledOnce();
    expect(mcp.isHealthy()).toBe(false);
  });

  /**
   * But it does not wait for one for ever. A server that is spawned and then
   * says nothing leaves the SDK waiting on `initialize`, so the wait above
   * never ended: shutdown hung on a handshake that was never going to finish,
   * the supervisor eventually gave up on the agent, and the child it had
   * spawned outlived both - the very outcome the wait exists to prevent.
   */
  it("gives up on a handshake that never finishes, and kills its child", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const transport = fakeTransport(null, 4242);
    const silent = fakeClient({ connect: vi.fn(() => new Promise<void>(() => undefined)) });
    const { mcp, logger } = makeMcp({ clients: [silent], transport, stopTimeoutMs: 20, kill });

    // start() does not settle either: the handshake is what it waits for.
    void mcp.start().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    let returned = false;
    void mcp.stop().then(() => {
      returned = true;
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(returned).toBe(true);
    expect(kill).toHaveBeenCalledWith(4242, "SIGKILL");
    expect(transport.close).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({ pid: 4242 }, expect.stringMatching(/handshake/));
    expect(mcp.isHealthy()).toBe(false);
  });

  it("kills the child when it does not exit within the stop timeout", async () => {
    const kill = vi.fn();
    const client = fakeClient({ close: vi.fn(() => new Promise<void>(() => undefined)) });
    const { mcp, logger } = makeMcp({ clients: [client], stopTimeoutMs: 20, kill });
    await mcp.start();

    await mcp.stop();

    expect(kill).toHaveBeenCalledWith(4242, "SIGKILL");
    expect(logger.warn).toHaveBeenCalledWith({ pid: 4242 }, expect.stringMatching(/killing/));
  });

  it("kills the child when closing the connection fails outright", async () => {
    const kill = vi.fn();
    const client = fakeClient({ close: vi.fn().mockRejectedValue(new Error("EPIPE")) });
    const { mcp } = makeMcp({ clients: [client], stopTimeoutMs: 20, kill });
    await mcp.start();

    await mcp.stop();

    expect(kill).toHaveBeenCalledWith(4242, "SIGKILL");
  });
});

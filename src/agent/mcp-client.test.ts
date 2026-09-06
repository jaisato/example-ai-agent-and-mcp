import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  childEnv,
  collectText,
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
}

function fakeClient(overrides: Partial<FakeClient> = {}): FakeClient {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({
      tools: [{ name: "kb_search", description: "search", inputSchema: { type: "object" } }],
    }),
    callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "hit" }] }),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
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

    // ...and the agent shuts down while that connect is still pending.
    await mcp.stop();
    letTheSlowConnectFinish?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(slow.close).toHaveBeenCalledOnce();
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

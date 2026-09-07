import { describe, expect, it, vi } from "vitest";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "../shared/logger.js";
import { McpUnavailableError, type McpToolDescriptor, type ToolProvider } from "./mcp-client.js";
import {
  MAX_POOL_TOOLS,
  MAX_SERVERS,
  McpServersConfigError,
  McpToolPool,
  parseMcpServers,
  qualify,
  type McpServerConfig,
} from "./mcp-pool.js";

function makeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

/** A tool server double: its own tools, health flag and call recorder. */
function fakeServer(
  toolNames: string[],
  overrides: Partial<ToolProvider> & { healthy?: boolean } = {},
) {
  const tools: McpToolDescriptor[] = toolNames.map((name) => ({
    name,
    description: `${name} description`,
    inputSchema: { type: "object", properties: {} },
  }));
  let healthy = overrides.healthy ?? true;
  const server = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    isHealthy: vi.fn(() => healthy),
    listTools: vi.fn(async () => tools),
    callTool: vi.fn(async (name: string) => `${name} output`),
    ...overrides,
    setHealthy: (value: boolean) => {
      healthy = value;
    },
  };
  return server as unknown as ToolProvider & {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    listTools: ReturnType<typeof vi.fn>;
    callTool: ReturnType<typeof vi.fn>;
    setHealthy: (value: boolean) => void;
  };
}

function config(name: string): McpServerConfig {
  return { name, command: "node", args: [`${name}.js`] };
}

function makePool(servers: Record<string, ReturnType<typeof fakeServer>>) {
  const logger = makeLogger();
  const pool = new McpToolPool({
    servers: Object.keys(servers).map(config),
    logger,
    createClient: (cfg) => {
      const server = servers[cfg.name];
      if (!server) throw new Error(`no double for ${cfg.name}`);
      return server;
    },
  });
  return { pool, logger };
}

describe("parseMcpServers", () => {
  it("means the bundled server when unset or blank", () => {
    expect(parseMcpServers(undefined)).toBeUndefined();
    expect(parseMcpServers("   ")).toBeUndefined();
  });

  it("parses a list, defaulting args and keeping env", () => {
    const servers = parseMcpServers(
      JSON.stringify([
        { name: "kb", command: "node", args: ["kb.js"], env: { MCP_KB_PATH: "/data/kb.json" } },
        { name: "tickets", command: "./tickets" },
      ]),
    );
    expect(servers).toEqual([
      { name: "kb", command: "node", args: ["kb.js"], env: { MCP_KB_PATH: "/data/kb.json" } },
      { name: "tickets", command: "./tickets", args: [] },
    ]);
  });

  it("refuses JSON it cannot parse, naming it as such", () => {
    expect(() => parseMcpServers("{not json")).toThrow(McpServersConfigError);
    expect(() => parseMcpServers("{not json")).toThrow(/not valid JSON/);
  });

  it("refuses a shape that would leave the agent with fewer tools than expected", () => {
    for (const raw of [
      "[]", // no servers at all
      '"a string"',
      '[{"command":"node"}]', // no name
      '[{"name":"kb"}]', // no command
      '[{"name":"kb","command":""}]',
      '[{"name":"kb","command":"node","args":"kb.js"}]',
      '[{"name":"kb","command":"node"},{"name":"kb","command":"node"}]', // duplicate
      '[{"name":"has space","command":"node"}]',
      '[{"name":"a__b","command":"node"}]', // would break the namespace split
    ]) {
      expect(() => parseMcpServers(raw)).toThrow(McpServersConfigError);
    }
  });

  it("caps how many child processes one agent will manage", () => {
    const many = Array.from({ length: MAX_SERVERS + 1 }, (_, i) => ({
      name: `s${i}`,
      command: "node",
    }));
    expect(() => parseMcpServers(JSON.stringify(many))).toThrow(/invalid/);
  });
});

describe("McpToolPool", () => {
  it("advertises every server's tools under its own prefix", async () => {
    const { pool } = makePool({
      kb: fakeServer(["kb_search", "kb_add"]),
      tickets: fakeServer(["search"]),
    });

    const tools = await pool.listTools();

    expect(tools.map((t) => t.name)).toEqual(["kb__kb_search", "kb__kb_add", "tickets__search"]);
    // Two servers may name a tool the same thing; the prefix is what keeps them
    // apart, and the descriptions are untouched.
    expect(tools.find((t) => t.name === "tickets__search")?.description).toBe("search description");
  });

  /**
   * Each client bounds its own answer, and MAX_SERVERS of them still add up:
   * the sum is what travels in a model request, and a configuration whose
   * catalogue does not fit answers nothing at all. Cut in configuration order,
   * so which tools survive is the operator's ordering and not a race between
   * servers.
   */
  it("cuts the combined catalogue to what one request will carry", async () => {
    const many = (prefix: string, count: number) =>
      fakeServer(Array.from({ length: count }, (_, i) => `${prefix}_${i}`));
    const { pool, logger } = makePool({
      first: many("a", 200),
      second: many("b", 200),
    });

    const tools = await pool.listTools();

    // In configuration order, so the cut falls at the end and not at random:
    // the whole first server, then as much of the second as still fits.
    expect(tools).toHaveLength(MAX_POOL_TOOLS);
    expect(tools[0]?.name).toBe("first__a_0");
    expect(tools[199]?.name).toBe("first__a_199");
    expect(tools[200]?.name).toBe("second__b_0");
    expect(tools.at(-1)?.name).toBe(`second__b_${MAX_POOL_TOOLS - 200 - 1}`);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ offered: 400 }),
      expect.stringContaining("more tools than one request will carry"),
    );
  });

  /** A catalogue that fits is handed over whole, warning about nothing. */
  it("leaves a catalogue inside the budget alone", async () => {
    const { pool, logger } = makePool({ kb: fakeServer(["kb_search", "kb_add"]) });

    expect(await pool.listTools()).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("routes a call to the server named by the prefix, under the tool's own name", async () => {
    const kb = fakeServer(["kb_search"]);
    const tickets = fakeServer(["search"]);
    const { pool } = makePool({ kb, tickets });

    expect(await pool.callTool("tickets__search", { q: "x" })).toBe("search output");
    expect(tickets.callTool).toHaveBeenCalledWith("search", { q: "x" }, {});
    expect(kb.callTool).not.toHaveBeenCalled();
  });

  it("passes the abort signal through to the server it routed to", async () => {
    const kb = fakeServer(["kb_search"]);
    const { pool } = makePool({ kb });
    const signal = AbortSignal.timeout(1_000);

    await pool.callTool("kb__kb_search", {}, { signal });

    expect(kb.callTool).toHaveBeenCalledWith("kb_search", {}, { signal });
  });

  it("rejects a name with an unknown or missing prefix as a bad tool name", async () => {
    const { pool } = makePool({ kb: fakeServer(["kb_search"]) });

    for (const name of ["kb_search", "nope__kb_search", "kb__", "__kb_search", ""]) {
      const err: unknown = await pool.callTool(name, {}).catch((e: unknown) => e);
      // MethodNotFound, so tool-error.ts tells the model to fix the name
      // instead of retrying the one it invented.
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(-32601);
    }
  });

  it("is ready only when every server is, and says which one is not", () => {
    const kb = fakeServer(["kb_search"]);
    const tickets = fakeServer(["search"]);
    const { pool } = makePool({ kb, tickets });

    expect(pool.isHealthy()).toBe(true);
    expect(pool.health()).toEqual([
      { name: "kb", healthy: true },
      { name: "tickets", healthy: true },
    ]);

    tickets.setHealthy(false);
    expect(pool.isHealthy()).toBe(false);
    expect(pool.health()).toEqual([
      { name: "kb", healthy: true },
      { name: "tickets", healthy: false },
    ]);
    expect(pool.servers).toEqual(["kb", "tickets"]);
  });

  it("keeps serving the tools of the servers that are up", async () => {
    // One tool server crashing must not take the others' tools away: it
    // reconnects on its own, and the executor asks again on the next run.
    const kb = fakeServer(["kb_search"]);
    const tickets = fakeServer(["search"], {
      listTools: vi.fn(() => Promise.reject(new McpUnavailableError())),
    });
    const { pool, logger } = makePool({ kb, tickets });

    expect((await pool.listTools()).map((t) => t.name)).toEqual(["kb__kb_search"]);
    // A server that is merely disconnected is not a fault worth logging.
    expect(logger.warn).not.toHaveBeenCalled();
  });

  /**
   * Claude accepts `^[a-zA-Z0-9_-]{1,128}$` as a tool name; MCP puts no such
   * restriction on a server's own. A valid `files.read`, or a name the server
   * prefix pushes past 128, therefore produced a messages.create the API
   * rejects outright - one unusable server taking every answer with it, before
   * the model was even asked.
   */
  it("does not advertise a namespaced name Claude would reject", async () => {
    const kb = fakeServer(["kb_search", "files.read", `x${"y".repeat(130)}`]);
    const { pool, logger } = makePool({ kb });

    expect((await pool.listTools()).map((t) => t.name)).toEqual(["kb__kb_search"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServer: "kb", tool: "files.read" }),
      expect.stringContaining("not one Claude accepts"),
    );
  });

  it("logs and skips a server whose tool listing fails for another reason", async () => {
    const kb = fakeServer(["kb_search"]);
    const broken = fakeServer(["x"], {
      listTools: vi.fn(() => Promise.reject(new Error("malformed schema"))),
    });
    const { pool, logger } = makePool({ kb, broken });

    expect((await pool.listTools()).map((t) => t.name)).toEqual(["kb__kb_search"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServer: "broken" }),
      "listing tools failed",
    );
  });

  it("starts every server and stops every one on shutdown", async () => {
    const kb = fakeServer(["kb_search"]);
    const tickets = fakeServer(["search"]);
    const { pool } = makePool({ kb, tickets });

    await pool.start();
    expect(kb.start).toHaveBeenCalledOnce();
    expect(tickets.start).toHaveBeenCalledOnce();

    await pool.stop();
    expect(kb.stop).toHaveBeenCalledOnce();
    expect(tickets.stop).toHaveBeenCalledOnce();
  });

  it("leaves no child behind when one server cannot start", async () => {
    // Booting green while silently missing half the configured tools is worse
    // than refusing to boot, so a failed start is fatal - and tidy.
    const kb = fakeServer(["kb_search"]);
    const broken = fakeServer(["x"], {
      start: vi.fn(() => Promise.reject(new Error("ENOENT"))),
    });
    const { pool } = makePool({ kb, broken });

    await expect(pool.start()).rejects.toThrow("ENOENT");
    expect(kb.stop).toHaveBeenCalledOnce();
  });

  it("leaves no child behind when the slow one comes up after the failure", async () => {
    // The case the cleanup exists for and used to miss. Promise.all rejected
    // on the first failure while the others were still connecting, so a child
    // that came up afterwards added itself to a list already walked - and
    // stayed running.
    let letSlowFinish: (() => void) | undefined;
    const slow = fakeServer(["slow_search"], {
      start: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            letSlowFinish = resolve;
          }),
      ),
    });
    const broken = fakeServer(["x"], {
      start: vi.fn(() => Promise.reject(new Error("ENOENT"))),
    });
    const { pool } = makePool({ slow, broken });

    const starting = pool.start();
    const rejection = expect(starting).rejects.toThrow("ENOENT");

    // The broken server has already failed; the slow one only comes up now,
    // which is exactly when the old cleanup had finished walking its list.
    await new Promise((resolve) => setTimeout(resolve, 0));
    letSlowFinish?.();

    await rejection;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(slow.stop).toHaveBeenCalledOnce();
  });
});

describe("qualify", () => {
  it("joins a server and a tool with the separator the router splits on", () => {
    expect(qualify("kb", "kb_search")).toBe("kb__kb_search");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createKbServer, main } from "./index.js";
import { KnowledgeBase } from "./store.js";
import { collectText } from "../agent/mcp-client.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kb-mcp-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Connects a real MCP client to `server` over an in-memory transport pair. */
async function connect(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { text: collectText(result.content), isError: result.isError === true };
}

describe("createKbServer", () => {
  it("advertises the three knowledge-base tools with their schemas", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(["kb_add", "kb_list", "kb_search"]);
    const search = tools.find((t) => t.name === "kb_search");
    expect(search?.inputSchema).toMatchObject({ type: "object", required: ["query"] });
    expect(search?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "kb_add")?.annotations?.readOnlyHint).toBe(false);
  });

  it("searches, numbering and tagging the hits", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));

    const hit = await callText(client, "kb_search", { query: "A2A protocol", limit: 1 });
    expect(hit.isError).toBe(false);
    expect(hit.text).toMatch(/^1\. A2A protocol {2}\[a2a, protocol, agents\]\n {3}Agent-to-Agent/);

    const miss = await callText(client, "kb_search", { query: "xylophone" });
    expect(miss.text).toBe("No matching notes.");
  });

  it("adds a note, persists it, and lists it back", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    const client = await connect(createKbServer(kb));

    const added = await callText(client, "kb_add", {
      title: "Runbook",
      body: "Restart pod-foo",
      tags: ["ops"],
    });
    expect(added.isError).toBe(false);
    expect(added.text).toMatch(/^Stored note [0-9a-f-]{36} \("Runbook"\)\.$/);

    const listed = await callText(client, "kb_list", {});
    expect(listed.text).toContain("4. Runbook  [ops]\n   Restart pod-foo");
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { title: string }[] };
    expect(onDisk.notes.map((n) => n.title)).toContain("Runbook");
  });

  it("says so when the knowledge base is empty", async () => {
    const path = join(dir, "kb.json");
    await writeFile(path, JSON.stringify({ notes: [] }), "utf8");
    const client = await connect(createKbServer(await KnowledgeBase.open(path)));
    expect((await callText(client, "kb_list", {})).text).toBe("Knowledge base is empty.");
  });

  it("rejects invalid or oversized input as a tool error, not a crash", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));

    const empty = await callText(client, "kb_search", { query: "" });
    expect(empty.isError).toBe(true);

    const huge = await callText(client, "kb_add", { title: "big", body: "x".repeat(20_001) });
    expect(huge.isError).toBe(true);
    expect(huge.text).toMatch(/body/);
  });

  it("surfaces the store's own caps as tool errors", async () => {
    const kb = await KnowledgeBase.open(undefined, { maxNotes: 3 });
    const client = await connect(createKbServer(kb));
    const full = await callText(client, "kb_add", { title: "one too many", body: "b" });
    expect(full.isError).toBe(true);
    expect(full.text).toMatch(/full/);
    expect(kb.list()).toHaveLength(3);
  });
});

describe("main", () => {
  it("opens the store named by the environment and serves it over the given transport", async () => {
    const path = join(dir, "kb.json");
    const diagnostics: string[] = [];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const server = await main({
      env: { MCP_KB_PATH: path, MCP_KB_MAX_NOTES: "5" },
      createTransport: () => serverTransport,
      diagnostic: (line) => diagnostics.push(line),
    });

    expect(diagnostics).toEqual(["[kb-mcp-server] ready on stdio"]);
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(clientTransport);
    expect((await client.listTools()).tools).toHaveLength(3);
    // The file was created with the seed data on first boot.
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: unknown[] };
    expect(onDisk.notes).toHaveLength(3);
    await server.close();
  });

  it("reports a corrupt store through the diagnostic channel", async () => {
    const path = join(dir, "kb.json");
    await writeFile(path, "not json", "utf8");
    const diagnostics: string[] = [];
    const [, serverTransport] = InMemoryTransport.createLinkedPair();

    await main({
      env: { MCP_KB_PATH: path },
      createTransport: () => serverTransport,
      diagnostic: (line) => diagnostics.push(line),
    });

    expect(diagnostics[0]).toMatch(/^\[kb-store\] knowledge base at .* is invalid; moved it to/);
  });

  it("runs in memory when no path is configured", async () => {
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const diagnostic = vi.fn();
    await expect(
      main({ env: {}, createTransport: () => serverTransport, diagnostic }),
    ).resolves.toBeDefined();
    expect(diagnostic).toHaveBeenCalledWith("[kb-mcp-server] ready on stdio");
  });
});

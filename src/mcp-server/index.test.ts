import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createKbServer,
  DEFAULT_LIST_PAGE,
  kbEnv,
  main,
  MAX_LIST_PAGE,
  MAX_LISTED_RESOURCES,
  MAX_LISTED_TEXT,
  noteUri,
  readDotenvFile,
} from "./index.js";
import { DEFAULT_MAX_NOTE_CHARS, KnowledgeBase, MAX_NOTE_ID_CHARS } from "./store.js";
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
  it("advertises the knowledge-base tools with their schemas and annotations", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual([
      "kb_add",
      "kb_delete",
      "kb_get",
      "kb_list",
      "kb_search",
      "kb_update",
    ]);
    const search = tools.find((t) => t.name === "kb_search");
    expect(search?.inputSchema).toMatchObject({ type: "object", required: ["query"] });
    expect(search?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "kb_add")?.annotations?.readOnlyHint).toBe(false);
    // A client can tell a read from an edit from a deletion before calling.
    expect(tools.find((t) => t.name === "kb_get")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "kb_delete")?.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "kb_update")?.inputSchema).toMatchObject({
      required: ["id"],
    });
  });

  it("searches, numbering and tagging the hits", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));

    const hit = await callText(client, "kb_search", { query: "A2A protocol", limit: 1 });
    expect(hit.isError).toBe(false);
    // The URI comes with the hit, so an answer can cite the note it used.
    expect(hit.text).toMatch(
      /^1\. A2A protocol {2}\[a2a, protocol, agents\]\n {3}kb:\/\/notes\/[0-9a-f-]{36}\n {3}Agent-to-Agent/,
    );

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
    expect(listed.text).toMatch(
      /4\. Runbook {2}\[ops\]\n {3}kb:\/\/notes\/[0-9a-f-]{36}\n {3}Restart pod-foo/,
    );
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { title: string }[] };
    expect(onDisk.notes.map((n) => n.title)).toContain("Runbook");
  });

  /**
   * Unpaged, kb_list returned every note in full - up to MCP_KB_MAX_NOTES of
   * them, each up to MCP_KB_MAX_NOTE_CHARS long. One call could bury the
   * model's context, and the caller paid for all of it.
   */
  it("returns one page of notes and says where the next one starts", async () => {
    const kb = await KnowledgeBase.open(undefined);
    const seeded = kb.count();
    for (let i = 0; i < DEFAULT_LIST_PAGE + 3; i++) {
      await kb.add({ title: `Note ${i}`, body: `body ${i}` });
    }
    const total = seeded + DEFAULT_LIST_PAGE + 3;
    const client = await connect(createKbServer(kb));

    const first = await callText(client, "kb_list", {});
    expect(first.text).toMatch(new RegExp(`^Notes 1-${DEFAULT_LIST_PAGE} of ${total}\\.`));
    expect(first.text).toMatch(
      new RegExp(
        `More: ${total - DEFAULT_LIST_PAGE} left, call again with offset ${DEFAULT_LIST_PAGE}\\.$`,
      ),
    );
    expect(first.text.match(/kb:\/\/notes\//g)).toHaveLength(DEFAULT_LIST_PAGE);

    const rest = await callText(client, "kb_list", { offset: DEFAULT_LIST_PAGE });
    expect(rest.text).toMatch(
      new RegExp(`^Notes ${DEFAULT_LIST_PAGE + 1}-${total} of ${total}\\.`),
    );
    expect(rest.text).not.toMatch(/More:/);
    // The numbering continues rather than starting over at 1.
    expect(rest.text).toContain(`${DEFAULT_LIST_PAGE + 1}. `);

    const past = await callText(client, "kb_list", { offset: total });
    expect(past.text).toBe(`No notes at offset ${total}; the knowledge base holds ${total}.`);
  });

  it("refuses a page larger than the cap instead of serving it", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open(undefined)));

    const tooMany = await callText(client, "kb_list", { limit: MAX_LIST_PAGE + 1 });

    expect(tooMany.isError).toBe(true);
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

  /**
   * Left to throw, whatever the store raised became the tool's error text - a
   * write error carries the knowledge base's path, and the model reads tool
   * errors and repeats them. The other two writes already answered through
   * failure(); this one did not.
   */
  it("reports a failed add without naming the file", async () => {
    const kb = await KnowledgeBase.open();
    vi.spyOn(kb, "add").mockRejectedValue(new Error("EACCES: /srv/secret/kb.json"));
    const client = await connect(createKbServer(kb));

    const res = await callText(client, "kb_add", { title: "x", body: "y" });

    expect(res.isError).toBe(true);
    expect(res.text).toBe("The knowledge base could not be written.");
    expect(res.text).not.toContain("/srv");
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

describe("kb_get, kb_update and kb_delete", () => {
  /** A store with one known note, and a client on top of it. */
  async function withNote(path?: string) {
    const kb = await KnowledgeBase.open(path, { maxNotes: 100 });
    const note = await kb.add({ title: "Runbook", body: "Restart pod-foo", tags: ["ops"] });
    return { kb, note, client: await connect(createKbServer(kb)) };
  }

  it("reads one note by id, URI included", async () => {
    const { note, client } = await withNote();
    const read = await callText(client, "kb_get", { id: note.id });

    expect(read.isError).toBe(false);
    expect(read.text).toContain("Runbook  [ops]");
    expect(read.text).toContain(noteUri(note.id));
    expect(read.text).toContain("Restart pod-foo");
  });

  it("answers a missing id as a tool error, not a crash", async () => {
    const { client } = await withNote();
    for (const [tool, args] of [
      ["kb_get", { id: "nope" }],
      ["kb_update", { id: "nope", title: "x" }],
      ["kb_delete", { id: "nope" }],
    ] as const) {
      const res = await callText(client, tool, args);
      expect(res.isError).toBe(true);
      expect(res.text).toBe("No note with id nope.");
    }
  });

  it("edits only the fields given, and persists the result", async () => {
    const path = join(dir, "kb.json");
    const { kb, note, client } = await withNote(path);

    const updated = await callText(client, "kb_update", { id: note.id, body: "Restart pod-bar" });
    expect(updated.isError).toBe(false);
    expect(updated.text).toMatch(/^Updated note [0-9a-f-]{36} \("Runbook"\)\.$/);

    const after = kb.get(note.id);
    expect(after).toMatchObject({ title: "Runbook", body: "Restart pod-bar", tags: ["ops"] });
    // Identity does not move when the content does.
    expect(after?.id).toBe(note.id);
    expect(after?.createdAt).toBe(note.createdAt);

    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { body: string }[] };
    expect(onDisk.notes.map((n) => n.body)).toContain("Restart pod-bar");
  });

  it("refuses an update that changes nothing", async () => {
    const { note, client } = await withNote();
    const res = await callText(client, "kb_update", { id: note.id });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Nothing to update/);
  });

  it("keeps the size cap on an update, leaving the note as it was", async () => {
    const kb = await KnowledgeBase.open(undefined, { maxNoteChars: 50 });
    const note = await kb.add({ title: "small", body: "body" });
    const client = await connect(createKbServer(kb));

    const res = await callText(client, "kb_update", { id: note.id, body: "x".repeat(100) });

    expect(res.isError).toBe(true);
    // The schema now carries the store's own cap, so the caller is told which
    // field is too long and by how much, rather than being handed a store
    // failure after the call was already accepted.
    expect(res.text).toMatch(/50 character/);
    expect(kb.get(note.id)?.body).toBe("body");
  });

  it("builds the tool schemas from the configured cap, not from the default", async () => {
    // With the compile-time default baked into the schema, raising the limit
    // did nothing at all: the schema refused first and the setting only ever
    // moved the second line of defence.
    const generous = await KnowledgeBase.open(undefined, {
      maxNoteChars: DEFAULT_MAX_NOTE_CHARS + 1000,
    });
    const client = await connect(createKbServer(generous));

    const res = await callText(client, "kb_add", {
      title: "big",
      body: "x".repeat(DEFAULT_MAX_NOTE_CHARS + 500),
    });

    expect(res.isError).toBeFalsy();
    expect(generous.list().length).toBeGreaterThan(0);
  });

  it("deletes a note and stops listing it", async () => {
    const path = join(dir, "kb.json");
    const { kb, note, client } = await withNote(path);

    const res = await callText(client, "kb_delete", { id: note.id });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/^Deleted note [0-9a-f-]{36} \("Runbook"\)\.$/);

    expect(kb.get(note.id)).toBeUndefined();
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { title: string }[] };
    expect(onDisk.notes.map((n) => n.title)).not.toContain("Runbook");
  });

  it("reports a write failure without naming the file", async () => {
    // A filesystem error's message carries a path; the model gets the fact,
    // not the path.
    const kb = await KnowledgeBase.open();
    const note = await kb.add({ title: "x", body: "y" });
    vi.spyOn(kb, "remove").mockRejectedValue(new Error("EACCES: /srv/secret/kb.json"));
    const client = await connect(createKbServer(kb));

    const res = await callText(client, "kb_delete", { id: note.id });

    expect(res.isError).toBe(true);
    expect(res.text).toBe("The knowledge base could not be written.");
    expect(res.text).not.toContain("/srv");
  });
});

describe("kb://notes resources", () => {
  it("lists every note as a resource with its title and tags", async () => {
    const kb = await KnowledgeBase.open();
    const client = await connect(createKbServer(kb));

    const { resources } = await client.listResources();

    expect(resources).toHaveLength(kb.list().length);
    const first = kb.list()[0];
    expect(resources[0]).toMatchObject({
      uri: noteUri(first?.id ?? ""),
      name: first?.title,
      mimeType: "text/plain",
      description: `Tags: ${first?.tags.join(", ")}`,
    });
  });

  /**
   * `resources/list` carries no page - the SDK's template listing takes no
   * cursor and drops a `nextCursor` - so the cap is the only bound there is.
   * Unbounded, a store at MCP_KB_MAX_NOTES answered with every note's title and
   * tags in one frame, which a stdio transport will not carry, for a request a
   * client makes on connect.
   */
  it("names at most MAX_LISTED_RESOURCES notes and says so on stderr", async () => {
    const kb = await KnowledgeBase.open();
    const before = kb.count();
    for (let i = 0; i < MAX_LISTED_RESOURCES + 5 - before; i += 1) {
      await kb.add({ title: `note ${i}`, body: "b" });
    }
    const warnings: string[] = [];
    const client = await connect(createKbServer(kb, (line) => warnings.push(line)));

    const { resources } = await client.listResources();

    expect(kb.count()).toBe(MAX_LISTED_RESOURCES + 5);
    expect(resources).toHaveLength(MAX_LISTED_RESOURCES);
    expect(warnings.join("\n")).toMatch(
      new RegExp(`names ${MAX_LISTED_RESOURCES} of ${MAX_LISTED_RESOURCES + 5} notes`),
    );
    // Everything held back is still addressable, which is what makes the cap a
    // cap and not a loss.
    const held = kb.page(MAX_LISTED_RESOURCES, 1)[0];
    const { contents } = await client.readResource({ uri: noteUri(held?.id ?? "") });
    expect(contents).toHaveLength(1);
  });

  /**
   * A title alone can be the whole of a note's character budget, and a listing
   * is a menu: 500 entries of 20,000 characters is the same frame by another
   * route.
   */
  it("shortens a title and a tag list too long for a listing", async () => {
    const kb = await KnowledgeBase.open();
    const note = await kb.add({ title: "T".repeat(1_000), body: "b", tags: ["g".repeat(1_000)] });
    const client = await connect(createKbServer(kb));

    const { resources } = await client.listResources();
    const listed = resources.find((r) => r.uri === noteUri(note.id));

    expect(listed?.name).toHaveLength(MAX_LISTED_TEXT);
    expect(listed?.name).toMatch(/…$/);
    expect(String(listed?.description)).toHaveLength(MAX_LISTED_TEXT);
  });

  /** And the cut lands between characters, not inside one. */
  it("shortens by code point, so an emoji is never left half written", async () => {
    const kb = await KnowledgeBase.open();
    const note = await kb.add({ title: "🙂".repeat(MAX_LISTED_TEXT + 10), body: "b" });
    const client = await connect(createKbServer(kb));

    const { resources } = await client.listResources();
    const name = String(resources.find((r) => r.uri === noteUri(note.id))?.name);

    expect(Array.from(name)).toHaveLength(MAX_LISTED_TEXT);
    expect(name).toBe(`${"🙂".repeat(MAX_LISTED_TEXT - 1)}…`);
  });

  it("reads one note through its URI", async () => {
    const kb = await KnowledgeBase.open();
    const note = await kb.add({ title: "Runbook", body: "Restart pod-foo", tags: ["ops"] });
    const client = await connect(createKbServer(kb));

    const { contents } = await client.readResource({ uri: noteUri(note.id) });

    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({ uri: noteUri(note.id), mimeType: "text/plain" });
    const content = contents[0];
    expect(content && "text" in content ? content.text : "").toContain("Restart pod-foo");
  });

  /**
   * Ids this server mints are UUIDs, but the store keeps whatever string the
   * file holds - hand-edited, imported, written by something else - and an id
   * is not a URI. Interpolated raw, a slash split the path and the template
   * matched nothing at all, while a space or a letter outside ASCII was
   * percent-encoded by the URL parsing on the way back and looked up in that
   * spelling, which the store does not hold. Either way `resources/list`
   * advertised notes `resources/read` could not fetch.
   */
  it.each([
    ["a slash", "notes/2016/runbook"],
    ["a space", "runbook 7"],
    ["a letter outside ASCII", "café"],
    ["a percent sign", "50%"],
    ["what looks like an escape already", "a%2Fb"],
    ["a question mark and a hash", "a?b#c"],
  ])("reads a note whose id carries %s", async (_what, id) => {
    const path = join(dir, "kb.json");
    await writeFile(
      path,
      JSON.stringify({
        notes: [
          { id, title: "Runbook", body: "Restart pod-foo", tags: [], createdAt: "2026-01-01" },
        ],
      }),
    );
    const client = await connect(createKbServer(await KnowledgeBase.open(path)));

    // The URI the listing advertises is the one a client sends back, so the
    // round trip is the whole of the contract.
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual([noteUri(id)]);

    const { contents } = await client.readResource({ uri: String(resources[0]?.uri) });

    expect(contents).toHaveLength(1);
    const content = contents[0];
    expect(content && "text" in content ? content.text : "").toContain("Restart pod-foo");
  });

  /**
   * A note the store accepts has to be reachable by the tools as well. The two
   * bounds were written apart - 200 in the file, 100 at the tools - so an
   * imported note between them was listed and readable as a resource and could
   * not be fetched, edited or deleted by the id that listing handed out.
   */
  it("takes an id as long as the store will hold at the tools too", async () => {
    const path = join(dir, "kb.json");
    const id = "n".repeat(MAX_NOTE_ID_CHARS);
    await writeFile(
      path,
      JSON.stringify({
        notes: [
          { id, title: "Runbook", body: "Restart pod-foo", tags: [], createdAt: "2024-01-01" },
        ],
      }),
    );
    const client = await connect(createKbServer(await KnowledgeBase.open(path)));

    const got = await callText(client, "kb_get", { id });

    expect(got.isError).toBe(false);
    expect(got.text).toContain("Restart pod-foo");
  });

  it("fails a URI that names no note", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));
    await expect(client.readResource({ uri: noteUri("nope") })).rejects.toThrow(/nope/);
  });

  it("advertises the template so a client can discover the shape", async () => {
    const client = await connect(createKbServer(await KnowledgeBase.open()));
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("kb://notes/{id}");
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
    expect((await client.listTools()).tools).toHaveLength(6);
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

describe("kbEnv", () => {
  it("takes only the server's own settings from .env, never the agent's credentials", () => {
    const env = kbEnv(
      { PATH: "/usr/bin" },
      {
        MCP_KB_PATH: "./data/kb.json",
        MCP_KB_MAX_NOTES: "50",
        MCP_KB_MAX_NOTE_CHARS: "1000",
        ANTHROPIC_API_KEY: "sk-ant-from-dotenv",
        A2A_AUTH_TOKEN: "token-from-dotenv",
      },
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      MCP_KB_PATH: "./data/kb.json",
      MCP_KB_MAX_NOTES: "50",
      MCP_KB_MAX_NOTE_CHARS: "1000",
    });
  });

  it("lets the environment the process was given win over .env", () => {
    const env = kbEnv({ MCP_KB_PATH: "/app/data/kb.json" }, { MCP_KB_PATH: "./elsewhere.json" });

    expect(env.MCP_KB_PATH).toBe("/app/data/kb.json");
  });
});

describe("readDotenvFile", () => {
  it("parses .env into an object of its own and leaves process.env alone", async () => {
    const secret = `KB_TEST_SECRET_${randomUUID().replaceAll("-", "")}`;
    await writeFile(join(dir, ".env"), `MCP_KB_PATH=./kb.json\n${secret}=sk-ant-test\n`, "utf8");

    expect(readDotenvFile(dir)).toEqual({ MCP_KB_PATH: "./kb.json", [secret]: "sk-ant-test" });
    expect(process.env[secret]).toBeUndefined();
  });

  it("treats a missing .env as no settings", () => {
    expect(readDotenvFile(dir)).toEqual({});
  });
});

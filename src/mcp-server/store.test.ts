import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnowledgeBase, NoteNotFound } from "./store.js";

// `rename` is the commit point of an atomic write; making it fail on demand is
// how the tests below simulate a crash between "bytes written" and "file
// replaced". Everything else in the module is the real implementation.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});
const renameMock = vi.mocked(rename);

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kb-test-"));
});
afterEach(async () => {
  renameMock.mockReset();
  renameMock.mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename,
  );
  await rm(dir, { recursive: true, force: true });
});

async function notesOnDisk(path: string): Promise<{ title: string }[]> {
  return (JSON.parse(await readFile(path, "utf8")) as { notes: { title: string }[] }).notes;
}

describe("KnowledgeBase.open", () => {
  it("seeds an in-memory store when no path is given", async () => {
    const kb = await KnowledgeBase.open();
    expect(kb.list()).toHaveLength(3);
  });

  it("creates the file with seed data on first boot (ENOENT)", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    expect(kb.list()).toHaveLength(3);
    expect(await notesOnDisk(path)).toHaveLength(3);
  });

  it("loads existing valid notes from disk", async () => {
    const path = join(dir, "kb.json");
    const note = {
      id: "n1",
      title: "Custom",
      body: "body",
      tags: ["t"],
      createdAt: "2024-01-01T00:00:00.000Z",
    };
    await writeFile(path, JSON.stringify({ notes: [note] }), "utf8");
    const kb = await KnowledgeBase.open(path);
    expect(kb.list()).toEqual([note]);
  });

  it("falls back to seed (and warns) on malformed JSON instead of crashing", async () => {
    const path = join(dir, "kb.json");
    await writeFile(path, "{ this is not json", "utf8");
    const onWarn = vi.fn();
    const kb = await KnowledgeBase.open(path, { onWarn });
    expect(kb.list()).toHaveLength(3);
    expect(onWarn).toHaveBeenCalledOnce();
  });

  it("falls back to seed (and warns) on schema mismatch", async () => {
    const path = join(dir, "kb.json");
    await writeFile(path, JSON.stringify({ notes: [{ title: 123 }] }), "utf8");
    const onWarn = vi.fn();
    const kb = await KnowledgeBase.open(path, { onWarn });
    expect(kb.list()).toHaveLength(3);
    expect(onWarn).toHaveBeenCalledOnce();
  });

  it("moves a corrupt file aside instead of overwriting it, and says where", async () => {
    // Reseeding used to leave the bad file in place until the next add, which
    // then overwrote it: whatever notes it still held were gone for good.
    const path = join(dir, "kb.json");
    const garbage = '{"notes": [ {"id": "n1", "title": "half a note';
    await writeFile(path, garbage, "utf8");
    const onWarn = vi.fn();

    const kb = await KnowledgeBase.open(path, { onWarn });

    const backups = (await readdir(dir)).filter((f) => f.startsWith("kb.json.corrupt-"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe(garbage);
    expect(await notesOnDisk(path)).toHaveLength(3);
    expect(kb.list()).toHaveLength(3);
    expect(onWarn.mock.calls[0]?.[0]).toContain(backups[0]);
  });

  /**
   * An id is an identity, and update() writes through it: it derives the new
   * note from the first match and then replaces every note carrying that id,
   * so editing one note's title in a merged or hand-edited file silently took
   * the bodies, tags and timestamps of the others with it - while in memory
   * only the first changed, so disk and process disagreed until the next
   * start. Refused on load, down the same path a malformed file takes: nothing
   * is lost, and the operator is told where it went.
   */
  it("refuses a file whose notes share an id, keeping it intact", async () => {
    const path = join(dir, "kb.json");
    const at = "2024-01-01T00:00:00.000Z";
    const clash = JSON.stringify({
      notes: [
        { id: "n1", title: "First", body: "one", tags: [], createdAt: at },
        { id: "n1", title: "Second", body: "two", tags: [], createdAt: at },
      ],
    });
    await writeFile(path, clash, "utf8");
    const onWarn = vi.fn();

    const kb = await KnowledgeBase.open(path, { onWarn });

    const backups = (await readdir(dir)).filter((f) => f.startsWith("kb.json.corrupt-"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe(clash);
    expect(kb.list()).toHaveLength(3);
    expect(onWarn.mock.calls[0]?.[0]).toContain(backups[0]);
  });

  /**
   * noteSize() weighs the title, the body and the text of the tags, because
   * those are what a note is. An id, a timestamp and the *number* of tags are
   * not: an id of a megabyte is inside any maxNoteChars by that measure and
   * rides into every resources/list entry, and a hundred thousand empty tags
   * join to nothing at all and still travel in every answer carrying the note.
   * Both are past what an MCP frame holds, so the file is refused on load - the
   * way a duplicate id is - rather than half-served.
   */
  it.each([
    ["an id longer than a URI should carry", { id: "x".repeat(201) }],
    ["an empty id, which no URI can name", { id: "" }],
    ["a timestamp that is not one", { createdAt: "2024".repeat(100) }],
    ["more tags than an answer should carry", { tags: Array.from({ length: 101 }, () => "") }],
  ])("refuses a file whose note carries %s", async (_what, overrides) => {
    const path = join(dir, "kb.json");
    const note = {
      id: "n1",
      title: "Runbook",
      body: "b",
      tags: [],
      createdAt: "2024-01-01T00:00:00.000Z",
      ...overrides,
    };
    await writeFile(path, JSON.stringify({ notes: [note] }), "utf8");
    const onWarn = vi.fn();

    const kb = await KnowledgeBase.open(path, { onWarn });

    expect((await readdir(dir)).filter((f) => f.startsWith("kb.json.corrupt-"))).toHaveLength(1);
    expect(kb.list()).toHaveLength(3);
    expect(onWarn).toHaveBeenCalledOnce();
  });

  /** And what a note legitimately holds still loads. */
  it("opens a file whose note sits inside those bounds", async () => {
    const path = join(dir, "kb.json");
    await writeFile(
      path,
      JSON.stringify({
        notes: [
          {
            id: "x".repeat(200),
            title: "Runbook",
            body: "b",
            tags: Array.from({ length: 100 }, (_, i) => `t${i}`),
            createdAt: "2024-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    expect((await KnowledgeBase.open(path)).list()).toHaveLength(1);
  });

  /** Distinct ids in the same file are not a clash, however alike the notes. */
  it("opens a file whose notes differ only by their ids", async () => {
    const path = join(dir, "kb.json");
    const at = "2024-01-01T00:00:00.000Z";
    await writeFile(
      path,
      JSON.stringify({
        notes: [
          { id: "n1", title: "Same", body: "same", tags: [], createdAt: at },
          { id: "n2", title: "Same", body: "same", tags: [], createdAt: at },
        ],
      }),
      "utf8",
    );
    const onWarn = vi.fn();

    const kb = await KnowledgeBase.open(path, { onWarn });

    expect(kb.list().map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(onWarn).not.toHaveBeenCalled();
  });
});

describe("KnowledgeBase.search", () => {
  const at = "2024-01-01T00:00:00.000Z";
  async function kbWith(
    notes: Array<{ id: string; title: string; body: string; tags?: string[] }>,
  ) {
    const path = join(dir, "kb.json");
    await writeFile(
      path,
      JSON.stringify({ notes: notes.map((n) => ({ tags: [], createdAt: at, ...n })) }),
      "utf8",
    );
    return KnowledgeBase.open(path);
  }

  it("matches nothing for a query without any word tokens", async () => {
    // An empty query used to return the first `limit` notes, which made the
    // model believe an unrelated note answered its question.
    const kb = await KnowledgeBase.open();
    expect(kb.search("")).toEqual([]);
    expect(kb.search("   ")).toEqual([]);
    expect(kb.search("?!, --")).toEqual([]);
  });

  it("returns nothing when no note matches", async () => {
    const kb = await KnowledgeBase.open();
    expect(kb.search("xylophone")).toEqual([]);
  });

  it("ranks title matches above body-only matches", async () => {
    const path = join(dir, "kb.json");
    await writeFile(
      path,
      JSON.stringify({
        notes: [
          {
            id: "body",
            title: "Unrelated",
            body: "this mentions widgets in the body",
            tags: [],
            createdAt: "2024-01-01T00:00:00.000Z",
          },
          {
            id: "title",
            title: "Widgets explained",
            body: "nothing relevant here",
            tags: [],
            createdAt: "2024-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );
    const kb = await KnowledgeBase.open(path);
    const hits = kb.search("widgets");
    expect(hits.map((n) => n.id)).toEqual(["title", "body"]);
  });

  it("respects the result limit", async () => {
    const kb = await KnowledgeBase.open();
    expect(kb.search("protocol", 1)).toHaveLength(1);
  });

  it("ignores case and punctuation in the query", async () => {
    const kb = await KnowledgeBase.open();
    const hits = kb.search("What is A2A?");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.title).toBe("A2A protocol");
  });

  it("scores each term once per field, so repetition in a body does not win", async () => {
    const kb = await kbWith([
      { id: "spam", title: "Unrelated", body: "widgets widgets widgets widgets widgets" },
      { id: "title", title: "Widgets", body: "one mention of widgets" },
    ]);
    expect(kb.search("widgets").map((n) => n.id)).toEqual(["title", "spam"]);
  });

  it("ranks a note matching more of the query terms higher", async () => {
    const kb = await kbWith([
      { id: "one", title: "Deploy guide", body: "how to deploy" },
      { id: "both", title: "Deploy runbook", body: "restart the service after deploy" },
    ]);
    expect(kb.search("deploy restart").map((n) => n.id)).toEqual(["both", "one"]);
  });

  it("weighs title above tags above body", async () => {
    const kb = await kbWith([
      { id: "body", title: "Alpha", body: "mentions kubernetes here" },
      { id: "tag", title: "Beta", body: "nothing", tags: ["kubernetes"] },
      { id: "title", title: "Kubernetes notes", body: "nothing" },
    ]);
    expect(kb.search("kubernetes").map((n) => n.id)).toEqual(["title", "tag", "body"]);
  });

  it("matches longer tokens by prefix, so a singular finds its plural", async () => {
    const kb = await KnowledgeBase.open();
    // "agent" is a prefix of the tag "agents" and of "agent-to-agent" in the body.
    expect(kb.search("agent").some((n) => n.title === "A2A protocol")).toBe(true);
    // Short terms only match whole tokens: "a2a" must not match "a2aX".
    const short = await kbWith([{ id: "x", title: "a2ax", body: "" }]);
    expect(short.search("a2a")).toEqual([]);
  });

  it("does not match across word boundaries the old substring search accepted", async () => {
    const kb = await kbWith([{ id: "x", title: "Interoperability", body: "" }]);
    // "era" is inside the title but is neither a token nor a prefix of one.
    expect(kb.search("era")).toEqual([]);
  });
});

describe("KnowledgeBase caps", () => {
  it("refuses to grow past maxNotes and leaves the list unchanged", async () => {
    const kb = await KnowledgeBase.open(undefined, { maxNotes: 3 });
    await expect(kb.add({ title: "fourth", body: "b" })).rejects.toThrow(/full \(3 notes\)/);
    expect(kb.list()).toHaveLength(3);
  });

  it("refuses a note over maxNoteChars, counting title, body and tags", async () => {
    const kb = await KnowledgeBase.open(undefined, { maxNoteChars: 10 });
    await expect(kb.add({ title: "12345", body: "12345", tags: ["x"] })).rejects.toThrow(
      /too large \(11 characters; the limit is 10\)/,
    );
    await expect(kb.add({ title: "12345", body: "12345" })).resolves.toMatchObject({
      title: "12345",
    });
  });

  /**
   * And the same caps over the seed, which a fresh boot serves.
   *
   * The seed is our own content, but the caps are the operator's: with
   * MCP_KB_MAX_NOTES at 1 all three seed notes were served anyway. A
   * file-backed store only began honouring the number at the next restart, an
   * in-memory one never did, and the two views disagreed inside one process -
   * remove() rebuilds the served list through the caps, so they appeared the
   * moment a note was deleted.
   */
  it("applies the caps to the seed notes as well", async () => {
    const uncapped = await KnowledgeBase.open(undefined);
    expect(uncapped.list().length).toBeGreaterThan(1);

    expect((await KnowledgeBase.open(undefined, { maxNotes: 1 })).list()).toHaveLength(1);
    expect((await KnowledgeBase.open(undefined, { maxNoteChars: 1 })).list()).toEqual([]);
  });

  /** The whole seed is still the write set, exactly as the whole file is. */
  it("writes every seed note to a new file whatever the caps serve", async () => {
    const path = join(dir, "kb.json");

    const kb = await KnowledgeBase.open(path, { maxNotes: 1 });

    expect(kb.list()).toHaveLength(1);
    expect(await notesOnDisk(path)).toHaveLength(3);

    // So raising the cap brings the rest back, as it does for any other file.
    expect((await KnowledgeBase.open(path, { maxNotes: 10 })).list()).toHaveLength(3);
  });

  /**
   * The caps were applied on the way in and not on the way out, so a file
   * written under a higher limit - or edited by hand - was loaded whole: every
   * note held in memory, rewritten on every add, and handed to the model by
   * kb_list. maxNotes only ever refused the *next* note.
   */
  it("serves only what the caps allow of a file that already exceeds them", async () => {
    const path = join(dir, "kb.json");
    const stored = (id: number, body: string) => ({
      id: `0000000${id}-0000-4000-8000-00000000000${id}`,
      title: `n${id}`,
      body,
      tags: [],
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    await writeFile(
      path,
      JSON.stringify({
        notes: [stored(1, "ok"), stored(2, "x".repeat(50)), stored(3, "ok"), stored(4, "ok")],
      }),
      "utf8",
    );
    const onWarn = vi.fn();

    const kb = await KnowledgeBase.open(path, { maxNotes: 2, maxNoteChars: 10, onWarn });

    // The oversized note is gone whatever its position, and of what is left
    // the first two survive - what the store would have accepted anyway.
    expect(kb.list().map((n) => n.title)).toEqual(["n1", "n3"]);
    expect(onWarn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining("longer than the 10-character limit"),
      expect.stringContaining("more than the limit of 2"),
    ]);

    // And the file is untouched: raising the caps brings everything back.
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { title: string }[] };
    expect(onDisk.notes.map((n) => n.title)).toEqual(["n1", "n2", "n3", "n4"]);
    const raised = await KnowledgeBase.open(path, { maxNotes: 10, maxNoteChars: 1000 });
    expect(raised.list()).toHaveLength(4);
  });

  /**
   * "The file is unchanged" has to survive the first write, or the caps are
   * not hiding notes but deleting them on a delay. Capping the reads and then
   * writing back the capped list did exactly that: one kb_update, kb_delete
   * or kb_add replaced the file with the served subset, and raising the limit
   * afterwards brought back nothing.
   */
  it("writes the held-back notes back to disk when a mutation rewrites the file", async () => {
    const path = join(dir, "kb.json");
    const stored = (id: number, body: string) => ({
      id: `0000000${id}-0000-4000-8000-00000000000${id}`,
      title: `n${id}`,
      body,
      tags: [],
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    await writeFile(
      path,
      JSON.stringify({
        notes: [stored(1, "ok"), stored(2, "x".repeat(50)), stored(3, "ok"), stored(4, "ok")],
      }),
      "utf8",
    );

    // n2 is over the size cap and n4 past the count cap: neither is served.
    const kb = await KnowledgeBase.open(path, { maxNotes: 2, maxNoteChars: 10, onWarn: vi.fn() });
    expect(kb.list().map((n) => n.title)).toEqual(["n1", "n3"]);

    await kb.update(kb.list()[0]!.id, { title: "n1x" });
    await kb.remove(kb.list()[1]!.id);

    expect((await notesOnDisk(path)).map((n) => n.title)).toEqual(["n1x", "n2", "n4"]);

    // Which is what the promise in the warning is worth: raise the caps and
    // everything that was only hidden is served again.
    const raised = await KnowledgeBase.open(path, { maxNotes: 10, maxNoteChars: 1000 });
    expect(raised.list().map((n) => n.title)).toEqual(["n1x", "n2", "n4"]);
  });

  /**
   * A removal frees a slot, and the note the count cap was holding back takes
   * it - which is what the next start would do with that slot anyway.
   *
   * Filtering the served list alone left the two views disagreeing: memory
   * showed one slot free, a note added into it was served from memory, and the
   * next start gave the slot to the older held-back note and hid the new one.
   */
  it("gives a freed slot to the note the caps were holding back", async () => {
    const path = join(dir, "kb.json");
    const stored = (id: number, body: string) => ({
      id: `0000000${id}-0000-4000-8000-00000000000${id}`,
      title: `n${id}`,
      body,
      tags: [],
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    await writeFile(
      path,
      JSON.stringify({ notes: [stored(1, "ok"), stored(3, "ok"), stored(4, "ok")] }),
      "utf8",
    );

    const caps = { maxNotes: 2, maxNoteChars: 10, onWarn: vi.fn() };
    const kb = await KnowledgeBase.open(path, caps);
    expect(kb.list().map((n) => n.title)).toEqual(["n1", "n3"]);

    await kb.remove(kb.list()[1]!.id);

    expect(kb.list().map((n) => n.title)).toEqual(["n1", "n4"]);

    const restarted = await KnowledgeBase.open(path, caps);
    expect(restarted.list().map((n) => n.title)).toEqual(kb.list().map((n) => n.title));

    // And the store is full again, which is the truth rather than a slot only
    // memory believes in: a note added into it was hidden by n4 on the next
    // start.
    await expect(kb.add({ title: "n5", body: "ok" })).rejects.toThrow(/full/);
  });
});

describe("KnowledgeBase.add", () => {
  it("appends a note and persists it across reopen", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    const note = await kb.add({ title: "New", body: "content", tags: ["x"] });
    expect(note.id).toBeTruthy();

    const reopened = await KnowledgeBase.open(path);
    expect(reopened.list().some((n) => n.id === note.id)).toBe(true);
  });

  it("does not lose writes under concurrent adds", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => kb.add({ title: `note-${i}`, body: "b" })),
    );
    const reopened = await KnowledgeBase.open(path);
    // 3 seed notes + 5 added.
    expect(reopened.list()).toHaveLength(8);
  });

  it("leaves the previous file intact when a write is interrupted before the rename", async () => {
    // A crash between writing and renaming used to mean a truncated kb.json,
    // which failed validation on the next boot and was then reseeded.
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    await kb.add({ title: "kept", body: "b" });

    renameMock.mockRejectedValueOnce(new Error("EIO: simulated crash mid-write"));
    await expect(kb.add({ title: "lost", body: "b" })).rejects.toThrow(/EIO/);

    const titles = (await notesOnDisk(path)).map((n) => n.title);
    expect(titles).toContain("kept");
    expect(titles).not.toContain("lost");
    // No temp file is left behind either.
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("does not expose a note in memory whose write failed", async () => {
    // The note used to be pushed before the flush, so `list()` and `search()`
    // served notes that were never on disk and vanished on restart.
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);

    renameMock.mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(kb.add({ title: "phantom", body: "b" })).rejects.toThrow(/ENOSPC/);

    expect(kb.list().map((n) => n.title)).not.toContain("phantom");
    expect(kb.search("phantom")).toEqual([]);

    // The failure does not wedge the writer: the next add goes through.
    await kb.add({ title: "after", body: "b" });
    expect((await notesOnDisk(path)).map((n) => n.title)).toContain("after");
  });

  it("commits a note to memory only once it is on disk", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    const pending = kb.add({ title: "slow", body: "b" });
    expect(kb.list().map((n) => n.title)).not.toContain("slow");
    await pending;
    expect(kb.list().map((n) => n.title)).toContain("slow");
  });
});

describe("KnowledgeBase.get, update and remove", () => {
  async function seeded(path?: string) {
    const kb = await KnowledgeBase.open(path, { maxNotes: 100 });
    const note = await kb.add({ title: "Runbook", body: "Restart pod-foo", tags: ["ops"] });
    return { kb, note };
  }

  it("hands back a copy, so the caller cannot edit the store behind its back", async () => {
    const { kb, note } = await seeded();
    const read = kb.get(note.id);
    expect(read).toEqual(note);
    read!.title = "tampered";
    expect(kb.get(note.id)?.title).toBe("Runbook");
    expect(kb.get("nope")).toBeUndefined();
  });

  it("updates only the fields given and keeps the note's identity", async () => {
    const { kb, note } = await seeded();
    const updated = await kb.update(note.id, { tags: ["ops", "urgent"] });
    expect(updated).toEqual({ ...note, tags: ["ops", "urgent"] });
  });

  it("persists an update and a deletion atomically", async () => {
    const path = join(dir, "kb.json");
    const { kb, note } = await seeded(path);

    await kb.update(note.id, { body: "Restart pod-bar" });
    let onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { body: string }[] };
    expect(onDisk.notes.map((n) => n.body)).toContain("Restart pod-bar");
    // No temp file left behind by either write.
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    await kb.remove(note.id);
    onDisk = JSON.parse(await readFile(path, "utf8")) as { notes: { body: string }[] };
    expect(onDisk.notes.map((n) => n.body)).not.toContain("Restart pod-bar");
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("names a missing note rather than failing silently", async () => {
    const { kb } = await seeded();
    await expect(kb.update("nope", { title: "x" })).rejects.toBeInstanceOf(NoteNotFound);
    await expect(kb.remove("nope")).rejects.toBeInstanceOf(NoteNotFound);
    await expect(kb.remove("nope")).rejects.toThrow(/no note with id nope/);
  });

  it("leaves memory and disk untouched when a write fails", async () => {
    const path = join(dir, "kb.json");
    const { kb, note } = await seeded(path);
    const before = await readFile(path, "utf8");

    vi.spyOn(
      kb as unknown as { writeAtomic: () => Promise<void> },
      "writeAtomic",
    ).mockRejectedValue(new Error("disk full"));

    await expect(kb.update(note.id, { body: "new" })).rejects.toThrow("disk full");
    await expect(kb.remove(note.id)).rejects.toThrow("disk full");
    expect(kb.get(note.id)?.body).toBe("Restart pod-foo");
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("keeps the size cap on an update", async () => {
    const kb = await KnowledgeBase.open(undefined, { maxNoteChars: 40 });
    const note = await kb.add({ title: "small", body: "body" });
    await expect(kb.update(note.id, { body: "x".repeat(100) })).rejects.toThrow(/too large/);
    expect(kb.get(note.id)?.body).toBe("body");
  });

  it("serializes concurrent edits so none is lost", async () => {
    // Every write rewrites the whole list, so two interleaved writers would
    // otherwise drop one of the two edits.
    const kb = await KnowledgeBase.open(join(dir, "kb.json"), { maxNotes: 100 });
    const [a, b] = await Promise.all([
      kb.add({ title: "a", body: "a" }),
      kb.add({ title: "b", body: "b" }),
    ]);
    await Promise.all([kb.update(a.id, { body: "a2" }), kb.update(b.id, { body: "b2" })]);

    expect(kb.get(a.id)?.body).toBe("a2");
    expect(kb.get(b.id)?.body).toBe("b2");

    await Promise.all([kb.remove(a.id), kb.update(b.id, { body: "b3" })]);
    // The seed notes are still there; only `a` went, and `b`'s edit survived.
    expect(kb.get(a.id)).toBeUndefined();
    expect(kb.get(b.id)?.body).toBe("b3");
  });
});

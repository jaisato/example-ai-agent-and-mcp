import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnowledgeBase } from "./store.js";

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
});

describe("KnowledgeBase.search", () => {
  it("returns the first notes (capped by limit) for an empty query", async () => {
    const kb = await KnowledgeBase.open();
    expect(kb.search("", 2)).toHaveLength(2);
    expect(kb.search("   ")).toHaveLength(3);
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

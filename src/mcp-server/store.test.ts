import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnowledgeBase } from "./store.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kb-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("KnowledgeBase.open", () => {
  it("seeds an in-memory store when no path is given", async () => {
    const kb = await KnowledgeBase.open();
    expect(kb.list()).toHaveLength(3);
  });

  it("creates the file with seed data on first boot (ENOENT)", async () => {
    const path = join(dir, "kb.json");
    const kb = await KnowledgeBase.open(path);
    expect(kb.list()).toHaveLength(3);
    const onDisk = JSON.parse(await readFile(path, "utf8"));
    expect(onDisk.notes).toHaveLength(3);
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
    const kb = await KnowledgeBase.open(path, onWarn);
    expect(kb.list()).toHaveLength(3);
    expect(onWarn).toHaveBeenCalledOnce();
  });

  it("falls back to seed (and warns) on schema mismatch", async () => {
    const path = join(dir, "kb.json");
    await writeFile(path, JSON.stringify({ notes: [{ title: 123 }] }), "utf8");
    const onWarn = vi.fn();
    const kb = await KnowledgeBase.open(path, onWarn);
    expect(kb.list()).toHaveLength(3);
    expect(onWarn).toHaveBeenCalledOnce();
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
      Array.from({ length: 5 }, (_, i) =>
        kb.add({ title: `note-${i}`, body: "b" }),
      ),
    );
    const reopened = await KnowledgeBase.open(path);
    // 3 seed notes + 5 added.
    expect(reopened.list()).toHaveLength(8);
  });
});

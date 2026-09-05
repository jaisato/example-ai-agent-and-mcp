import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
}

/** Shape persisted on disk. Validated on load so a corrupt file can't crash us. */
const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
});
const KbFileSchema = z.object({ notes: z.array(NoteSchema).default([]) });

/** Called when an existing knowledge-base file can't be parsed. */
export type WarnFn = (message: string, err: unknown) => void;

const defaultWarn: WarnFn = (message, err) => {
  // stdout is reserved for the MCP JSON-RPC stream, so diagnostics go to stderr.
  process.stderr.write(`[kb-store] ${message}: ${(err as Error)?.message ?? err}\n`);
};

export interface KnowledgeBaseOptions {
  onWarn?: WarnFn;
}

/**
 * Tiny JSON-on-disk knowledge base. Real deployments would use a vector store
 * or a database — this is intentionally simple so the example stays focused
 * on the A2A + MCP wiring.
 *
 * Durability rules, small as the store is:
 *   - a write goes to a temp file in the same directory and is renamed over
 *     the store, so a crash mid-write leaves the previous contents intact
 *     rather than a truncated file that fails validation on the next boot;
 *   - a note joins the in-memory list only after its write succeeded, so what
 *     `list()` and `search()` return is never more than what disk holds;
 *   - a file that fails validation is moved aside, never overwritten, and the
 *     warning names the backup so its notes can be recovered.
 */
export class KnowledgeBase {
  private notes: Note[] = [];
  private readonly path?: string;
  /** Serializes adds so concurrent writers see, and persist, each other's notes. */
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(path: string | undefined, notes: Note[]) {
    this.path = path;
    this.notes = notes;
  }

  static async open(path?: string, options: KnowledgeBaseOptions = {}): Promise<KnowledgeBase> {
    const onWarn = options.onWarn ?? defaultWarn;
    if (!path) return new KnowledgeBase(undefined, seedNotes());

    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // First boot: create the file with seed data.
        const kb = new KnowledgeBase(path, seedNotes());
        await kb.flush();
        return kb;
      }
      throw err;
    }

    try {
      const parsed = KbFileSchema.parse(JSON.parse(raw));
      return new KnowledgeBase(path, parsed.notes);
    } catch (err) {
      // Malformed JSON or schema mismatch: don't crash the server, but don't
      // write seed data over whatever the file still holds either. Move it
      // aside (rename fails loudly if that is impossible - better than
      // silently losing notes), start from seed, and say where the backup is.
      const backup = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await rename(path, backup);
      onWarn(
        `knowledge base at ${path} is invalid; moved it to ${backup} and starting from seed data`,
        err,
      );
      const kb = new KnowledgeBase(path, seedNotes());
      await kb.flush();
      return kb;
    }
  }

  list(): Note[] {
    return [...this.notes];
  }

  search(query: string, limit = 5): Note[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.notes.slice(0, limit);
    const scored = this.notes
      .map((n) => ({ note: n, score: score(n, q) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored.map((s) => s.note);
  }

  /**
   * Appends a note. Resolves once it is on disk; rejects - with the in-memory
   * list unchanged - if the write fails. Adds are serialized so each one is
   * validated against, and written on top of, the notes committed before it.
   */
  add(input: { title: string; body: string; tags?: string[] }): Promise<Note> {
    const run = this.writeChain.then(async () => {
      const note: Note = {
        id: randomUUID(),
        title: input.title,
        body: input.body,
        tags: input.tags ?? [],
        createdAt: new Date().toISOString(),
      };
      const next = [...this.notes, note];
      await this.writeAtomic(next);
      this.notes = next;
      return note;
    });
    // Keep the chain alive even if this particular write rejects.
    this.writeChain = run.then(noop, noop);
    return run;
  }

  private flush(): Promise<void> {
    return this.writeAtomic(this.notes);
  }

  /** Writes `notes` to a temp file beside the store and renames it into place. */
  private async writeAtomic(notes: readonly Note[]): Promise<void> {
    if (!this.path) return;
    const path = this.path;
    const payload = JSON.stringify({ notes }, null, 2);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(noop);
      throw err;
    }
  }
}

function noop(): void {}

function score(note: Note, q: string): number {
  const haystack = `${note.title}\n${note.body}\n${note.tags.join(" ")}`.toLowerCase();
  let s = 0;
  for (const term of q.split(/\s+/).filter(Boolean)) {
    if (haystack.includes(term)) s += 1;
    if (note.title.toLowerCase().includes(term)) s += 2;
    if (note.tags.some((t) => t.toLowerCase() === term)) s += 3;
  }
  return s;
}

function seedNotes(): Note[] {
  const now = new Date().toISOString();
  return [
    {
      id: randomUUID(),
      title: "A2A protocol",
      body: "Agent-to-Agent (A2A) is an open protocol from Google for letting agents discover each other via Agent Cards and exchange Messages and Tasks over JSON-RPC.",
      tags: ["a2a", "protocol", "agents"],
      createdAt: now,
    },
    {
      id: randomUUID(),
      title: "Model Context Protocol",
      body: "MCP is an open protocol that standardises how applications give context (tools, resources, prompts) to LLMs. Servers expose capabilities; clients (agents, IDEs) consume them.",
      tags: ["mcp", "protocol", "tools"],
      createdAt: now,
    },
    {
      id: randomUUID(),
      title: "Why combine A2A and MCP",
      body: "A2A is the outward-facing contract between agents; MCP is the inward-facing contract between an agent and its tools. Putting them together gives you composable, discoverable agents that share a tool ecosystem.",
      tags: ["architecture", "a2a", "mcp"],
      createdAt: now,
    },
  ];
}

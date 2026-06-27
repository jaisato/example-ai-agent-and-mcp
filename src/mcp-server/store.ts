import { mkdir, readFile, writeFile } from "node:fs/promises";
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

/**
 * Tiny JSON-on-disk knowledge base. Real deployments would use a vector store
 * or a database — this is intentionally simple so the example stays focused
 * on the A2A + MCP wiring.
 */
export class KnowledgeBase {
  private notes: Note[] = [];
  private readonly path?: string;
  /** Serializes disk writes so concurrent `add()` calls can't clobber each other. */
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(path: string | undefined, notes: Note[]) {
    this.path = path;
    this.notes = notes;
  }

  static async open(path?: string, onWarn: WarnFn = defaultWarn): Promise<KnowledgeBase> {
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
      // Malformed JSON or schema mismatch: don't crash the server. Fall back to
      // seed data and leave the bad file untouched until the next write.
      onWarn(`knowledge base at ${path} is invalid; starting from seed data`, err);
      return new KnowledgeBase(path, seedNotes());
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

  async add(input: { title: string; body: string; tags?: string[] }): Promise<Note> {
    const note: Note = {
      id: randomUUID(),
      title: input.title,
      body: input.body,
      tags: input.tags ?? [],
      createdAt: new Date().toISOString(),
    };
    this.notes.push(note);
    await this.flush();
    return note;
  }

  private flush(): Promise<void> {
    if (!this.path) return Promise.resolve();
    const path = this.path;
    // Snapshot synchronously so each queued write reflects the notes that
    // existed at call time (preserves ordering under concurrent adds).
    const payload = JSON.stringify({ notes: this.notes }, null, 2);
    const run = this.writeChain.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, payload, "utf8");
    });
    // Keep the chain alive even if this particular write rejects.
    this.writeChain = run.catch(() => {});
    return run;
  }
}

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

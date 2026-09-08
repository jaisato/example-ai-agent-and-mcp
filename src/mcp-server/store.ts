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
/**
 * Longest id a note may carry, in the file and at every tool that takes one.
 *
 * Shared so the two cannot drift: bounded here at 200 and accepted at 100 by
 * the tools, an imported note between the two was listed and readable as a
 * resource and could not be fetched, edited or deleted by the id that listing
 * gave - reachable and unmanageable at once.
 */
export const MAX_NOTE_ID_CHARS = 200;

/**
 * The fields the size cap does not measure are bounded here instead.
 *
 * noteSize() weighs the title, the body and the text of the tags, because
 * those are what a note is. An id, a timestamp and the number of tags are not
 * content, and a file this server did not write can put anything in them: an
 * id of a megabyte rides into every `resources/list` entry, and a hundred
 * thousand empty tags join to nothing at all and still travel in every answer
 * that carries the note. Both are inside `maxNoteChars` by that measure and
 * past what an MCP frame will hold. Bounded on the way in, like a duplicate
 * id, so the file is refused rather than half-served.
 */
const NoteSchema = z.object({
  id: z.string().min(1).max(MAX_NOTE_ID_CHARS),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()).max(100).default([]),
  createdAt: z.string().max(64),
});
/**
 * Ids are identities, so two notes may not share one.
 *
 * Nothing this server writes can produce a collision - every id is a
 * randomUUID - but the file is plain JSON and gets imported, merged and
 * hand-edited, and a duplicate id turns every write into a write on all of
 * them: update() derives the new note from the first match and then replaces
 * each note carrying that id, so editing one note's title silently takes the
 * bodies, tags and timestamps of the others with it, while in memory only the
 * first changes until the next start. Refused on load instead, which puts the
 * file through the path a malformed one already takes: moved aside intact,
 * with a line saying where it went.
 */
const KbFileSchema = z.object({
  notes: z
    .array(NoteSchema)
    .default([])
    .superRefine((notes, ctx) => {
      const seen = new Set<string>();

      for (const [index, note] of notes.entries()) {
        if (seen.has(note.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "id"],
            message: `two notes share the id ${note.id}`,
          });

          return;
        }

        seen.add(note.id);
      }
    }),
});

/** Called when an existing knowledge-base file can't be parsed. */
export type WarnFn = (message: string, err: unknown) => void;

/** No note has that id. Its own type so a tool can answer "not found" precisely. */
export class NoteNotFound extends Error {
  constructor(readonly id: string) {
    super(`no note with id ${id}`);
    this.name = "NoteNotFound";
  }
}

const defaultWarn: WarnFn = (message, err) => {
  // stdout is reserved for the MCP JSON-RPC stream, so diagnostics go to stderr.
  process.stderr.write(`[kb-store] ${message}: ${(err as Error)?.message ?? err}\n`);
};

/** Notes the store accepts before `add` starts refusing; env MCP_KB_MAX_NOTES. */
export const DEFAULT_MAX_NOTES = 10_000;
/** Characters (title + body + tags) one note may hold; env MCP_KB_MAX_NOTE_CHARS. */
export const DEFAULT_MAX_NOTE_CHARS = 20_000;

export interface KnowledgeBaseOptions {
  onWarn?: WarnFn;
  /** Default DEFAULT_MAX_NOTES. */
  maxNotes?: number;
  /** Default DEFAULT_MAX_NOTE_CHARS. */
  maxNoteChars?: number;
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
 *     warning names the backup so its notes can be recovered;
 *   - a note the caps hold back from this run is still written back out, so a
 *     setting never deletes what it only meant to hide.
 *
 * Every served note lives in memory and is rewritten on each add, so the store
 * is capped in count and note size; a model that keeps calling kb_add cannot
 * grow the process or the file without bound.
 */
export class KnowledgeBase {
  /**
   * Every note the backing file holds, in file order - what a write persists.
   *
   * Identical to `notes` unless the file outgrew the caps, in which case it
   * also carries the notes held back from this run. Keeping only the served
   * subset here made the caps destructive: the first kb_add/kb_update/kb_delete
   * rewrote the file from it and the held-back notes were gone for good, so
   * raising the limit could not bring them back the way the warning promises.
   */
  private stored: Note[] = [];
  /** The subset of `stored` the caps allow this run: what every read serves. */
  private notes: Note[] = [];
  private readonly path?: string;
  private readonly maxNotes: number;
  /**
   * Characters one note may hold, as this instance was configured. Public so
   * the tool schemas can be built from the same number the store enforces:
   * with the compile-time default baked into them, raising the limit did
   * nothing (the schema refused first) and lowering it turned a clean
   * validation error into a store failure.
   */
  readonly maxNoteChars: number;
  /** Serializes adds so concurrent writers see, and persist, each other's notes. */
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(
    path: string | undefined,
    stored: Note[],
    served: Note[],
    caps: { maxNotes: number; maxNoteChars: number },
  ) {
    this.path = path;
    this.stored = stored;
    this.notes = served;
    this.maxNotes = caps.maxNotes;
    this.maxNoteChars = caps.maxNoteChars;
  }

  static async open(path?: string, options: KnowledgeBaseOptions = {}): Promise<KnowledgeBase> {
    const onWarn = options.onWarn ?? defaultWarn;
    const caps = {
      maxNotes: options.maxNotes ?? DEFAULT_MAX_NOTES,
      maxNoteChars: options.maxNoteChars ?? DEFAULT_MAX_NOTE_CHARS,
    };
    if (!path) return KnowledgeBase.ofSeed(undefined, caps);

    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // First boot: create the file with seed data.
        const kb = KnowledgeBase.ofSeed(path, caps);
        await kb.flush();
        return kb;
      }
      throw err;
    }

    try {
      const parsed = KbFileSchema.parse(JSON.parse(raw));

      // The whole file stays the write set; only the reads are capped.
      return new KnowledgeBase(
        path,
        parsed.notes,
        withinCaps(parsed.notes, caps, onWarn, path),
        caps,
      );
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
      const kb = KnowledgeBase.ofSeed(path, caps);
      await kb.flush();
      return kb;
    }
  }

  /**
   * A store over the built-in notes.
   *
   * Capped like any other served view. The seed is our own content, but the
   * caps are the operator's: with MCP_KB_MAX_NOTES at 1 this served all three
   * seed notes anyway, and a file-backed store only began honouring the number
   * at the next restart - while an in-memory one never did. Worse, the two
   * views disagreed inside one process, since remove() rebuilds the served
   * list through servedBy() and the caps appeared the moment a note was
   * deleted. The whole seed stays the write set, as the whole file does.
   */
  private static ofSeed(
    path: string | undefined,
    caps: { maxNotes: number; maxNoteChars: number },
  ): KnowledgeBase {
    const seed = seedNotes();
    return new KnowledgeBase(path, seed, servedBy(seed, caps), caps);
  }

  list(): Note[] {
    return [...this.notes];
  }

  /** How many notes the store holds. */
  count(): number {
    return this.notes.length;
  }

  /**
   * One window of the notes, in insertion order. Copies only what it returns:
   * a caller that wants a page must not pay for, or be handed, the whole store.
   */
  page(offset: number, limit: number): Note[] {
    return this.notes.slice(offset, offset + limit).map((note) => ({ ...note }));
  }

  /** One note by id, or undefined. A copy: the caller must not edit the store. */
  get(id: string): Note | undefined {
    const note = this.notes.find((n) => n.id === id);
    return note ? { ...note } : undefined;
  }

  /**
   * Ranked full-text search. The query is split into word tokens; a note
   * scores once per distinct term and field it matches (title 3, tags 2,
   * body 1), so a word repeated throughout a body cannot outrank a note that
   * carries it in the title, and a title hit is not counted again through
   * the body. Terms of four or more characters also match by prefix, so
   * "agent" finds "agents". A query with no tokens matches nothing.
   */
  search(query: string, limit = 5): Note[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    return this.notes
      .map((note) => ({ note, score: score(note, terms) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, limit))
      .map((x) => x.note);
  }

  /**
   * Appends a note. Resolves once it is on disk; rejects - with the in-memory
   * list unchanged - if the write fails or a cap is hit. Adds are serialized
   * so each one is validated against, and written on top of, the notes
   * committed before it.
   *
   * The count cap is on the served notes: a file that already holds more than
   * the caps allow is full by definition, and one holding notes only the size
   * cap held back has room the store may use. Either way the held-back notes
   * go back to disk untouched.
   */
  add(input: { title: string; body: string; tags?: string[] }): Promise<Note> {
    return this.serialize(async () => {
      if (this.notes.length >= this.maxNotes) {
        throw new Error(`knowledge base is full (${this.maxNotes} notes)`);
      }
      const note: Note = {
        id: randomUUID(),
        title: input.title,
        body: input.body,
        tags: input.tags ?? [],
        createdAt: new Date().toISOString(),
      };
      this.checkSize(note);
      const notes = [...this.notes, note];
      const stored = [...this.stored, note];
      await this.writeAtomic(stored);
      this.notes = notes;
      this.stored = stored;
      return note;
    });
  }

  /**
   * Edits a note in place: any of title, body and tags, leaving the rest.
   * Rejects - with nothing changed on disk or in memory - if the note is gone
   * or the result would exceed the size cap. `createdAt` and `id` are the
   * note's identity and never move.
   */
  update(id: string, patch: { title?: string; body?: string; tags?: string[] }): Promise<Note> {
    return this.serialize(async () => {
      const index = this.notes.findIndex((n) => n.id === id);
      const current = this.notes[index];
      if (index === -1 || !current) throw new NoteNotFound(id);

      const next: Note = {
        ...current,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      };
      this.checkSize(next);

      const notes = [...this.notes];
      notes[index] = next;
      const stored = this.stored.map((n) => (n.id === id ? next : n));
      await this.writeAtomic(stored);
      this.notes = notes;
      this.stored = stored;
      return next;
    });
  }

  /** Removes a note. Rejects if it is not there, so a caller learns of a typo. */
  remove(id: string): Promise<Note> {
    return this.serialize(async () => {
      const note = this.notes.find((n) => n.id === id);
      if (!note) throw new NoteNotFound(id);
      const stored = this.stored.filter((n) => n.id !== id);
      await this.writeAtomic(stored);
      this.stored = stored;
      // Rebuilt rather than filtered, because the removal freed a slot and a
      // note the count cap was holding back takes it - by the same rule a
      // restart applies. Filtering the served list alone left the two views
      // disagreeing: a note added afterwards was served from memory, and the
      // next start gave the slot to the older held-back note and hid it.
      this.notes = servedBy(stored, { maxNotes: this.maxNotes, maxNoteChars: this.maxNoteChars });
      return note;
    });
  }

  /**
   * Runs a write after the ones before it, and keeps the chain alive when one
   * rejects. Every mutation goes through here so concurrent writers each see,
   * and persist on top of, what the previous one committed - the list is
   * rewritten whole on each change, so two interleaved writers would otherwise
   * lose one of the two edits.
   */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(work);
    this.writeChain = run.then(noop, noop);
    return run;
  }

  private checkSize(note: { title: string; body: string; tags: string[] }): void {
    const size = noteSize(note);
    if (size > this.maxNoteChars) {
      throw new Error(`note is too large (${size} characters; the limit is ${this.maxNoteChars})`);
    }
  }

  private flush(): Promise<void> {
    return this.writeAtomic(this.stored);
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

const TITLE_WEIGHT = 3;
const TAG_WEIGHT = 2;
const BODY_WEIGHT = 1;
/** Shortest term that is also matched as a prefix of a longer token. */
const PREFIX_MIN_LENGTH = 4;

/** Lower-cased word tokens: runs of letters and digits, in any script. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function matches(tokens: readonly string[], term: string): boolean {
  return tokens.some(
    (token) => token === term || (term.length >= PREFIX_MIN_LENGTH && token.startsWith(term)),
  );
}

function score(note: Note, terms: readonly string[]): number {
  const title = tokenize(note.title);
  const tags = note.tags.flatMap(tokenize);
  const body = tokenize(note.body);
  let total = 0;
  for (const term of terms) {
    if (matches(title, term)) total += TITLE_WEIGHT;
    if (matches(tags, term)) total += TAG_WEIGHT;
    if (matches(body, term)) total += BODY_WEIGHT;
  }
  return total;
}

/** Title, body and tags together - the size the cap is expressed in. */
function noteSize(note: { title: string; body: string; tags: string[] }): number {
  return note.title.length + note.body.length + note.tags.join("").length;
}

/**
 * The stored notes, cut down to what the configured caps allow.
 *
 * The caps were applied on the way in and not on the way out, so a file
 * written under a higher limit - or edited by hand - was loaded whole: every
 * note of it held in memory, rewritten on every add, and handed to the model
 * by kb_list. `maxNotes` only ever refused the *next* note, which is the one
 * case that was already bounded.
 *
 * Notes past the count cap are the newest ones, so what survives is what the
 * store would have accepted in the first place, and an oversized note goes
 * whatever its position. What is dropped here is dropped from the *reads*: the
 * store keeps the whole file as its write set and puts the held-back notes back
 * on disk with every mutation, so raising the cap again brings everything back
 * and nothing is lost to a setting.
 */
/**
 * Which of a file's notes the caps let this run serve.
 *
 * One rule, in one place: it decides the served view at start-up and again
 * whenever a mutation changes how many notes there is room for, so what is in
 * memory and what the next start would load cannot disagree.
 */
function servedBy(notes: Note[], caps: { maxNotes: number; maxNoteChars: number }): Note[] {
  return notes.filter((note) => noteSize(note) <= caps.maxNoteChars).slice(0, caps.maxNotes);
}

function withinCaps(
  notes: Note[],
  caps: { maxNotes: number; maxNoteChars: number },
  onWarn: (message: string, err?: unknown) => void,
  path: string,
): Note[] {
  const sized = notes.filter((note) => noteSize(note) <= caps.maxNoteChars);
  const kept = servedBy(notes, caps);

  const oversized = notes.length - sized.length;
  const surplus = sized.length - kept.length;

  if (oversized > 0) {
    onWarn(
      `knowledge base at ${path} holds ${oversized} note(s) longer than the ${caps.maxNoteChars}-character limit; ` +
        `they are not served this run. The file is unchanged - raise MCP_KB_MAX_NOTE_CHARS to load them.`,
    );
  }
  if (surplus > 0) {
    onWarn(
      `knowledge base at ${path} holds ${sized.length} notes, more than the limit of ${caps.maxNotes}; ` +
        `serving the first ${caps.maxNotes}. The file is unchanged - raise MCP_KB_MAX_NOTES to load them all.`,
    );
  }

  return kept;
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

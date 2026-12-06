/**
 * Example MCP server.
 *
 * Speaks MCP over stdio (the simplest transport — the parent process spawns
 * this script and pipes JSON-RPC frames through stdin/stdout). The agent in
 * `src/agent` boots this server as a child process and consumes its tools.
 *
 * Tools exposed:
 *   - kb_search  : full-text search over the knowledge base
 *   - kb_add     : append a new note
 *   - kb_list    : enumerate every stored note
 *   - kb_get     : read one note by id
 *   - kb_update  : edit a note's title, body or tags
 *   - kb_delete  : remove a note
 *
 * Resources exposed:
 *   - kb://notes/{id} : one note, listable and readable, so an answer can cite
 *     the note it came from by URI instead of pasting its text
 */
import { join } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { numberEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import {
  DEFAULT_MAX_NOTE_CHARS,
  DEFAULT_MAX_NOTES,
  KnowledgeBase,
  MAX_NOTE_ID_CHARS,
  NoteNotFound,
  type Note,
} from "./store.js";

/** Notes one kb_list call returns when the caller does not say. */
export const DEFAULT_LIST_PAGE = 20;

/** The most it will return however large a limit is asked for. */
export const MAX_LIST_PAGE = 50;

/**
 * Notes `resources/list` will name in one answer.
 *
 * That request has no page in it - the MCP SDK's template listing takes no
 * cursor and drops a `nextCursor` if one is returned - so the only bound
 * available is this one, and without it the answer was every note the store
 * serves. With the shipped caps that is MCP_KB_MAX_NOTES of them, each holding
 * up to MCP_KB_MAX_NOTE_CHARS of title and tags: 10,000 x 20,000 characters, a
 * frame two orders of magnitude past the 10 MiB a stdio transport will carry,
 * for a request a client makes on connect without being asked. Nothing is
 * unreachable behind it: kb_search finds any note, kb_list pages through all of
 * them, and every one is readable at kb://notes/<id> whether it was named here
 * or not.
 */
export const MAX_LISTED_RESOURCES = 500;

/**
 * Longest name or description one listing entry carries. A title alone can be
 * the whole of a note's character budget, and a listing is a menu: 500 of these
 * is a few hundred kilobytes, which is the point.
 */
export const MAX_LISTED_TEXT = 200;

/**
 * The URI a note is addressable at, and cited by.
 *
 * The id goes in encoded, which is what `kb://notes/{id}` expands to and the
 * only spelling a read can find its way back from. Ids this server mints are
 * UUIDs and survive either way, but the store persists whatever string a file
 * holds - hand-edited, imported, written by something else - and an id is not
 * a URI. A slash split the path and the template stopped matching the URI at
 * all; a space or a letter outside ASCII was left as it was here and
 * percent-encoded by the URL parsing on the way back, so the read looked the
 * encoded spelling up in a store that has the plain one. Either way
 * `resources/list` advertised notes `resources/read` could not fetch.
 */
export function noteUri(id: string): string {
  return `kb://notes/${encodeURIComponent(id)}`;
}

/**
 * The note a matched `{id}` names, or undefined.
 *
 * The variable arrives as it sits in the URI - the template matches text and
 * decodes nothing - so the encoding noteUri() applied is undone here. The
 * spelling as it arrived is tried as well, and only after: a client may cite a
 * note by its plain id, and an id that needs no encoding is the same string
 * both ways, so the fallback costs a lookup and answers a request that would
 * otherwise be a 404 for a note the store holds.
 */
function noteFor(kb: KnowledgeBase, matched: string): Note | undefined {
  let decoded: string | undefined;

  try {
    decoded = decodeURIComponent(matched);
  } catch {
    // Not a valid escape sequence - `kb://notes/50%` - so nothing to undo.
    decoded = undefined;
  }

  return (decoded === undefined ? undefined : kb.get(decoded)) ?? kb.get(matched);
}

const noteId = z
  .string()
  .min(1)
  .max(MAX_NOTE_ID_CHARS)
  .describe("The note's id, as returned by kb_add or kb_list.");

/**
 * Registers the knowledge-base tools on a fresh McpServer bound to `kb`.
 *
 * `warn` is where the server says something an operator should know but a
 * client cannot be told through the protocol - a listing that had to be cut
 * short, so far. It defaults to doing nothing so a caller that has no sink
 * (every test here) is not made to invent one; main() passes its stderr one.
 */
export function createKbServer(
  kb: KnowledgeBase,
  warn: (line: string) => void = () => {},
): McpServer {
  const server = new McpServer(
    { name: "kb-mcp-server", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.registerTool(
    "kb_search",
    {
      title: "Search notes",
      description: "Search the knowledge base for notes matching a free-text query.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(500)
          .describe("Free-text query, e.g. 'how does A2A discover agents'."),
        limit: z.number().int().min(1).max(20).optional().describe("Max results (default 5)."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ query, limit }) => {
      const hits = kb.search(query, limit);
      return {
        content: [{ type: "text", text: hits.length ? formatNotes(hits) : "No matching notes." }],
      };
    },
  );

  server.registerTool(
    "kb_add",
    {
      title: "Add a note",
      description: "Add a new note to the knowledge base.",
      // The schema is the first line of defence for size, and it is built
      // from the cap the store was configured with, not from the default:
      // otherwise MCP_KB_MAX_NOTE_CHARS only ever moved the second line.
      inputSchema: {
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(kb.maxNoteChars),
        tags: z.array(z.string().min(1).max(50)).max(20).optional(),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ title, body, tags }) => {
      // Through failure(), like the other two writes. Left to throw, whatever
      // the store raised became the tool's error text: an ENOENT or EACCES
      // from the write carries the knowledge base's path, and the model reads
      // tool errors and repeats them, so the agent's own filesystem layout
      // reached the caller over a note it could not save. failure() answers
      // with the store's own message for the two cases the caller can act on
      // - too large, full - and one sentence for everything else.
      try {
        const note = await kb.add({ title, body, tags });

        return {
          content: [{ type: "text", text: `Stored note ${note.id} ("${note.title}").` }],
        };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "kb_list",
    {
      title: "List notes",
      description:
        "List the notes in the knowledge base, newest last. One page at a time: " +
        "the reply says how many there are in total and where the next page starts.",
      // Unpaged, this returned every note in full - up to MCP_KB_MAX_NOTES of
      // them, each up to MCP_KB_MAX_NOTE_CHARS long. One call could bury the
      // model's context, and the caller paid for all of it, to answer a
      // question about one note.
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIST_PAGE)
          .optional()
          .describe(`Notes to return (default ${DEFAULT_LIST_PAGE}, max ${MAX_LIST_PAGE}).`),
        offset: z.number().int().min(0).optional().describe("Notes to skip (default 0)."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ limit, offset }) => {
      const total = kb.count();
      const from = offset ?? 0;
      const page = kb.page(from, limit ?? DEFAULT_LIST_PAGE);

      if (!page.length) {
        return {
          content: [
            {
              type: "text",
              text: total
                ? `No notes at offset ${from}; the knowledge base holds ${total}.`
                : "Knowledge base is empty.",
            },
          ],
        };
      }

      const next = from + page.length;
      const more =
        next < total ? `\n\nMore: ${total - next} left, call again with offset ${next}.` : "";

      return {
        content: [
          {
            type: "text",
            text: `Notes ${from + 1}-${next} of ${total}.\n\n${formatNotes(page, from)}${more}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "kb_get",
    {
      title: "Read a note",
      description: "Read one note by id, including its resource URI.",
      inputSchema: { id: noteId },
      annotations: { readOnlyHint: true },
    },
    ({ id }) => {
      const note = kb.get(id);
      if (!note) return toolError(`No note with id ${id}.`);
      return { content: [{ type: "text", text: formatNote(note) }] };
    },
  );

  server.registerTool(
    "kb_update",
    {
      title: "Update a note",
      description: "Change a note's title, body or tags. Fields left out keep their current value.",
      inputSchema: {
        id: noteId,
        title: z.string().min(1).max(200).optional(),
        body: z.string().min(1).max(kb.maxNoteChars).optional(),
        tags: z.array(z.string().min(1).max(50)).max(20).optional(),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ id, title, body, tags }) => {
      if (title === undefined && body === undefined && tags === undefined) {
        return toolError("Nothing to update: give a title, a body or tags.");
      }
      try {
        const note = await kb.update(id, { title, body, tags });
        return { content: [{ type: "text", text: `Updated note ${note.id} ("${note.title}").` }] };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "kb_delete",
    {
      title: "Delete a note",
      description: "Remove a note from the knowledge base. This cannot be undone.",
      inputSchema: { id: noteId },
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    },
    async ({ id }) => {
      try {
        const note = await kb.remove(id);
        return { content: [{ type: "text", text: `Deleted note ${note.id} ("${note.title}").` }] };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // Resources, not just tools: a note has a stable URI, so an answer can cite
  // `kb://notes/<id>` and the client can fetch exactly that text instead of
  // trusting a paraphrase - and a client that supports resources can offer the
  // notes for selection without the model spending a tool call to list them.
  server.registerResource(
    "note",
    new ResourceTemplate("kb://notes/{id}", {
      // Bounded in both directions: how many notes are named, and how much of
      // each. See MAX_LISTED_RESOURCES - this answer has no page to ask for, so
      // the cap is the only thing between a large knowledge base and a frame no
      // stdio transport will carry.
      list: () => {
        const listed = kb.page(0, MAX_LISTED_RESOURCES);
        const total = kb.count();

        if (total > listed.length) {
          warn(
            `[kb-mcp-server] resources/list names ${listed.length} of ${total} notes; ` +
              "the rest are reachable through kb_search, kb_list and kb://notes/<id>.",
          );
        }

        return {
          resources: listed.map((note) => ({
            uri: noteUri(note.id),
            name: clip(note.title),
            description: note.tags.length ? clip(`Tags: ${note.tags.join(", ")}`) : undefined,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Knowledge base note",
      description: "One stored note, addressable by its id.",
      mimeType: "text/plain",
    },
    (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const note = id ? noteFor(kb, id) : undefined;
      if (!note) throw new NoteNotFound(String(id ?? ""));
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: formatNote(note) }],
      };
    },
  );

  return server;
}

/**
 * `text`, shortened to what a listing entry may carry, with an ellipsis where
 * it was cut. Sliced by code point rather than by UTF-16 unit, so the cut never
 * lands inside a surrogate pair and leaves half a character behind.
 */
function clip(text: string): string {
  const points = Array.from(text);

  return points.length <= MAX_LISTED_TEXT
    ? text
    : `${points.slice(0, MAX_LISTED_TEXT - 1).join("")}…`;
}

/** A tool result that reports a failure the model can read and act on. */
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Turns a store rejection into a tool error. A missing note and a cap are both
 * the caller's problem and safe to name; anything else stays generic, since a
 * filesystem error's message carries a path.
 */
function failure(err: unknown) {
  if (err instanceof NoteNotFound) return toolError(`No note with id ${err.id}.`);
  if (err instanceof Error && /too large|is full/.test(err.message)) return toolError(err.message);
  return toolError("The knowledge base could not be written.");
}

/** The variables this server reads, and the only ones it takes from a `.env` file. */
export const KB_ENV_VARIABLES = [
  "MCP_KB_PATH",
  "MCP_KB_MAX_NOTES",
  "MCP_KB_MAX_NOTE_CHARS",
] as const;

/**
 * The environment main() runs on by default: the process's own, plus - for
 * each of KB_ENV_VARIABLES it does not set - the value `.env` gives. Nothing
 * else from the file.
 *
 * This was `import "dotenv/config"`, which copies the whole file into
 * process.env. The agent spawns this server with an environment cut down to an
 * allowlist (childEnv() in agent/mcp-client.ts) so the child never holds the
 * agent's credentials, but the child inherits the agent's working directory -
 * the project root, where the quick start puts `.env` - and the import read
 * ANTHROPIC_API_KEY and A2A_AUTH_TOKEN straight back into it. Run on its own
 * (`npm run mcp`), the server still finds its MCP_KB_* settings there.
 */
export function kbEnv(
  env: NodeJS.ProcessEnv,
  dotenvFile: Record<string, string> = readDotenvFile(),
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of KB_ENV_VARIABLES) {
    const value = dotenvFile[key];
    if (out[key] === undefined && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * `<dir>/.env`, parsed into an object of its own and never into process.env.
 * No file is no settings.
 */
export function readDotenvFile(dir: string = process.cwd()): Record<string, string> {
  const parsed: Record<string, string> = {};
  loadDotenv({ path: join(dir, ".env"), processEnv: parsed, quiet: true });
  return parsed;
}

export interface McpServerDeps {
  /** Defaults to kbEnv(process.env). */
  env?: NodeJS.ProcessEnv;
  /** Defaults to stdio; tests connect an in-memory transport instead. */
  createTransport?: () => Transport;
  /** Diagnostics sink; defaults to stderr, since stdout carries the protocol. */
  diagnostic?: (line: string) => void;
}

/** Opens the knowledge base named by the environment and serves it over MCP. */
export async function main(deps: McpServerDeps = {}): Promise<McpServer> {
  const env = deps.env ?? kbEnv(process.env);
  const diagnostic =
    deps.diagnostic ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  const kb = await KnowledgeBase.open(env.MCP_KB_PATH, {
    onWarn: (message, err) => diagnostic(`[kb-store] ${message}: ${describe(err)}`),
    maxNotes: numberEnv(env.MCP_KB_MAX_NOTES, DEFAULT_MAX_NOTES),
    maxNoteChars: numberEnv(env.MCP_KB_MAX_NOTE_CHARS, DEFAULT_MAX_NOTE_CHARS),
  });
  const server = createKbServer(kb, diagnostic);
  const transport = deps.createTransport ? deps.createTransport() : new StdioServerTransport();
  await server.connect(transport);
  // Stay alive; the transport drives the event loop. Logging to stdout here
  // would corrupt the JSON-RPC stream — anything diagnostic goes to stderr.
  diagnostic("[kb-mcp-server] ready on stdio");
  return server;
}

function formatNotes(notes: Note[], startAt = 0): string {
  return notes
    .map(
      (n, i) =>
        `${startAt + i + 1}. ${n.title}  [${n.tags.join(", ") || "no tags"}]\n   ${noteUri(n.id)}\n   ${n.body}`,
    )
    .join("\n\n");
}

/** One note in full, URI first so an answer can cite it. */
function formatNote(note: Note): string {
  return [
    `${note.title}  [${note.tags.join(", ") || "no tags"}]`,
    noteUri(note.id),
    `created ${note.createdAt}`,
    "",
    note.body,
  ].join("\n");
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return typeof err === "string" ? err : JSON.stringify(err);
}

if (isDirectRun(import.meta.url)) {
  // stdout is reserved for the JSON-RPC stream, so all diagnostics go to stderr.
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`[kb-mcp-server] unhandledRejection: ${describe(reason)}\n`);
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[kb-mcp-server] uncaughtException: ${describe(err)}\n`);
    process.exit(1);
  });
  main().catch((err: unknown) => {
    process.stderr.write(`[kb-mcp-server] fatal: ${describe(err)}\n`);
    process.exit(1);
  });
}

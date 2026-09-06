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
import "dotenv/config";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { numberEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import {
  DEFAULT_MAX_NOTE_CHARS,
  DEFAULT_MAX_NOTES,
  KnowledgeBase,
  NoteNotFound,
  type Note,
} from "./store.js";

/** Notes one kb_list call returns when the caller does not say. */
export const DEFAULT_LIST_PAGE = 20;

/** The most it will return however large a limit is asked for. */
export const MAX_LIST_PAGE = 50;

/** The URI a note is addressable at, and cited by. */
export function noteUri(id: string): string {
  return `kb://notes/${id}`;
}

const noteId = z
  .string()
  .min(1)
  .max(100)
  .describe("The note's id, as returned by kb_add or kb_list.");

/** Registers the knowledge-base tools on a fresh McpServer bound to `kb`. */
export function createKbServer(kb: KnowledgeBase): McpServer {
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
      const note = await kb.add({ title, body, tags });
      return {
        content: [{ type: "text", text: `Stored note ${note.id} ("${note.title}").` }],
      };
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
      list: () => ({
        resources: kb.list().map((note) => ({
          uri: noteUri(note.id),
          name: note.title,
          description: note.tags.length ? `Tags: ${note.tags.join(", ")}` : undefined,
          mimeType: "text/plain",
        })),
      }),
    }),
    {
      title: "Knowledge base note",
      description: "One stored note, addressable by its id.",
      mimeType: "text/plain",
    },
    (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const note = id ? kb.get(id) : undefined;
      if (!note) throw new NoteNotFound(String(id ?? ""));
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: formatNote(note) }],
      };
    },
  );

  return server;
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

export interface McpServerDeps {
  env?: NodeJS.ProcessEnv;
  /** Defaults to stdio; tests connect an in-memory transport instead. */
  createTransport?: () => Transport;
  /** Diagnostics sink; defaults to stderr, since stdout carries the protocol. */
  diagnostic?: (line: string) => void;
}

/** Opens the knowledge base named by the environment and serves it over MCP. */
export async function main(deps: McpServerDeps = {}): Promise<McpServer> {
  const env = deps.env ?? process.env;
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
  const server = createKbServer(kb);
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

/**
 * Example MCP server.
 *
 * Speaks MCP over stdio (the simplest transport — the parent process spawns
 * this script and pipes JSON-RPC frames through stdin/stdout). The agent in
 * `src/agent` boots this server as a child process and consumes its tools.
 *
 * Tools exposed:
 *   - kb_search  : full-text search over the in-memory knowledge base
 *   - kb_add     : append a new note
 *   - kb_list    : enumerate every stored note
 */
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { numberEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import { DEFAULT_MAX_NOTE_CHARS, DEFAULT_MAX_NOTES, KnowledgeBase, type Note } from "./store.js";

/** Registers the knowledge-base tools on a fresh McpServer bound to `kb`. */
export function createKbServer(kb: KnowledgeBase): McpServer {
  const server = new McpServer(
    { name: "kb-mcp-server", version: "0.1.0" },
    { capabilities: { tools: {} } },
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
      // The schema is the first line of defence for size; the store enforces
      // its own configurable caps behind it.
      inputSchema: {
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(DEFAULT_MAX_NOTE_CHARS),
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
      description: "List every note currently in the knowledge base.",
      annotations: { readOnlyHint: true },
    },
    () => {
      const all = kb.list();
      return {
        content: [
          { type: "text", text: all.length ? formatNotes(all) : "Knowledge base is empty." },
        ],
      };
    },
  );

  return server;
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

function formatNotes(notes: Note[]): string {
  return notes
    .map((n, i) => `${i + 1}. ${n.title}  [${n.tags.join(", ") || "no tags"}]\n   ${n.body}`)
    .join("\n\n");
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

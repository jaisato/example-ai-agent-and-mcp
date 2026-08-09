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
import { z } from "zod";
import { KnowledgeBase, type Note } from "./store.js";

async function main() {
  const kb = await KnowledgeBase.open(process.env.MCP_KB_PATH);

  const server = new McpServer(
    { name: "kb-mcp-server", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.tool(
    "kb_search",
    "Search the knowledge base for notes matching a free-text query.",
    {
      query: z.string().min(1).describe("Free-text query, e.g. 'how does A2A discover agents'."),
      limit: z.number().int().min(1).max(20).optional().describe("Max results (default 5)."),
    },
    async ({ query, limit }) => {
      const hits = kb.search(query, limit);
      return {
        content: [
          { type: "text", text: hits.length ? formatNotes(hits) : "No matching notes." },
        ],
      };
    },
  );

  server.tool(
    "kb_add",
    "Add a new note to the knowledge base.",
    {
      title: z.string().min(1),
      body: z.string().min(1),
      tags: z.array(z.string()).optional(),
    },
    async ({ title, body, tags }) => {
      const note = await kb.add({ title, body, tags });
      return {
        content: [{ type: "text", text: `Stored note ${note.id} ("${note.title}").` }],
      };
    },
  );

  server.tool(
    "kb_list",
    "List every note currently in the knowledge base.",
    {},
    async () => {
      const all = kb.list();
      return {
        content: [
          { type: "text", text: all.length ? formatNotes(all) : "Knowledge base is empty." },
        ],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Stay alive; transport drives the event loop. Logging here would corrupt
  // the stdout JSON-RPC stream — anything diagnostic must go to stderr.
  process.stderr.write("[kb-mcp-server] ready on stdio\n");
}

function formatNotes(notes: Note[]): string {
  return notes
    .map(
      (n, i) =>
        `${i + 1}. ${n.title}  [${n.tags.join(", ") || "no tags"}]\n   ${n.body}`,
    )
    .join("\n\n");
}

// stdout is reserved for the JSON-RPC stream, so all diagnostics go to stderr.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[kb-mcp-server] unhandledRejection: ${String(reason)}\n`);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`[kb-mcp-server] uncaughtException: ${(err as Error).stack ?? err}\n`);
  process.exit(1);
});

main().catch((err) => {
  process.stderr.write(`[kb-mcp-server] fatal: ${(err as Error).stack ?? err}\n`);
  process.exit(1);
});

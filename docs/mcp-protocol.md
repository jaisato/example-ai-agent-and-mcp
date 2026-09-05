# MCP in this example

MCP (Model Context Protocol) standardises how applications expose **context**
— tools, resources, prompts — to LLMs. Spec: <https://modelcontextprotocol.io/>.

In this repo:

- The **server** lives in `src/mcp-server/` and exposes three tools backed by
  a small JSON knowledge base: `kb_search`, `kb_add`, `kb_list`.
- The **client** lives in `src/agent/mcp-client.ts` and is consumed by the
  agent's tool-use loop.

## Transport

We use **stdio**: the agent spawns the server as a child process and the SDK
frames JSON-RPC over stdin/stdout. The relevant code:

```ts
// agent side
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "src/mcp-server/index.ts"],
});
await client.connect(transport);
```

```ts
// server side
const transport = new StdioServerTransport();
await server.connect(transport);
```

For a remote MCP server you would swap the transport for
`StreamableHTTPClientTransport` or `SSEClientTransport`. The rest of the
agent code (tool listing, tool calls) stays the same.

## Tool definitions

`McpServer.registerTool` registers a tool with a zod schema; the SDK validates
inputs and exposes the JSON schema (plus title and annotations) through
`tools/list`:

```ts
server.registerTool(
  "kb_search",
  {
    title: "Search notes",
    description: "Search the knowledge base for notes matching a free-text query.",
    inputSchema: {
      query: z.string().min(1).max(500).describe("Free-text query."),
      limit: z.number().int().min(1).max(20).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  ({ query, limit }) => ({
    content: [{ type: "text", text: formatNotes(kb.search(query, limit)) }],
  }),
);
```

A tool that throws — a store cap, an unwritable file — comes back to the caller
as a result with `isError: true`, which the agent hands to the model as a
`tool_result` error rather than failing the task.

The agent fetches the descriptors, maps them onto Anthropic's `Tool` shape,
and passes them on every `messages.create` call.

## Why MCP rather than ad-hoc tools?

- **Reuse.** Any MCP-aware host (Claude Desktop, Cursor, this agent, …) can
  consume the same server.
- **Decoupling.** The agent doesn't need to know how the knowledge base is
  implemented. Replace the JSON store with Postgres, a vector DB, or an HTTP
  call to a SaaS — the agent only sees `kb_search`.
- **Schema-first.** zod descriptions become tool documentation that the LLM
  reads. Better descriptions → better tool selection.

## Capabilities not used here

The server only declares `tools`. MCP also defines:

- **Resources** — read-only blobs (files, DB rows) with URIs the LLM can
  reference. Useful when the model should _cite_ a source rather than rely on
  a tool round-trip.
- **Prompts** — reusable prompt templates the host can invoke (e.g.
  "summarise this PR"). Handy for IDE integrations.
- **Sampling** — lets the server ask the host LLM to generate text. Powerful
  but rarely needed for tool servers.

Adding any of these is a matter of registering them on the `McpServer`
instance — no transport changes required.

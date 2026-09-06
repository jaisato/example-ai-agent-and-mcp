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

## Tool errors, as the model sees them

A failed call never hands the model a raw error message. `tool-error.ts`
classifies the failure and the `tool_result` carries this object instead:

```json
{ "code": "unavailable", "message": "the tool server is not connected", "retryable": false }
```

| `code`              | Comes from                                           | The model should                 |
| ------------------- | ---------------------------------------------------- | -------------------------------- |
| `invalid_arguments` | MCP `-32602` / `-32600` / `-32601`                   | fix the arguments and call again |
| `unavailable`       | `McpUnavailableError`, MCP `ConnectionClosed`        | stop calling tools this turn     |
| `timeout`           | an `AbortError`/`TimeoutError`, MCP `RequestTimeout` | retry at most once               |
| `internal`          | a tool that ran and failed, or anything unrecognised | not repeat the identical call    |

The system prompt spells out the same table, so the model acts on the code
rather than guessing from prose. Two rules about `message`:

- it is **sanitised** — absolute paths become `<path>`, newlines collapse, and
  it is capped at 300 characters;
- for a failure this agent does not recognise there is **no message at all**,
  only the generic one. An arbitrary upstream error is exactly the one most
  likely to carry a path, a stack frame or a third-party server's internals,
  and anything in a `tool_result` reaches the model's context and can reach its
  answer. The original is logged in full.

The same object is kept in the task artifact's `toolCalls` record, so a caller
reading a finished task later sees why a call failed, not just that it did.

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

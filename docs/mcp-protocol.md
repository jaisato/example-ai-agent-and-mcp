# MCP in this example

MCP (Model Context Protocol) standardises how applications expose **context**
— tools, resources, prompts — to LLMs. Spec: <https://modelcontextprotocol.io/>.

In this repo:

- The **server** lives in `src/mcp-server/` and exposes six tools and one
  resource template backed by a small JSON knowledge base: `kb_search`,
  `kb_add`, `kb_list`, `kb_get`, `kb_update`, `kb_delete`, and `kb://notes/{id}`.
- The **client** lives in `src/agent/mcp-client.ts`, and `src/agent/mcp-pool.ts`
  runs one per configured server behind a single `ToolProvider` that the
  agent's tool-use loop consumes.

## One agent, several servers

`McpToolPool` (`src/agent/mcp-pool.ts`) is what the executor actually talks to;
`McpToolClient` is one server behind it. `MCP_SERVERS` is a JSON array of
`{name, command, args?, env?}` and defaults to the bundled knowledge server
alone, named `kb`:

```jsonc
MCP_SERVERS=[
  { "name": "kb", "command": "node", "args": ["dist/mcp-server/index.js"] },
  { "name": "tickets", "command": "./tickets-mcp", "env": { "TICKETS_URL": "..." } }
]
```

- **Tools are namespaced.** Every tool is advertised as `<server>__<tool>` -
  `kb__kb_search`, `tickets__search` - and `callTool` routes on that prefix.
  The prefix is unconditional, including with a single server: a name that
  changes shape when a second server appears is a name nobody can reason about.
  A prefix that names no server is answered with MCP `MethodNotFound`, which
  the agent turns into `invalid_arguments` so the model corrects the name
  rather than retrying it.
- **Servers fail independently.** Each has its own connection, tool cache,
  health flag and reconnect backoff. One child crashing removes only its own
  tools from the next `listTools`; the rest keep working, and it reconnects.
- **Except at boot.** `start()` rejects if any configured server fails to
  connect, after stopping the ones that did: an agent that comes up green while
  silently missing half its tools is worse than one that refuses to come up.
- **`/readyz` names names.** It reports `details.servers` as
  `{"kb": "ok", "tickets": "unavailable"}` and 503s while any server is down.
- **`env` is per server**, merged on top of the allowlist the agent forwards to
  a child. The allowlist stops the parent's secrets leaking by default; a
  variable named in the config is an operator saying this child needs it.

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

## Reading the server's answers

Two things the client does with what a server sends back, both of which bit:

- **`tools/list` is paginated.** A server with more tools than its page size
  answers with a `nextCursor`; taking the first page as the whole set left the
  tools after it unadvertised, and therefore uncallable, for the life of the
  connection. Every cursor is followed (up to 50 pages, so a cursor that does
  not advance cannot spin) before the list is cached.
- **A tool result is not only text.** `structuredContent` may arrive with an
  empty `content` array, and a result may carry an embedded resource or an
  image with no text block at all. Reading text blocks alone turned each of
  those into `"(empty tool response)"`, so the model lost the answer and either
  invented one or called the tool again — the worse half of the two when the
  tool has side effects. Structured output is serialised (only when the blocks
  said nothing, so a server that mirrors it into text is not read out twice), a
  resource carries its text, and anything else is named — `[image (image/png)]`
  — rather than inlined as base64.

When several servers are pooled, a tool is advertised as `server__tool`, and a
qualified name that is not `^[a-zA-Z0-9_-]{1,128}$` — Claude's tool-name rule,
which MCP does not impose on a server's own names — is dropped with a warning
instead of advertised. The API rejects the whole `messages.create` over one bad
name, so advertising it would cost every answer rather than that one tool.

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

## The knowledge-base surface

| Tool        | Does                           | Annotations                         |
| ----------- | ------------------------------ | ----------------------------------- |
| `kb_search` | ranked full-text search        | `readOnlyHint`                      |
| `kb_list`   | one page of notes              | `readOnlyHint`                      |
| `kb_get`    | one note by id                 | `readOnlyHint`                      |
| `kb_add`    | append a note                  | —                                   |
| `kb_update` | change title, body and/or tags | `idempotentHint`                    |
| `kb_delete` | remove a note                  | `idempotentHint`, `destructiveHint` |

All six are registered with `registerTool` and zod schemas, so the SDK
validates arguments and publishes the JSON schema. `kb_update` leaves out what
you leave out, keeps `id` and `createdAt`, and re-checks the size cap — a note
cannot grow past `MCP_KB_MAX_NOTE_CHARS` by being edited into it. Every write
goes through the same serialised, temp-file-plus-rename path as `kb_add`, so a
failed update or delete leaves both memory and the file exactly as they were.

`kb_list` takes `limit` (20 by default, 50 at most) and `offset`, and says how
many notes there are and where the next page starts. Unpaged it returned every
note in full — up to `MCP_KB_MAX_NOTES` of them, each up to
`MCP_KB_MAX_NOTE_CHARS` long — so one call could bury the model's context, and
the caller paid for all of it to answer a question about one note.

The caps also apply when the store is opened: a file written under a higher
limit is served up to them, with a warning naming how much is held back and
which limit to raise. A held-back note is hidden from the reads, never dropped
from the write set: the next `kb_add`, `kb_update` or `kb_delete` writes it back
out with the rest, so raising the limit brings it back and nothing is lost to a
setting.

A missing id is a tool error naming the id (`No note with id …`), not a crash
and not a silent no-op. A write that fails for any other reason answers "The
knowledge base could not be written." — a filesystem error's message carries a
path, and the model does not need it.

## Resources: `kb://notes/{id}`

Notes are also exposed as MCP **resources**, listable and readable:

```jsonc
// resources/list
{ "uri": "kb://notes/9c8f…", "name": "A2A protocol", "description": "Tags: a2a, protocol", "mimeType": "text/plain" }

// resources/read { "uri": "kb://notes/9c8f…" }
{ "contents": [{ "uri": "kb://notes/9c8f…", "mimeType": "text/plain", "text": "A2A protocol  [a2a, …]\nkb://notes/9c8f…\ncreated …\n\nAgent-to-Agent…" }] }
```

The URI is included in what `kb_search`, `kb_list` and `kb_get` return, so an
answer can **cite** the note it used and the reader can fetch that exact text
rather than trusting a paraphrase. A host that supports resources can also
offer the notes for selection without the model spending a tool call to list
them — which is the difference between a resource and a tool: a resource is
application-driven context, a tool is a model-driven action.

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

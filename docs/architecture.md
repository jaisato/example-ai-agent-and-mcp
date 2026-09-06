# Architecture

## Component diagram

```
                          ┌──────────────────────────────────────┐
                          │         Knowledge Agent              │
                          │   (Node + Express, src/agent/*)      │
                          │                                      │
   A2A / JSON-RPC         │  ┌──────────────┐   ┌─────────────┐  │
 ──────────────────────► │  │ A2A server   │──►│ AgentExecutor│  │
   /.well-known/agent.   │  │ (server.ts)  │   │ (Claude loop)│  │
   json + POST /         │  └─────┬────────┘   └──────┬──────┘  │
                          │        │                   │          │
                          │        ▼                   ▼          │
                          │  ┌───────────┐      ┌────────────┐   │
                          │  │ TaskStore │      │ MCPClient  │   │
                          │  └───────────┘      │  (stdio)   │   │
                          │                     └─────┬──────┘   │
                          └───────────────────────────┼──────────┘
                                                      │ stdio
                                                      ▼
                                           ┌──────────────────────┐
                                           │  KB MCP Server       │
                                           │  (src/mcp-server/*)  │
                                           │  tools: kb_search,   │
                                           │         kb_add,      │
                                           │         kb_list      │
                                           └──────────────────────┘
```

## Request lifecycle (`message/send`)

1. **Client** GETs `/.well-known/agent.json`, picks the URL, then POSTs:
   ```json
   {
     "jsonrpc": "2.0",
     "id": "abc",
     "method": "message/send",
     "params": {
       "message": {
         "role": "user",
         "messageId": "m-1",
         "parts": [{ "kind": "text", "text": "..." }]
       }
     }
   }
   ```
2. **`server.ts`** validates the envelope, extracts the user text, asks
   `TaskStore` to create a new task (`state: submitted`), and immediately
   transitions it to `working`.
3. **`executor.ts`** calls `messages.create` on Anthropic with:
   - `system`: agent instructions,
   - `tools`: the MCP tool descriptors fetched from the child process,
   - `messages`: the conversation so far.
4. If Claude responds with `stop_reason: "tool_use"`, the executor:
   - finds each `tool_use` content block,
   - calls `mcp.callTool(name, input)`,
   - appends a `tool_result` message,
   - re-invokes Claude with the updated history.
5. When Claude finishes (`stop_reason: "end_turn"`), the executor returns the
   text + a record of every tool call.
6. **`server.ts`** packages the result into a `Task`:
   - appends an `agent` message to `history`,
   - attaches an artifact with the final answer and the tool call trace,
   - transitions to `completed`.
7. The Task is returned as the JSON-RPC `result`.

## Why two boundaries (A2A and MCP)?

- **A2A** is the _outward_ contract: how this agent talks to other systems
  (other agents, UIs, CLIs). It says nothing about how the agent thinks.
- **MCP** is the _inward_ contract: how this agent talks to its tools and
  knowledge sources. It says nothing about who the caller is.

Keeping them separate means:

- Tools written for one MCP server are usable by every MCP-aware agent.
- Agents that speak A2A are interchangeable from the caller's point of view.
- The LLM choice (Claude here) is an implementation detail of the executor.

## State and persistence

- `TaskStore` is an in-memory `Map<string, Task>` with bounded retention
  (`A2A_MAX_TASKS`, `A2A_TASK_TTL_MS`) and an explicit state machine:
  `submitted → working → completed | failed | canceled`, with
  `input-required` resumable and no exit from a terminal state. Tasks are not
  durable across restarts. Replace with a database (e.g. Postgres/JSONB) for
  production.
- The MCP server's knowledge base writes JSON to `MCP_KB_PATH` if set,
  otherwise it lives in process memory. Writes are atomic (temp file + rename),
  a note is committed to memory only once it is on disk, and a file that fails
  validation is moved aside rather than overwritten. For real usage, back it
  with a vector store (e.g. pgvector, Qdrant) and turn `kb_search` into a
  hybrid retrieval call.

## Prompt caching

Every model call sends the same two things in front of the conversation: the
tool definitions and the system prompt. The API renders `tools` -> `system` ->
`messages`, so `executor.ts` puts a `cache_control: {type: "ephemeral"}`
breakpoint on the **last tool** and one on the **system prompt** - two of the
four the API allows - which marks the entire static prefix as cacheable. The
tool-use loop makes one call per round trip, so the saving is per turn as well
as per run.

Caching is a prefix match, so a breakpoint only pays off if what precedes it is
byte-identical every time. It is here: the system prompt is a constant, and the
tool list comes from the MCP servers in a stable order. What follows the
breakpoints - the conversation, the replayed history - is exactly the part that
differs, and stays outside the cached prefix.

Nothing guarantees a hit. The API only caches a prefix once it exceeds a
model-dependent minimum (roughly 1-4k tokens), which the bundled knowledge
server's three tools may not reach. That is why the run's usage is logged and
kept: `cache_read_input_tokens` staying at zero across repeated runs is the
signal that the prefix is too small, or that something upstream is invalidating
it. The totals - input, output, cache reads, cache writes and the number of
calls - are summed over the whole run, logged as `model usage`, and stored on
the answer artifact's `metadata.usage`, so the cost of an answer is readable
from the task rather than only from the logs.

## Observability

`request-id.ts` gives each request an id (the caller's `x-request-id` when it
is a safe token, a UUID otherwise), echoes it, and puts a `logger.child({
requestId })` on the request. The JSON-RPC handler passes that logger to
`executor.run()`, which uses it for the model turns and the MCP calls, so every
line of one request's work shares a correlation id. The id is stored on the
task as `metadata.requestId` too - logs roll, tasks persist.

The MCP client's own background lines - a reconnect, the child's stderr - carry
no request id on purpose: they do not belong to any one request.

## Transport choices

| Boundary             | Transport implemented                   | Other options                                                        |
| -------------------- | --------------------------------------- | -------------------------------------------------------------------- |
| Client ↔ Agent (A2A) | HTTP/JSON-RPC; SSE for `message/stream` | Websockets, push notifications (`tasks/resubscribe` not implemented) |
| Agent ↔ MCP server   | stdio (child process)                   | SSE, Streamable HTTP — required for remote MCP servers               |

stdio was chosen for simplicity: the MCP server runs in the same repo and is
spawned with `node --import tsx src/mcp-server/index.ts`, avoiding the need
for a second deployment.

## Failure modes

- **Tool error.** The MCP `callTool` rejects → the executor classifies the
  failure (`tool-error.ts`) and returns a `tool_result` with `is_error: true`
  carrying `{code, message, retryable}` — never the raw message, which could be
  a path or a stack frame. Claude acts on the code: fix the arguments, retry
  once, or stop calling tools. The task still completes successfully (the
  _agent_ didn't fail, only one tool call did), and the artifact keeps the
  structured error.
- **Tool-use loop runaway.** Capped at `A2A_MAX_TOOL_TURNS` (default 6). When
  the cap is reached the executor makes one more call with
  `tool_choice: "none"`, so Claude must answer with what it has; the task
  completes rather than failing.
- **Model stop reasons.** `max_tokens` (or a context-window overflow) returns
  the partial text with `truncated: true` in the answer artifact, or a
  placeholder when nothing was produced; `refusal` is reported as such;
  `pause_turn` is resumed by re-sending the history; a `tool_use` stop with no
  tool blocks is treated as the answer instead of sending an empty user turn.
- **Hung upstream.** Every model call carries a per-attempt timeout and retry
  count (`ANTHROPIC_TIMEOUT_MS`, `ANTHROPIC_MAX_RETRIES`), and the whole run —
  model turns and tool calls — shares one deadline (`A2A_EXECUTOR_TIMEOUT_MS`).
  Past it the task ends `failed` with a message that says it timed out.
- **MCP child crash.** The client notices the connection closing: it marks
  itself unhealthy (`/readyz` → 503, naming that server), drops the cached tool
  list, fails tool calls fast with `McpUnavailableError`, and reconnects with
  exponential backoff. The child's stderr is logged line by line at `warn`.
  With several servers configured, only the crashed one's tools disappear from
  the next `listTools`; the others keep working.
- **LLM error.** Bubbles up; `server.ts` transitions the task to `failed`
  with a generic status message; the real error is logged, never echoed.
- **Caller cancels.** `tasks/cancel` records `canceled` in the store and then
  aborts the run through the `RunRegistry`. The in-flight request observes the
  abort and returns the task as stored - the two writers converge on the
  terminal state rather than racing to overwrite each other.
- **Client hangs up mid-stream.** The response's `close` event aborts that
  task's run through the `RunRegistry`, which propagates to the model and MCP
  calls; the executor raises `ExecutorAbortedError("canceled")` and the task
  ends `canceled` rather than finishing an answer with no reader.
- **Task evicted mid-flight.** Retention never evicts an unfinished task while
  its grace period lasts (and never at all with `A2A_ACTIVE_TASK_GRACE_MS=0`).
  Should it happen, the caller still receives the outcome; only `tasks/get` no
  longer finds the task.

## Task storage

`TaskStore` is an interface, and the request handlers only ever see that:

| Implementation      | Selected by             | Survives a restart | Shared between replicas |
| ------------------- | ----------------------- | ------------------ | ----------------------- |
| `InMemoryTaskStore` | default (`memory`)      | no                 | no                      |
| `SqliteTaskStore`   | `A2A_TASK_STORE=sqlite` | yes                | no (one file, one host) |

The SQLite backend keeps the whole `Task` as JSON in one column and normalises
only what it queries or orders by - id, `context_id`, `state`, an autoincrement
`seq`. `seq`, not the millisecond `created_at`, is what "oldest first" means:
two tasks created in the same tick would otherwise be ordered by a random UUID
and the two backends would disagree. The file opens in WAL mode with
`synchronous = NORMAL`, and migrates itself on open against `PRAGMA
user_version`, so there is no separate migration step to forget.

Retention - TTL, size cap, and the exemption for tasks still being worked on -
is expressed once, as pure predicates both stores call, and the whole store
suite runs against both backends through a shared factory.

## Scaling

- Stateless HTTP layer → put it behind a load balancer; the only state is
  `TaskStore`. A Redis or Postgres implementation of that interface is what
  allows multiple agent replicas; SQLite is per host.
- The MCP server can be deployed remotely (Streamable HTTP transport) and
  shared across replicas. The current stdio model assumes one MCP child per
  agent process — fine for self-contained skills, less so for shared tools.
- Long-running tasks should use `message/stream`: the caller sees progress
  instead of waiting on a silent socket, and hanging up cancels the run instead
  of leaving it billing tokens for an answer nobody will read. The Task object
  is the same; only the delivery channel changes. Rejoining a stream after a
  dropped connection (`tasks/resubscribe`) still needs the task store to be
  shared across replicas.

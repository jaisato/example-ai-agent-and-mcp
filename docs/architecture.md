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

- `TaskStore` is an in-memory `Map<string, Task>`. Tasks are not durable across
  restarts. Replace with a database (e.g. Postgres/JSONB) and add a TTL job
  for production.
- The MCP server's knowledge base writes JSON to `MCP_KB_PATH` if set,
  otherwise it lives in process memory. For real usage, back it with a vector
  store (e.g. pgvector, Qdrant) and turn `kb_search` into a hybrid retrieval
  call.

## Transport choices

| Boundary             | Transport implemented   | Other options                                            |
| -------------------- | ----------------------- | -------------------------------------------------------- |
| Client ↔ Agent (A2A) | HTTP/JSON-RPC, blocking | SSE for `message/stream`, websockets, push notifications |
| Agent ↔ MCP server   | stdio (child process)   | SSE, Streamable HTTP — required for remote MCP servers   |

stdio was chosen for simplicity: the MCP server runs in the same repo and is
spawned with `node --import tsx src/mcp-server/index.ts`, avoiding the need
for a second deployment.

## Failure modes

- **Tool error.** The MCP `callTool` rejects → the executor returns a
  `tool_result` with `is_error: true`. Claude sees the error and can retry or
  apologise. The task still completes successfully (the _agent_ didn't fail,
  only one tool call did).
- **Tool-use loop runaway.** Capped at `MAX_TOOL_TURNS = 6` in
  `executor.ts`. Exceeding the cap fails the task with a clear error.
- **MCP child crash.** The agent surfaces stderr from the child via the logger.
  In production you'd add a supervisor (auto-restart, health checks) around
  `McpToolClient`.
- **LLM error.** Bubbles up; `server.ts` transitions the task to `failed`
  with the error message attached.

## Scaling

- Stateless HTTP layer → put it behind a load balancer; the only state is
  `TaskStore`. Move that to Redis to allow multiple agent replicas.
- The MCP server can be deployed remotely (Streamable HTTP transport) and
  shared across replicas. The current stdio model assumes one MCP child per
  agent process — fine for self-contained skills, less so for shared tools.
- Long-running tasks should use `message/stream` so callers don't have to
  hold an HTTP connection open. The Task object is the same; only the
  delivery channel changes.

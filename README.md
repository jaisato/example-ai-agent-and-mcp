# example-ai-agent-a2a-mcp

A minimal, production-shaped reference for building a **custom AI agent in
Node.js** that:

- exposes itself over the **A2A protocol** (Agent-to-Agent, JSON-RPC 2.0 +
  Agent Card discovery), and
- consumes tools from an **MCP server** (Model Context Protocol) over stdio.

It is intentionally small — a handful of files per role and no framework — so
the protocol wiring is visible end-to-end without anything hiding the moving
parts.

```
┌────────────┐  A2A / JSON-RPC   ┌──────────────────┐  MCP / stdio   ┌──────────────┐
│ A2A client │ ────────────────► │  Knowledge Agent │ ─────────────► │  MCP server  │
│  (CLI)     │ ◄──────────────── │  (Claude + loop) │ ◄───────────── │  (KB tools)  │
└────────────┘    Task / reply   └──────────────────┘   tool results └──────────────┘
```

The agent is "Knowledge Agent": it answers questions and saves notes against a
small in-memory knowledge base hosted by the MCP server.

---

## Quick start

```bash
# 1. install
npm install

# 2. configure (copy and edit)
cp .env.example .env
# put your ANTHROPIC_API_KEY in .env

# 3. boot the agent (it spawns the MCP server as a child)
npm run agent

# 4. talk to it from another shell
npm run client -- "What is the A2A protocol?"
npm run client -- 'Save a note titled "Runbook" with body "Restart pod-foo".'
npm run client -- "List the notes you have."

# ...or watch the answer being written, token by token
npm run client -- --stream "Summarise every note you have."

# stop a task that is still running (from a third shell)
npm run client -- --cancel <taskId>
```

End-to-end demo (boots, queries, tears down):

```bash
npm run demo
```

### Docker

```bash
docker build -t knowledge-agent .
docker run --init --rm -p 4000:4000 \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -v knowledge-agent-data:/app/data \
  knowledge-agent
```

The image runs as the unprivileged `node` user, keeps the knowledge base under
`/app/data` (mount a volume to keep notes across runs) and declares a
`HEALTHCHECK` against `/readyz`. Pass `--init`: the agent spawns the MCP server
as a child process, and PID 1 has to reap it and forward signals for a clean
shutdown.

---

## Testing & quality

```bash
npm run typecheck      # tsc --noEmit (source, tests and the tool configs)
npm run lint           # eslint, type-aware rules (flat config)
npm run format:check   # prettier (npm run format to fix)
npm test               # vitest unit suite
npm run test:coverage  # vitest with a V8 coverage report; fails under the thresholds
npm run build          # emit dist/ (production code only, no tests)
```

The suite (`vitest`) covers the knowledge-base store (ranking, atomic
persistence, corrupt-file backup, caps), the task lifecycle and its state
machine, the Claude tool-use loop and every `stop_reason` (via injected test
doubles), the MCP client's reconnect and shutdown paths, the MCP server's tools
end to end over an in-memory transport, the A2A JSON-RPC surface (via
`supertest`: envelope rules, batches, auth, rate limiting, CORS, readiness), the
CLI client, graceful shutdown against a live HTTP server, and both bootstraps.
Coverage floors are enforced (`vitest.config.ts`: 85% lines/statements/functions,
75% branches).

CI (`.github/workflows/ci.yml`) runs typecheck → lint → format check → tests
with coverage → build on Node 22 and 24, and builds the Docker image and
smoke-tests that it boots (`/readyz`). A second workflow
(`.github/workflows/audit.yml`) runs `npm audit --audit-level=high` against the
lockfile on every push and pull request and once a month on a schedule: an
advisory published against a version the lockfile already pins arrives without
a commit, and only a scheduled run turns red for it. GitHub switches scheduled
workflows off after 60 days without a commit and emails the owner; the Actions
tab turns it back on.

---

## Repository layout

```
src/
├── shared/             # protocol types + helpers shared by all entrypoints
│   ├── env.ts          # numberEnv / trustProxyEnv: safe env parsing
│   ├── logger.ts
│   ├── main.ts         # isDirectRun: run a bootstrap only when executed directly
│   └── types.ts        # A2A: Message, Task, AgentCard, JSON-RPC envelopes
├── mcp-server/         # MCP server (stdio transport, knowledge-base tools)
│   ├── index.ts        # createKbServer: 6 tools + kb://notes/{id} resources
│   └── store.ts        # KnowledgeBase: tiny JSON-on-disk store, atomic writes
├── agent/              # the A2A agent itself
│   ├── index.ts        # startAgent: env, MCP child process, HTTP server, signals
│   ├── server.ts       # Express + JSON-RPC 2.0 routing for A2A
│   ├── agent-card.ts   # /.well-known/agent.json
│   ├── executor.ts     # Claude tool-use loop, MCP tools as Anthropic tools
│   ├── mcp-client.ts   # MCP SDK client wrapper (spawn, reconnect, listTools, callTool)
│   ├── mcp-pool.ts     # N MCP servers behind one ToolProvider, tools namespaced
│   ├── task-store.ts   # TaskStore interface, state machine, retention, memory impl
│   ├── sqlite-task-store.ts # the same contract, in one SQLite file (opt-in)
│   ├── stream.ts       # SSE writer + A2A status/artifact event builders
│   ├── history.ts      # prior turns of a contextId, bounded, for the model
│   ├── tool-error.ts   # classifies a failed tool call for the model
│   ├── request-id.ts   # x-request-id: accept, echo, bind to the logger
│   ├── runs.ts         # in-flight runs, one AbortController per task
│   └── shutdown.ts     # idempotent, bounded graceful shutdown
├── client/             # CLI A2A client (Agent Card, send, --stream, --cancel)
│   └── index.ts
└── **/*.test.ts        # vitest suites next to the code they cover
docs/
├── architecture.md     # request lifecycle, design choices, scaling notes
├── a2a-protocol.md     # what A2A is, what's implemented here
└── mcp-protocol.md     # what MCP is, what's implemented here
scripts/
└── demo.sh             # end-to-end smoke test
```

---

## How the pieces fit

1. **Discovery.** The agent publishes an _Agent Card_ at
   `GET /.well-known/agent.json` describing its skills, capabilities and the
   A2A endpoint URL. Any A2A-compatible client can read this and decide whether
   to talk to it.
2. **Conversation.** Clients send a JSON-RPC `message/send` request to the
   agent. The server creates a `Task` (`submitted` → `working`) and hands the
   text to the executor. `message/stream` does the same work but answers
   `text/event-stream`, pushing the task, its status changes and the answer's
   text deltas as they happen — see
   [`docs/a2a-protocol.md`](docs/a2a-protocol.md#messagestream-sse).
3. **Continuity.** A message that reuses a `contextId` (or names a `taskId`)
   replays that conversation's earlier user and agent turns to the model,
   bounded by `A2A_CONTEXT_MAX_MESSAGES` / `A2A_CONTEXT_MAX_CHARS`. Tool traces
   are not replayed - see
   [`docs/a2a-protocol.md`](docs/a2a-protocol.md#conversation-continuity-contextid).
4. **Tool use.** The executor calls Claude with the user message **and** the
   list of MCP tools advertised by the MCP server. When Claude returns
   `stop_reason: "tool_use"` the executor invokes the tool through the MCP
   client and feeds the result back. The loop continues until Claude returns a
   final text answer (`end_turn`), resuming a `pause_turn`, reporting a
   `refusal`, and flagging an answer cut short by `max_tokens` as truncated.
   After `A2A_MAX_TOOL_TURNS` rounds (default 6) it asks for a final answer
   with tool use disabled.
5. **Reply.** The agent appends the assistant message to the task history,
   attaches an artifact (final text + record of tool calls) and transitions the
   task to `completed`. The Task is the JSON-RPC result.

---

## Why these dependencies

| Concern             | Library                                                                                | Why                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP client + server | [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | Official SDK, handles framing, schema, lifecycle                                                                                                                                          |
| LLM                 | [`@anthropic-ai/sdk`](https://www.npmjs.com/package/@anthropic-ai/sdk)                 | First-class tool-use API matches MCP cleanly                                                                                                                                              |
| HTTP                | `express`                                                                              | Boring, well-known, minimal surface for JSON-RPC                                                                                                                                          |
| Schema              | `zod`                                                                                  | MCP SDK consumes zod schemas for tool input validation                                                                                                                                    |
| Logging             | `pino` + `pino-pretty`                                                                 | Structured logs without overhead                                                                                                                                                          |
| Task persistence    | `better-sqlite3`                                                                       | Opt-in `A2A_TASK_STORE=sqlite`; ships musl and glibc prebuilds, no install script, so `npm ci --ignore-scripts` and the Alpine image both work. Loaded only when that backend is selected |
| Dev runtime         | `tsx`                                                                                  | Run TypeScript directly; easier to hack on                                                                                                                                                |

A2A is implemented by hand (one Express file, `agent/server.ts`) because the
spec is small and the educational value of seeing the JSON-RPC layer is the
whole point. The envelope rules — notifications, batches, `id` and `params`
validation — and the HTTP status policy are described in
[`docs/a2a-protocol.md`](docs/a2a-protocol.md).

---

## Production notes

- **Streaming.** `capabilities.streaming = true`: `message/stream` answers over
  SSE, forwarding the model's text deltas as `artifact-update` events and each
  lifecycle change as a `status-update`, with keep-alive comments every 15 s and
  the run aborted when the client hangs up. Only `tasks/resubscribe` (rejoining
  a stream after a dropped connection) and push notifications are left out.
- **Persistence.** `TaskStore` is an interface with two implementations:
  `InMemoryTaskStore` (the default) and `SqliteTaskStore`
  (`A2A_TASK_STORE=sqlite`, file at `A2A_TASK_STORE_PATH`), which keeps tasks
  across a restart in one WAL-mode file whose schema migrates itself on open.
  Both are driven by the same test suite, so retention behaves identically.
  SQLite is still one file on one host: several replicas want a Redis or
  Postgres implementation of the same interface, which is the point of it
  being an interface. The MCP `KnowledgeBase` stays JSON-on-disk; it validates
  its file on load (Zod) and serializes atomic writes, so a corrupt or
  concurrently-written file won't crash the server.
- **AuthN/Z, CORS, rate limiting.** A2A leaves auth to the transport. These are
  implemented but **off by default** so the example runs with zero config; flip
  them on with environment variables (see `.env.example`):
  - `A2A_AUTH_TOKEN` — require `Authorization: Bearer <token>` on the JSON-RPC
    endpoint (discovery, `/healthz` and `/readyz` stay public); the Agent Card
    then advertises the scheme under `securitySchemes`. The bundled CLI client
    sends the token automatically from the same env var, or via a flag:
    `npm run client -- --token <token> "..."` — and only to the origin named by
    `--agent`, never to a card `url` that points elsewhere.
  - `A2A_ALLOWED_ORIGINS` — comma-separated CORS allow-list.
  - `A2A_RATE_LIMIT` (+ `A2A_RATE_LIMIT_WINDOW_MS`) — per-window request cap,
    answered 429 with `Retry-After`. A batch is charged for every call it
    carries, and the quota is reserved before the batch runs: the store, not
    the snapshot the middleware took, decides whether it fits. Set
    `A2A_TRUST_PROXY` when a reverse proxy sits in front, so the limiter keys
    on the real client address, and pass `security.rateLimit.store` (a shared
    store such as Redis) when several replicas must count one window between
    them — the in-process default gives each replica the limit over again.
  - `A2A_MAX_INPUT_CHARS` — reject a user message whose JSON serialisation
    (text and data parts alike) exceeds the cap; `A2A_MAX_PARTS` and
    `A2A_MAX_BATCH` cap the parts per message and the calls per JSON-RPC batch.

  Auth and rate limiting run before the body is parsed. Error responses to
  clients are generic; full details are logged server-side.

- **Tracing.** Every response carries `x-request-id` - the caller's when it is
  a safe token, generated otherwise. It is bound to the logger for the whole
  request (executor and MCP calls included) and stored on the task as
  `metadata.requestId`, so a caller quoting an id can be matched to a task
  after the logs have rolled.

- **Health.** `GET /healthz` is liveness (the process answers). `GET /readyz` is
  readiness: it answers 503 while the MCP child is not connected, so a load
  balancer or orchestrator stops routing to a replica whose tools are down
  while the agent reconnects.

- **Bounded task retention.** `TaskStore` keeps tasks in memory, and each one
  holds its full message history plus the artifacts — the model answer and every
  tool result. Retaining them indefinitely is a leak on any long-lived process
  and a cheap way to exhaust the heap on an exposed one, so tasks expire and the
  oldest are dropped:
  - `A2A_MAX_TASKS` — tasks retained before the oldest is evicted (default
    `1000`, `0` for unbounded).
  - `A2A_TASK_TTL_MS` — how long a task stays retrievable via `tasks/get`
    (default `3600000`, `0` to disable expiry).
  - `A2A_ACTIVE_TASK_GRACE_MS` — how long a task that has not finished yet is
    exempt from eviction (default `3600000`; `0` means an unfinished task is
    never evicted).

  A task that is still executing is not evicted: `handleMessageSend` writes
  the result back by id once the executor returns, and removing the task in
  between would lose that write. The exemption is bounded by
  `A2A_ACTIVE_TASK_GRACE_MS` as a second line of defence behind the executor's
  own deadline (`A2A_EXECUTOR_TIMEOUT_MS`, below): a task that somehow stays
  unfinished past both cannot pin memory for ever. Should a task be evicted
  mid-flight anyway, the caller still receives its result — the task is just no
  longer retrievable via `tasks/get`. When concurrent requests push the store
  past `A2A_MAX_TASKS` while all of them are in flight, the cap is exceeded
  rather than a live task dropped, and the excess is reclaimed as those tasks
  reach a terminal state. A production deployment would move this to Redis or
  a database, where retention is the store's problem rather than the process's.

- **Bounded upstream calls.** Every Claude call carries a per-attempt timeout
  (`ANTHROPIC_TIMEOUT_MS`, default 2 min) and a retry count
  (`ANTHROPIC_MAX_RETRIES`, default 2), and the whole answer — model turns and
  MCP tool calls — runs under one deadline (`A2A_EXECUTOR_TIMEOUT_MS`, default
  5 min; `0` disables it). Past the deadline the task ends `failed` with a
  message that says it timed out. The executor also handles every
  `stop_reason`: an answer cut short by `max_tokens` is returned with
  `truncated: true` in the artifact, a `refusal` is reported as such, and a
  `pause_turn` is resumed.
- **MCP child supervision.** If the MCP server process exits, tool calls fail
  fast with a typed error instead of a transport error, the cached tool list is
  dropped, `/readyz` reports 503, and the agent reconnects with exponential
  backoff (0.5 s doubling up to 30 s). The child's stderr is logged line by
  line at `warn`.

- **Graceful shutdown.** `SIGTERM`/`SIGINT` stop the listener, let requests in
  flight finish, stop the MCP child and exit 0. A repeated signal joins the
  shutdown in progress; past `A2A_SHUTDOWN_TIMEOUT_MS` (default 10 s) the
  remaining connections are closed and the process exits 1.
- **MCP transport.** stdio is the simplest transport, ideal when the MCP
  server runs alongside the agent. For remote MCP servers swap
  `StdioClientTransport` for `SSEClientTransport` or `StreamableHTTPClientTransport`.
- **Knowledge base caps.** The MCP server's store refuses to grow past
  `MCP_KB_MAX_NOTES` notes or accept a note over `MCP_KB_MAX_NOTE_CHARS`
  characters, so a model that keeps calling `kb_add` cannot grow the process
  without bound. `kb_update` re-checks the cap, so a note cannot be edited past
  it either, and every write is serialised and atomic (temp file + rename).
  The caps apply on load too: a file written under a higher limit is served up
  to them, with a warning saying how much is being held back. What is held back
  is held back from the _reads_ — the store keeps the whole file as its write
  set and puts those notes back with every change — so raising the limit brings
  it all back rather than finding them deleted. And `kb_list` hands
  out one page at a time (20 by default, 50 at most), because "every note" is
  as many as the store holds, each as long as the cap allows.
- **Notes are also resources.** `kb://notes/{id}` is listable and readable over
  MCP, and the URI comes back with every search hit, so an answer can cite the
  note it used instead of paraphrasing it. See
  [`docs/mcp-protocol.md`](docs/mcp-protocol.md).
- **Prompt caching.** The system prompt and the tool definitions carry
  `cache_control: {type: "ephemeral"}` breakpoints, so the static prefix of
  every model call is cacheable. Whether it actually caches depends on the
  prefix passing the API's model-dependent minimum, which is why every run logs
  its token usage - cache reads included - and stores the totals on the answer
  artifact's `metadata.usage`.
- **Multi-agent.** Because the agent itself speaks A2A, a _second_ agent can
  consume it just like the CLI client does — that's the composability story.

---

## Further reading

- A2A — <https://a2aproject.github.io/A2A/>
- MCP — <https://modelcontextprotocol.io/>
- Anthropic tool use — <https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview>

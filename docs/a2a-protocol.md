# A2A in this example

A2A (Agent-to-Agent) is an open protocol that standardises how independent
agents _discover_ each other and _exchange messages_ irrespective of how they
are implemented internally. Spec: <https://a2aproject.github.io/A2A/>.

## What this repo implements

| Surface          | Endpoint                      | Notes                                           |
| ---------------- | ----------------------------- | ----------------------------------------------- |
| Agent Card       | `GET /.well-known/agent.json` | Discovery + skill catalog (+ `securitySchemes`) |
| Liveness         | `GET /healthz`                | The process answers; not part of the spec       |
| Readiness        | `GET /readyz`                 | 503 while the MCP tool server is not connected  |
| RPC              | `POST /`                      | JSON-RPC 2.0: requests, notifications, batches  |
| `message/send`   | RPC method                    | Synchronous turn; returns a `Task`              |
| `message/stream` | RPC method                    | Same turn over SSE; `text/event-stream`         |
| `tasks/get`      | RPC method                    | Fetch the latest state of a task                |
| `tasks/cancel`   | RPC method                    | Stop a running task; it ends `canceled`         |

Not implemented (left as exercises):

- `tasks/resubscribe`
- Push notifications

## JSON-RPC 2.0 over HTTP

The endpoint implements the envelope rules of the JSON-RPC 2.0 spec, not just
the two methods:

- A call without an `id` member is a **notification**: it is processed, and the
  reply is HTTP 204 with no body — even when it fails.
- `id` must be a string, a number or `null`; anything else is `-32600` with
  `id: null`, as the spec requires when the id cannot be trusted.
- `params`, when present, must be an object or an array (`-32600` otherwise);
  an array on a method that takes an object is `-32602`.
- A JSON array is a **batch**: one response per request, in order, none for
  notifications; a batch of notifications only is 204; an empty batch is a
  single `-32600` object; batches over `A2A_MAX_BATCH` (default 20) are
  refused with `-32600`.

### HTTP status policy

The HTTP layer reports transport outcomes only. A body that reached the
JSON-RPC layer is always answered **200** with an envelope — result or error
object, `-32700` and `-32600` included — so clients dispatch on the envelope
alone. Only failures that happen _before_ the JSON-RPC layer keep an HTTP error
status, and they still carry a JSON-RPC error body (with the request `id` where
it is known, `null` otherwise) so no client ever has to parse HTML:

| HTTP | When                                                 | Envelope       |
| ---- | ---------------------------------------------------- | -------------- |
| 200  | Any JSON-RPC result or error (incl. parse error)     | result / error |
| 204  | Notification, or batch of notifications              | none           |
| 401  | `A2A_AUTH_TOKEN` set and the bearer is missing/wrong | `-32000`       |
| 413  | Body over 1 MB                                       | `-32600`       |
| 415  | Unsupported charset / content encoding               | `-32600`       |
| 429  | `A2A_RATE_LIMIT` exceeded (`Retry-After` is set)     | `-32000`       |
| 500  | A fault in this server                               | `-32603`       |

Authentication and rate limiting run before the body is parsed, so a rejected
caller never gets this process to spend time on its JSON.

### Request tracing (`x-request-id`)

Every response carries an `x-request-id`, health checks and 401s included. It
is the caller's own header when that is a safe token - letters, digits and
`_ . : -`, up to 128 characters, which covers a UUID, a ULID or a W3C trace id

- and a generated UUID otherwise. Anything else is refused rather than
  sanitised: the value goes into log lines, into a response header and into task
  metadata that `tasks/get` hands back, and none of those want a newline.

The id is bound to the logger for the whole request - the JSON-RPC handler, the
executor loop, and every MCP call it makes - so one grep reconstructs a call.
It is also stored on the task as `metadata.requestId`, which is what lets a
caller quoting an id be matched to a task long after the log has rolled.

## Agent Card

Returned at `/.well-known/agent.json`:

```json
{
  "name": "Knowledge Agent",
  "description": "...",
  "url": "http://localhost:4000",
  "version": "0.1.0",
  "protocolVersion": "0.2.0",
  "capabilities": { "streaming": true, "pushNotifications": false },
  "defaultInputModes": ["text"],
  "defaultOutputModes": ["text"],
  "skills": [
    { "id": "kb.qa", "name": "Knowledge base Q&A", ... },
    { "id": "kb.curate", "name": "Note curation", ... }
  ]
}
```

The `skills` array is what makes A2A interesting for orchestration: a
discovery service or a planning agent can read it and decide which agent to
delegate to.

## `message/stream` (SSE)

`message/stream` takes the same `params` as `message/send` and does the same
work, but answers `Content-Type: text/event-stream` instead of one JSON
document. Every `data:` line is a complete **JSON-RPC response envelope**
carrying the request's `id`, so a client correlates the stream with the call
that opened it:

```
data: {"jsonrpc":"2.0","id":"1","result":{"kind":"task","id":"task-…","status":{"state":"submitted",…},…}}

data: {"jsonrpc":"2.0","id":"1","result":{"kind":"status-update","taskId":"task-…","status":{"state":"working",…},"final":false}}

: keep-alive

data: {"jsonrpc":"2.0","id":"1","result":{"kind":"artifact-update","artifact":{"artifactId":"a-…","name":"answer","parts":[{"kind":"text","text":"A2A "}]},"append":false,"lastChunk":false}}

data: {"jsonrpc":"2.0","id":"1","result":{"kind":"artifact-update","artifact":{…,"parts":[{"kind":"text","text":"is…"}]},"append":true,"lastChunk":false}}

data: {"jsonrpc":"2.0","id":"1","result":{"kind":"artifact-update","artifact":{…complete…},"append":false,"lastChunk":true}}

data: {"jsonrpc":"2.0","id":"1","result":{"kind":"status-update","status":{"state":"completed",…},"final":true}}
```

Rules a client can rely on:

- The **first** event is the `Task` itself, in state `submitted`: it carries the
  `id` and `contextId` before any work starts.
- `status-update` events follow the task through `working` (once, plus one per
  tool call, carrying an interim agent message and `metadata.tool`) to exactly
  one terminal state — `completed`, `failed` or `canceled`.
- Exactly one event has `final: true`, and it is the last one.
- `artifact-update` chunks stream the answer as the model produces it:
  `append: false` starts the artifact under that `artifactId`, `append: true`
  extends it. A new model turn (after a tool call) starts over with
  `append: false`, because the text of an earlier turn ("let me look that up")
  is not part of the answer.
- The complete artifact arrives once with `lastChunk: true` — it is the answer
  of record, and it also carries the `data` part with `toolCalls`, `stopReason`
  and `truncated`. A run that failed or was canceled sends no such artifact.
- Comment lines (`: keep-alive`) go out every 15 s while the stream is idle, so
  proxies with an idle timeout do not drop a long model call. They are not
  events; a spec-compliant SSE parser skips them.
- **Hanging up cancels the run.** The agent aborts the model and MCP calls and
  the task ends `canceled`, retrievable with `tasks/get`.

Errors are reported the same way as everywhere else, but _where_ depends on how
far the request got. If validation fails, nothing has been streamed yet and the
answer is one ordinary JSON envelope (`-32602`). Once the stream is open, a
failure ends it with a terminal `status-update` instead: the transport already
committed to 200 + SSE. Because a stream needs a response of its own to flow
through, `message/stream` is refused inside a batch and as a notification.

The bundled CLI client speaks it with `--stream`:

```bash
npm run client -- --stream "Summarise every note."
```

## Conversation continuity (`contextId`)

A2A gives every turn its own `Task`; what ties a conversation together is the
`contextId` those tasks share. The agent uses it:

- A message with **no** `contextId` starts a new conversation, and the task it
  creates carries the generated id. Send it back on the next message.
- A message with a **known** `contextId` continues that conversation: the
  earlier user and agent turns are replayed to the model before the new one.
- A message with an **unknown** `contextId` starts a conversation _under that
  id_. The ids are the caller's to choose; rejecting one would lock out any
  client that generates its own.
- With no `contextId` but a `taskId` the agent still holds, the conversation is
  the one that task belongs to.

What gets replayed, and what does not:

| Replayed                         | Left out                                           |
| -------------------------------- | -------------------------------------------------- |
| User and agent messages, as text | Tool calls and their results                       |
|                                  | `data` parts (a payload for a program, not a turn) |
|                                  | Status messages ("the request was canceled")       |

Tool traces are the _how_ of a previous answer, not the conversation: they are
the most expensive thing in a task by token count, they go stale as soon as the
knowledge base changes, and the answer they produced is already in the agent
message. The detail stays available in the task artifacts.

The replay is bounded by `A2A_CONTEXT_MAX_MESSAGES` (20) and
`A2A_CONTEXT_MAX_CHARS` (20000), newest turns kept; setting either to `0`
answers every message on its own. The turns handed to the model always
alternate and end with an agent turn - consecutive same-role turns are merged
and a question nobody answered (its task failed or was canceled) is dropped -
because the Messages API rejects two turns of the same role in a row.

## `tasks/cancel`

```json
{ "jsonrpc": "2.0", "id": "2", "method": "tasks/cancel", "params": { "id": "task-…" } }
```

The result is the task in state `canceled`, with a status message saying so.
The state machine decides what "cancelable" means, so the answers are:

| Task state                        | Answer                                                   |
| --------------------------------- | -------------------------------------------------------- |
| `submitted`, `working`            | `result`: the canceled task                              |
| `completed`, `failed`, `canceled` | `-32002` "task not cancelable: it is already <state>"    |
| unknown / expired id              | `-32001` "not found" — the same answer `tasks/get` gives |

Cancelling does two separate things, in this order: it records `canceled` in
the task store, and it aborts the run if one is in flight **in this process**.
Recording first means the decision survives a task whose run lives in another
replica, or none at all. When the run is here, the abort travels down the same
`AbortSignal` the executor already threads through every model and MCP call,
so the request that is still waiting — `message/send` or `message/stream` —
returns the canceled task rather than an error or a stale answer. An answer
that arrives after the cancel is discarded: a finished task has no exits.

The CLI client cancels by id:

```bash
npm run client -- --cancel <taskId>
```

## Message shape

```ts
type Message = {
  messageId: string;
  role: "user" | "agent";
  parts: Array<{ kind: "text"; text: string } | { kind: "data"; data: Record<string, unknown> }>;
  taskId?: string;
  contextId?: string;
};
```

A message can carry several parts. We only emit `text` and `data` parts; the
spec also defines `file` parts (binary attachments).

## Task lifecycle

```
   submitted ──► working ──► completed
                    │
                    ├──► input-required (more user input needed)
                    └──► failed | canceled
```

Every transition stamps `status.timestamp`. Failures attach a status message
with the error. Terminal states have no exits: the store rejects any transition
out of `completed`, `failed` or `canceled`, so a late event cannot resurrect a
finished task.

## Wire example

Request:

```json
POST / HTTP/1.1
Content-Type: application/json

{
  "jsonrpc": "2.0",
  "id": "1",
  "method": "message/send",
  "params": {
    "message": {
      "messageId": "u-1",
      "role": "user",
      "parts": [{ "kind": "text", "text": "What is A2A?" }]
    }
  }
}
```

Response (abridged):

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "result": {
    "kind": "task",
    "id": "task-…",
    "contextId": "ctx-…",
    "status": { "state": "completed", "timestamp": "..." },
    "history": [
      { "role": "user", "parts": [{ "kind": "text", "text": "What is A2A?" }], ... },
      { "role": "agent", "parts": [{ "kind": "text", "text": "A2A is..." }], ... }
    ],
    "artifacts": [{
      "artifactId": "...",
      "name": "answer",
      "parts": [
        { "kind": "text", "text": "A2A is..." },
        { "kind": "data", "data": {
          "toolCalls": [{ "name": "kb__kb_search", "input": {...}, "output": "..." }],
          "stopReason": "end_turn",
          "truncated": false
        } }
      ],
      "metadata": { "usage": {
        "inputTokens": 1240, "outputTokens": 96,
        "cacheReadInputTokens": 1100, "cacheCreationInputTokens": 0, "calls": 2
      } }
    }]
  }
}
```

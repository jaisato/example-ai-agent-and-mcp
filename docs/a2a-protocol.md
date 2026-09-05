# A2A in this example

A2A (Agent-to-Agent) is an open protocol that standardises how independent
agents _discover_ each other and _exchange messages_ irrespective of how they
are implemented internally. Spec: <https://a2aproject.github.io/A2A/>.

## What this repo implements

| Surface        | Endpoint                      | Notes                                           |
| -------------- | ----------------------------- | ----------------------------------------------- |
| Agent Card     | `GET /.well-known/agent.json` | Discovery + skill catalog (+ `securitySchemes`) |
| Liveness       | `GET /healthz`                | The process answers; not part of the spec       |
| Readiness      | `GET /readyz`                 | 503 while the MCP tool server is not connected  |
| RPC            | `POST /`                      | JSON-RPC 2.0: requests, notifications, batches  |
| `message/send` | RPC method                    | Synchronous turn; returns a `Task`              |
| `tasks/get`    | RPC method                    | Fetch the latest state of a task                |

Not implemented (left as exercises):

- `message/stream` (SSE — the streaming variant)
- `tasks/cancel`, `tasks/resubscribe`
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

## Agent Card

Returned at `/.well-known/agent.json`:

```json
{
  "name": "Knowledge Agent",
  "description": "...",
  "url": "http://localhost:4000",
  "version": "0.1.0",
  "protocolVersion": "0.2.0",
  "capabilities": { "streaming": false, "pushNotifications": false },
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
with the error.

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
        { "kind": "data", "data": { "toolCalls": [{ "name": "kb_search", ... }] } }
      ]
    }]
  }
}
```

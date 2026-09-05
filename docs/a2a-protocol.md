# A2A in this example

A2A (Agent-to-Agent) is an open protocol that standardises how independent
agents _discover_ each other and _exchange messages_ irrespective of how they
are implemented internally. Spec: <https://a2aproject.github.io/A2A/>.

## What this repo implements

| Surface        | Endpoint                      | Notes                              |
| -------------- | ----------------------------- | ---------------------------------- |
| Agent Card     | `GET /.well-known/agent.json` | Discovery + skill catalog          |
| Health         | `GET /healthz`                | Convenience, not part of the spec  |
| RPC            | `POST /`                      | JSON-RPC 2.0                       |
| `message/send` | RPC method                    | Synchronous turn; returns a `Task` |
| `tasks/get`    | RPC method                    | Fetch the latest state of a task   |

Not implemented (left as exercises):

- `message/stream` (SSE — the streaming variant)
- `tasks/cancel`, `tasks/resubscribe`
- Push notifications
- Authentication / `securitySchemes`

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

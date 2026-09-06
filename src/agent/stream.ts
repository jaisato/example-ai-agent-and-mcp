import { randomUUID } from "node:crypto";
import type { Response } from "express";
import type {
  Artifact,
  JsonRpcResponse,
  Message,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from "../shared/types.js";

/** Interval between SSE keep-alive comments while a stream is open. */
export const DEFAULT_KEEP_ALIVE_MS = 15_000;

/**
 * A Server-Sent Events writer over an Express response.
 *
 * Every `send()` is one `data:` line carrying a JSON-RPC response envelope,
 * as A2A's `message/stream` requires. While the model works there may be
 * nothing to send for a while, so a comment line goes out every `keepAliveMs`:
 * proxies and load balancers drop connections that stay silent past their idle
 * timeout, and a comment keeps the connection busy without producing an event
 * a client would try to parse.
 */
export interface SseWriter {
  send(envelope: JsonRpcResponse): void;
  /** Ends the response. Idempotent; stops the keep-alive timer. */
  close(): void;
  /** True once the response ended - by `close()` or because the client went away. */
  readonly closed: boolean;
}

export function openSse(res: Response, opts: { keepAliveMs?: number } = {}): SseWriter {
  let closed = false;
  res.status(200);
  res.set({
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    // Tells nginx (and compatible proxies) not to buffer the stream.
    "x-accel-buffering": "no",
  });
  res.flushHeaders();

  const keepAliveMs = opts.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const keepAlive = setInterval(() => {
    if (!closed) res.write(": keep-alive\n\n");
  }, keepAliveMs);
  keepAlive.unref();

  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
  };
  // The client hung up (or the response ended): stop writing into the void.
  res.on("close", finish);

  return {
    send(envelope) {
      if (closed) return;
      res.write(`data: ${JSON.stringify(envelope)}\n\n`);
    },
    close() {
      if (closed) return;
      finish();
      res.end();
    },
    get closed() {
      return closed;
    },
  };
}

// A2A event builders ----------------------------------------------------------

export function statusUpdate(
  task: Task,
  final: boolean,
  extra: { message?: Message; metadata?: Record<string, unknown> } = {},
): TaskStatusUpdateEvent {
  return {
    kind: "status-update",
    taskId: task.id,
    contextId: task.contextId,
    status: extra.message ? { ...task.status, message: extra.message } : task.status,
    final,
    ...(extra.metadata ? { metadata: extra.metadata } : {}),
  };
}

/**
 * One chunk of the streamed answer. The first chunk of a model turn starts the
 * artifact (`append: false`); later chunks extend it. A new turn - after a
 * tool call, or a resumed pause - starts over, because the text of an earlier
 * turn ("let me look that up") is not part of the final answer.
 */
export function artifactChunk(
  task: Task,
  artifactId: string,
  text: string,
  append: boolean,
): TaskArtifactUpdateEvent {
  return {
    kind: "artifact-update",
    taskId: task.id,
    contextId: task.contextId,
    artifact: { artifactId, name: "answer", parts: [{ kind: "text", text }] },
    append,
    lastChunk: false,
  };
}

/** The complete artifact, replacing whatever was streamed under its id. */
export function artifactFinal(task: Task, artifact: Artifact): TaskArtifactUpdateEvent {
  return {
    kind: "artifact-update",
    taskId: task.id,
    contextId: task.contextId,
    artifact,
    append: false,
    lastChunk: true,
  };
}

/** An interim agent message, e.g. "Calling tool kb_search". */
export function progressMessage(task: Task, text: string): Message {
  return {
    messageId: randomUUID(),
    role: "agent",
    parts: [{ kind: "text", text }],
    taskId: task.id,
    contextId: task.contextId,
  };
}

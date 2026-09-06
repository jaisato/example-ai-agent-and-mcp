import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import express from "express";
import { parseSseEvents } from "../shared/sse.js";
import type { Task } from "../shared/types.js";
import { artifactChunk, artifactFinal, openSse, progressMessage, statusUpdate } from "./stream.js";

const task: Task = {
  kind: "task",
  id: "t1",
  contextId: "c1",
  status: { state: "working", timestamp: "2024-01-01T00:00:00.000Z" },
  history: [],
  artifacts: [],
};

describe("A2A event builders", () => {
  it("builds a status update from the task's current status", () => {
    expect(statusUpdate(task, true)).toEqual({
      kind: "status-update",
      taskId: "t1",
      contextId: "c1",
      status: task.status,
      final: true,
    });
  });

  it("attaches an interim message and metadata without touching the task", () => {
    const message = progressMessage(task, "Calling tool kb_search");
    const event = statusUpdate(task, false, { message, metadata: { tool: "kb_search" } });
    expect(event.status.message).toBe(message);
    expect(event.status.state).toBe("working");
    expect(event.metadata).toEqual({ tool: "kb_search" });
    expect(message).toMatchObject({ role: "agent", taskId: "t1", contextId: "c1" });
    expect(task.status.message).toBeUndefined();
  });

  it("marks chunks as appending and the final artifact as the last chunk", () => {
    const first = artifactChunk(task, "a1", "Hel", false);
    const next = artifactChunk(task, "a1", "lo", true);
    expect(first).toMatchObject({
      kind: "artifact-update",
      artifact: { artifactId: "a1", name: "answer", parts: [{ kind: "text", text: "Hel" }] },
      append: false,
      lastChunk: false,
    });
    expect(next.append).toBe(true);

    const final = artifactFinal(task, {
      artifactId: "a1",
      parts: [{ kind: "text", text: "Hello" }],
    });
    expect(final).toMatchObject({ append: false, lastChunk: true });
    expect(final.artifact.parts[0]).toEqual({ kind: "text", text: "Hello" });
  });
});

describe("openSse", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** Serves one SSE response driven by `handler`, on an ephemeral port. */
  async function serve(handler: (sse: ReturnType<typeof openSse>) => void, keepAliveMs?: number) {
    const app = express();
    const closed = vi.fn();
    app.get("/", (_req, res) => {
      const sse = openSse(res, { keepAliveMs });
      res.on("close", closed);
      handler(sse);
    });
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    return { url: `http://127.0.0.1:${address.port}/`, closed };
  }

  it("sets the event-stream headers and writes each envelope as a data line", async () => {
    const { url } = await serve((sse) => {
      sse.send({ jsonrpc: "2.0", id: 1, result: { n: 1 } });
      sse.send({ jsonrpc: "2.0", id: 1, result: { n: 2 } });
      sse.close();
      // Idempotent: closing again or sending afterwards is a no-op, not a crash.
      sse.close();
      sse.send({ jsonrpc: "2.0", id: 1, result: { n: 3 } });
      expect(sse.closed).toBe(true);
    });

    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(res.headers.get("cache-control")).toContain("no-cache");
    if (!res.body) throw new Error("no body");
    const events: string[] = [];
    for await (const event of parseSseEvents(res.body)) events.push(event);
    expect(events.map((e) => JSON.parse(e))).toEqual([
      { jsonrpc: "2.0", id: 1, result: { n: 1 } },
      { jsonrpc: "2.0", id: 1, result: { n: 2 } },
    ]);
  });

  it("emits keep-alive comments while the stream is idle", async () => {
    const { url } = await serve((sse) => {
      setTimeout(() => {
        sse.send({ jsonrpc: "2.0", id: 1, result: "late" });
        sse.close();
      }, 60);
    }, 10);

    const text = await (await fetch(url)).text();
    expect(text).toContain(": keep-alive\n\n");
    expect(text).toContain('data: {"jsonrpc":"2.0","id":1,"result":"late"}\n\n');
  });

  it("marks itself closed when the client goes away", async () => {
    let writer: ReturnType<typeof openSse> | undefined;
    const { url } = await serve((sse) => {
      writer = sse;
      sse.send({ jsonrpc: "2.0", id: 1, result: "first" });
    }, 5);

    const controller = new AbortController();
    const res = await fetch(url, { signal: controller.signal });
    if (!res.body) throw new Error("no body");
    const reader = res.body.getReader();
    await reader.read();
    controller.abort();

    await vi.waitFor(() => expect(writer?.closed).toBe(true));
    // Nothing explodes when the server side keeps going after the hang-up.
    expect(() => writer?.send({ jsonrpc: "2.0", id: 1, result: "ignored" })).not.toThrow();
    expect(() => writer?.close()).not.toThrow();
  });
});

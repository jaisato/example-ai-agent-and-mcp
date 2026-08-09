import { describe, it, expect } from "vitest";
import { TaskStore } from "./task-store.js";
import type { Message } from "../shared/types.js";

function userMessage(text = "hi"): Message {
  return { messageId: "m1", role: "user", parts: [{ kind: "text", text }] };
}

describe("TaskStore.create", () => {
  it("starts a task in the submitted state with the user message in history", () => {
    const store = new TaskStore();
    const task = store.create({ userMessage: userMessage() });
    expect(task.kind).toBe("task");
    expect(task.status.state).toBe("submitted");
    expect(task.history).toHaveLength(1);
    expect(task.history[0].taskId).toBe(task.id);
    expect(task.history[0].contextId).toBe(task.contextId);
  });

  it("generates a contextId when none is provided", () => {
    const store = new TaskStore();
    const task = store.create({ userMessage: userMessage() });
    expect(task.contextId).toBeTruthy();
  });

  it("reuses a provided contextId", () => {
    const store = new TaskStore();
    const task = store.create({ contextId: "ctx-123", userMessage: userMessage() });
    expect(task.contextId).toBe("ctx-123");
  });
});

describe("TaskStore lifecycle", () => {
  it("transitions status and records a status message", () => {
    const store = new TaskStore();
    const task = store.create({ userMessage: userMessage() });
    store.setStatus(task.id, "working");
    expect(store.get(task.id)?.status.state).toBe("working");

    const errMsg = userMessage("boom");
    const failed = store.setStatus(task.id, "failed", errMsg);
    expect(failed.status.state).toBe("failed");
    expect(failed.status.message).toBe(errMsg);
  });

  it("appends messages in order and stamps task/context ids", () => {
    const store = new TaskStore();
    const task = store.create({ userMessage: userMessage() });
    store.appendMessage(task.id, { messageId: "a1", role: "agent", parts: [] });
    const history = store.get(task.id)!.history;
    expect(history).toHaveLength(2);
    expect(history[1].role).toBe("agent");
    expect(history[1].taskId).toBe(task.id);
    expect(history[1].contextId).toBe(task.contextId);
  });

  it("sets artifacts", () => {
    const store = new TaskStore();
    const task = store.create({ userMessage: userMessage() });
    store.setArtifacts(task.id, [{ artifactId: "art1", parts: [] }]);
    expect(store.get(task.id)?.artifacts).toHaveLength(1);
  });
});

describe("TaskStore lookups", () => {
  it("returns undefined for an unknown task", () => {
    expect(new TaskStore().get("nope")).toBeUndefined();
  });

  it("throws when mutating an unknown task", () => {
    const store = new TaskStore();
    expect(() => store.setStatus("nope", "working")).toThrow(/Unknown task/);
    expect(() => store.appendMessage("nope", userMessage())).toThrow(/Unknown task/);
    expect(() => store.setArtifacts("nope", [])).toThrow(/Unknown task/);
  });
});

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

describe("TaskStore retention", () => {
  it("evicts the oldest task once maxTasks is exceeded", () => {
    const store = new TaskStore({ maxTasks: 3 });
    const first = store.create({ userMessage: userMessage() });
    const second = store.create({ userMessage: userMessage() });
    store.create({ userMessage: userMessage() });
    expect(store.size).toBe(3);
    expect(store.get(first.id)).toBeDefined();

    // The fourth insert pushes the first one out.
    const fourth = store.create({ userMessage: userMessage() });
    expect(store.size).toBe(3);
    expect(store.get(first.id)).toBeUndefined();
    expect(store.get(second.id)).toBeDefined();
    expect(store.get(fourth.id)).toBeDefined();
  });

  it("stops returning a task once it is older than the ttl", () => {
    let clockValue = 1_000;
    const store = new TaskStore({ ttlMs: 500, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    expect(store.get(task.id)).toBeDefined();

    clockValue += 501;
    expect(store.get(task.id)).toBeUndefined();
  });

  it("drops expired tasks when a new one is created, so the map does not grow", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    for (let i = 0; i < 10; i++) {
      clockValue += 1_000;
      store.create({ userMessage: userMessage() });
    }
    // Each insert is a full ttl apart, so only the newest survives.
    expect(store.size).toBe(1);
  });

  it("does not expire a task that is still being worked on", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });

    clockValue += 1_000;
    // Mutations must keep working: a long-running task must not vanish while
    // the executor is still writing to it.
    expect(() => store.setStatus(task.id, "completed")).not.toThrow();
    expect(() => store.appendMessage(task.id, userMessage("done"))).not.toThrow();
  });

  it("treats maxTasks 0 as unbounded rather than evicting everything", () => {
    const store = new TaskStore({ maxTasks: 0, ttlMs: 0 });
    const first = store.create({ userMessage: userMessage() });
    for (let i = 0; i < 5; i++) store.create({ userMessage: userMessage() });
    expect(store.size).toBe(6);
    expect(store.get(first.id)).toBeDefined();
  });

  it("retains everything when the ttl is disabled", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 0, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    clockValue += 10_000_000;
    expect(store.get(task.id)).toBeDefined();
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

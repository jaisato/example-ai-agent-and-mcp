import { describe, it, expect } from "vitest";
import {
  canTransition,
  InvalidTaskTransition,
  TaskStore,
  TERMINAL_STATES,
  UnknownTask,
} from "./task-store.js";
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
    expect(task.history[0]?.taskId).toBe(task.id);
    expect(task.history[0]?.contextId).toBe(task.contextId);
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
    expect(history[1]?.role).toBe("agent");
    expect(history[1]?.taskId).toBe(task.id);
    expect(history[1]?.contextId).toBe(task.contextId);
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
    // Finished tasks: only these are eligible for eviction, which is what the
    // real flow produces - handleMessageSend always drives a task to
    // completed or failed before returning.
    const finish = (t: { id: string }) => {
      store.setStatus(t.id, "completed");
      return t;
    };
    const first = finish(store.create({ userMessage: userMessage() }));
    const second = finish(store.create({ userMessage: userMessage() }));
    finish(store.create({ userMessage: userMessage() }));
    expect(store.size).toBe(3);
    expect(store.get(first.id)).toBeDefined();

    // The fourth insert pushes the first one out.
    const fourth = finish(store.create({ userMessage: userMessage() }));
    expect(store.size).toBe(3);
    expect(store.get(first.id)).toBeUndefined();
    expect(store.get(second.id)).toBeDefined();
    expect(store.get(fourth.id)).toBeDefined();
  });

  it("stops returning a task once it is older than the ttl", () => {
    let clockValue = 1_000;
    const store = new TaskStore({ ttlMs: 500, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    store.setStatus(task.id, "completed");
    expect(store.get(task.id)).toBeDefined();

    clockValue += 501;
    expect(store.get(task.id)).toBeUndefined();
  });

  it("drops expired tasks when a new one is created, so the map does not grow", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    for (let i = 0; i < 10; i++) {
      clockValue += 1_000;
      const t = store.create({ userMessage: userMessage() });
      store.setStatus(t.id, "completed");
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

  /**
   * The eviction sweeps used to run regardless of task state. A request whose
   * executor outlived the TTL had its task swept away by a later message/send;
   * when the executor returned, appendMessage threw "Unknown task", and the
   * setStatus in the catch block threw again, so the caller got an internal
   * error instead of the answer that had already been computed.
   */
  it("does not let the ttl sweep remove a task that is still working", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    const inFlight = store.create({ userMessage: userMessage() });
    store.setStatus(inFlight.id, "working");

    clockValue += 1_000;
    // A later request triggers the sweep while the first is still running.
    store.create({ userMessage: userMessage() });

    expect(store.get(inFlight.id)).toBeDefined();
    expect(() => store.appendMessage(inFlight.id, userMessage("answer"))).not.toThrow();
    expect(() => store.setStatus(inFlight.id, "completed")).not.toThrow();
  });

  it("does not let the size cap evict a task that is still working", () => {
    const store = new TaskStore({ maxTasks: 2, ttlMs: 0 });
    const inFlight = store.create({ userMessage: userMessage() });
    store.setStatus(inFlight.id, "working");

    const finished = store.create({ userMessage: userMessage() });
    store.setStatus(finished.id, "completed");

    // Pushes past the cap: the finished task is the one that must go.
    store.create({ userMessage: userMessage() });

    expect(store.get(inFlight.id)).toBeDefined();
    expect(store.get(finished.id)).toBeUndefined();
  });

  it("exceeds the cap rather than evicting when every task is still working", () => {
    const store = new TaskStore({ maxTasks: 1, ttlMs: 0 });
    const first = store.create({ userMessage: userMessage() });
    store.setStatus(first.id, "working");
    const second = store.create({ userMessage: userMessage() });
    store.setStatus(second.id, "working");

    // Both are in flight, so neither may be dropped: overshooting the bound is
    // preferable to breaking a live request.
    expect(store.size).toBe(2);
    expect(store.get(first.id)).toBeDefined();
    expect(store.get(second.id)).toBeDefined();
  });

  /**
   * The cap used to be applied only on insert, so a burst that overshot it
   * while every task was in flight stayed overshot once those tasks finished —
   * and if no further request arrived, permanently.
   */
  it("reclaims the overshoot as the active tasks finish", () => {
    const store = new TaskStore({ maxTasks: 1, ttlMs: 0 });
    const first = store.create({ userMessage: userMessage() });
    store.setStatus(first.id, "working");
    const second = store.create({ userMessage: userMessage() });
    store.setStatus(second.id, "working");
    expect(store.size).toBe(2);

    // No new task is created; finishing the work is what reclaims the space.
    store.setStatus(first.id, "completed");
    store.setStatus(second.id, "completed");

    expect(store.size).toBe(1);
  });

  it("still returns the finished task even when completing it evicts it", () => {
    const store = new TaskStore({ maxTasks: 1, ttlMs: 0 });
    const first = store.create({ userMessage: userMessage() });
    store.setStatus(first.id, "working");
    const second = store.create({ userMessage: userMessage() });
    store.setStatus(second.id, "working");

    // handleMessageSend returns whatever setStatus hands back, so the caller
    // must still get its task object even if retention just dropped it.
    const completed = store.setStatus(first.id, "completed");
    expect(completed.id).toBe(first.id);
    expect(completed.status.state).toBe("completed");
  });

  it("keeps returning a working task from get() after the ttl has passed", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    store.setStatus(task.id, "working");

    clockValue += 1_000;
    // Polling tasks/get must not delete the task the executor is still using.
    expect(store.get(task.id)?.status.state).toBe("working");
  });

  it("expires a task once it finishes, even if it was protected while working", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    store.setStatus(task.id, "working");

    clockValue += 1_000;
    expect(store.get(task.id)).toBeDefined();

    store.setStatus(task.id, "completed");
    // Now terminal and past its ttl, so retention reclaims it.
    expect(store.get(task.id)).toBeUndefined();
  });

  it("treats the ttl boundary the same on both expiry paths", () => {
    let clockValue = 1_000;
    const store = new TaskStore({ ttlMs: 500, clock: () => clockValue });
    const task = store.create({ userMessage: userMessage() });
    store.setStatus(task.id, "completed");

    // Exactly at the ttl: `age > ttlMs` is false, so it is not expired yet.
    clockValue += 500;
    expect(store.get(task.id)).toBeDefined();

    // A concurrent create() runs the sweep. It must reach the same verdict —
    // otherwise whether the task is still readable depends on whether another
    // request happened to arrive.
    store.create({ userMessage: userMessage() });
    expect(store.get(task.id)).toBeDefined();

    // One tick past the ttl, both paths agree it is gone.
    clockValue += 1;
    expect(store.get(task.id)).toBeUndefined();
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
    store.setStatus(task.id, "completed");
    clockValue += 10_000_000;
    expect(store.get(task.id)).toBeDefined();
  });

  /**
   * The exemption for in-flight tasks is bounded. executor.run() has no timeout,
   * so without this a hung upstream call would keep a task in `working` for
   * ever and pin its memory - reintroducing the leak by another route.
   */
  it("stops protecting an unfinished task once the grace period is over", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, activeGraceMs: 1_000, clock: () => clockValue });
    const stuck = store.create({ userMessage: userMessage() });
    store.setStatus(stuck.id, "working");

    clockValue += 500;
    expect(store.get(stuck.id)).toBeDefined();

    // Past the grace period the task is treated as abandoned.
    clockValue += 1_000;
    expect(store.get(stuck.id)).toBeUndefined();
  });

  it("lets the size cap evict a stuck task once its grace period is over", () => {
    let clockValue = 0;
    const store = new TaskStore({
      maxTasks: 1,
      ttlMs: 0,
      activeGraceMs: 1_000,
      clock: () => clockValue,
    });
    const stuck = store.create({ userMessage: userMessage() });
    store.setStatus(stuck.id, "working");

    clockValue += 5_000;
    store.create({ userMessage: userMessage() });

    expect(store.size).toBe(1);
    expect(store.get(stuck.id)).toBeUndefined();
  });
});

describe("TaskStore activeGraceMs 0", () => {
  /**
   * `0` used to remove the in-flight exemption altogether - the opposite of
   * the other `0`s in the options, which disable a limit - so a documented
   * setting made every sweep evict the very task a request was working on.
   */
  it("never evicts an unfinished task, however old, when the grace period is 0", () => {
    let clockValue = 0;
    const store = new TaskStore({
      maxTasks: 1,
      ttlMs: 100,
      activeGraceMs: 0,
      clock: () => clockValue,
    });
    const inFlight = store.create({ userMessage: userMessage() });
    store.setStatus(inFlight.id, "working");

    clockValue += 1_000_000;
    // Both eviction paths run: the ttl sweep on create and the size cap.
    const later = store.create({ userMessage: userMessage() });
    store.setStatus(later.id, "completed");
    store.create({ userMessage: userMessage() });

    expect(store.get(inFlight.id)?.status.state).toBe("working");
    expect(() => store.appendMessage(inFlight.id, userMessage("answer"))).not.toThrow();
    expect(store.setStatus(inFlight.id, "completed").status.state).toBe("completed");
  });

  it("still expires finished tasks normally when the grace period is 0", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, activeGraceMs: 0, clock: () => clockValue });
    const done = store.create({ userMessage: userMessage() });
    store.setStatus(done.id, "completed");

    clockValue += 1_000;

    expect(store.get(done.id)).toBeUndefined();
  });
});

describe("TaskStore state machine", () => {
  const start = (store: TaskStore) => store.create({ userMessage: userMessage() });

  it("walks the happy path submitted → working → completed", () => {
    const store = new TaskStore();
    const task = start(store);
    expect(store.setStatus(task.id, "working").status.state).toBe("working");
    expect(store.setStatus(task.id, "completed").status.state).toBe("completed");
  });

  it("lets a task end straight from submitted, and be canceled or fail from working", () => {
    const store = new TaskStore();
    for (const end of ["completed", "failed", "canceled"] as const) {
      const fromSubmitted = start(store);
      expect(store.setStatus(fromSubmitted.id, end).status.state).toBe(end);

      const fromWorking = start(store);
      store.setStatus(fromWorking.id, "working");
      expect(store.setStatus(fromWorking.id, end).status.state).toBe(end);
    }
  });

  it("represents input-required and resumes work from it", () => {
    const store = new TaskStore();
    const task = start(store);
    store.setStatus(task.id, "working");
    expect(store.setStatus(task.id, "input-required").status.state).toBe("input-required");
    expect(store.setStatus(task.id, "working").status.state).toBe("working");
    store.setStatus(task.id, "input-required");
    expect(store.setStatus(task.id, "canceled").status.state).toBe("canceled");
  });

  it("refuses to leave a terminal state", () => {
    const store = new TaskStore();
    for (const terminal of ["completed", "failed", "canceled"] as const) {
      const task = start(store);
      store.setStatus(task.id, terminal);
      for (const next of ["submitted", "working", "completed", "failed", "canceled"] as const) {
        expect(() => store.setStatus(task.id, next)).toThrow(InvalidTaskTransition);
      }
      // The refused transition left the task untouched.
      expect(store.get(task.id)?.status.state).toBe(terminal);
    }
  });

  it("refuses moving backwards or to the same state", () => {
    const store = new TaskStore();
    const task = start(store);
    expect(() => store.setStatus(task.id, "submitted")).toThrow(InvalidTaskTransition);
    store.setStatus(task.id, "working");
    expect(() => store.setStatus(task.id, "working")).toThrow(/cannot go from working to working/);
    expect(() => store.setStatus(task.id, "submitted")).toThrow(InvalidTaskTransition);
    expect(canTransition("working", "submitted")).toBe(false);
  });

  it("names the task and both states in the error", () => {
    const store = new TaskStore();
    const task = start(store);
    store.setStatus(task.id, "completed");
    try {
      store.setStatus(task.id, "working");
      expect.unreachable("transition must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTaskTransition);
      const e = err as InvalidTaskTransition;
      expect(e.taskId).toBe(task.id);
      expect(e.from).toBe("completed");
      expect(e.to).toBe("working");
    }
  });

  it("agrees with the terminal-state set", () => {
    for (const state of TERMINAL_STATES) {
      for (const next of ["working", "input-required", "completed"] as const) {
        expect(canTransition(state, next)).toBe(false);
      }
    }
    expect(TERMINAL_STATES.has("working")).toBe(false);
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

describe("TaskStore.cancel", () => {
  it("cancels a submitted or working task and records why", () => {
    for (const state of ["submitted", "working"] as const) {
      const store = new TaskStore();
      const task = store.create({ userMessage: userMessage() });
      if (state === "working") store.setStatus(task.id, "working");

      const message: Message = {
        messageId: "c",
        role: "agent",
        parts: [{ kind: "text", text: "The request was canceled." }],
      };
      const canceled = store.cancel(task.id, message);

      expect(canceled.status.state).toBe("canceled");
      expect(canceled.status.message).toBe(message);
      expect(store.get(task.id)?.status.state).toBe("canceled");
    }
  });

  it("refuses a task that already finished, naming the state it is in", () => {
    const store = new TaskStore();
    for (const state of ["completed", "failed", "canceled"] as const) {
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, state);
      expect(() => store.cancel(task.id)).toThrow(InvalidTaskTransition);
      expect(() => store.cancel(task.id)).toThrow(new RegExp(`from ${state} to canceled`));
    }
  });

  it("tells an unknown task apart from one that cannot be canceled", () => {
    const store = new TaskStore();
    expect(() => store.cancel("nope")).toThrow(UnknownTask);
    // An expired task is unknown, not uncancelable: `get` no longer finds it.
    let clockValue = 0;
    const expiring = new TaskStore({ ttlMs: 10, activeGraceMs: 1, clock: () => clockValue });
    const task = expiring.create({ userMessage: userMessage() });
    expiring.setStatus(task.id, "completed");
    clockValue += 1_000;
    expect(() => expiring.cancel(task.id)).toThrow(UnknownTask);
  });
});

describe("TaskStore.listByContext", () => {
  it("returns the tasks of one conversation, oldest first", () => {
    const store = new TaskStore();
    const first = store.create({ contextId: "ctx-a", userMessage: userMessage("one") });
    store.create({ contextId: "ctx-b", userMessage: userMessage("other conversation") });
    const second = store.create({ contextId: "ctx-a", userMessage: userMessage("two") });

    expect(store.listByContext("ctx-a").map((t) => t.id)).toEqual([first.id, second.id]);
    expect(store.listByContext("ctx-b")).toHaveLength(1);
  });

  it("is empty for a context nothing has been stored under", () => {
    expect(new TaskStore().listByContext("never-seen")).toEqual([]);
  });

  it("leaves out tasks that have expired", () => {
    let clockValue = 0;
    const store = new TaskStore({ ttlMs: 100, activeGraceMs: 1, clock: () => clockValue });
    const old = store.create({ contextId: "ctx", userMessage: userMessage("old") });
    store.setStatus(old.id, "completed");
    clockValue += 1_000;
    const fresh = store.create({ contextId: "ctx", userMessage: userMessage("fresh") });

    expect(store.listByContext("ctx").map((t) => t.id)).toEqual([fresh.id]);
  });

  it("groups every task created without a contextId under its own", () => {
    const store = new TaskStore();
    const a = store.create({ userMessage: userMessage() });
    const b = store.create({ userMessage: userMessage() });
    expect(a.contextId).not.toBe(b.contextId);
    expect(store.listByContext(a.contextId).map((t) => t.id)).toEqual([a.id]);
  });
});

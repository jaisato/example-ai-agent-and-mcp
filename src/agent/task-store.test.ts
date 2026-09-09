import { afterEach, describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canTransition,
  InMemoryTaskStore,
  InvalidTaskTransition,
  TERMINAL_STATES,
  UnknownTask,
  type TaskStore,
  type TaskStoreOptions,
} from "./task-store.js";
import { SqliteTaskStore } from "./sqlite-task-store.js";
import type { Message } from "../shared/types.js";

function userMessage(text = "hi"): Message {
  return { messageId: "m1", role: "user", parts: [{ kind: "text", text }] };
}

/** Opens a store of one backend with the retention options a test needs. */
type OpenStore = (opts?: TaskStoreOptions) => TaskStore;

const opened: TaskStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function track<T extends TaskStore>(store: T): T {
  opened.push(store);
  return store;
}

function openSqlite(opts: TaskStoreOptions = {}): SqliteTaskStore {
  const dir = mkdtempSync(join(tmpdir(), "a2a-tasks-"));
  tempDirs.push(dir);
  return track(new SqliteTaskStore({ ...opts, path: join(dir, "tasks.sqlite") }));
}

/**
 * The store contract, run against every backend.
 *
 * Persistence is a deployment choice, not a behaviour change: a task created
 * against SQLite must move through the lifecycle, expire and be evicted exactly
 * as one in memory does. Running the same suite twice is what keeps that true -
 * a second implementation of retention rules this fiddly would otherwise drift
 * within a release.
 */
const BACKENDS: [string, OpenStore][] = [
  ["InMemoryTaskStore", (opts) => track(new InMemoryTaskStore(opts))],
  ["SqliteTaskStore", (opts) => openSqlite(opts)],
];

for (const [name, open] of BACKENDS) {
  describe(name, () => {
    contract(open);
  });
}

function contract(open: OpenStore) {
  describe("create", () => {
    it("starts a task in the submitted state with the user message in history", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      expect(task.kind).toBe("task");
      expect(task.status.state).toBe("submitted");
      expect(task.history).toHaveLength(1);
      expect(task.history[0]?.taskId).toBe(task.id);
      expect(task.history[0]?.contextId).toBe(task.contextId);
    });

    it("generates a contextId when none is provided", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      expect(task.contextId).toBeTruthy();
    });

    it("reuses a provided contextId", () => {
      const store = open();
      const task = store.create({ contextId: "ctx-123", userMessage: userMessage() });
      expect(task.contextId).toBe("ctx-123");
    });
  });

  describe(" lifecycle", () => {
    it("transitions status and records a status message", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, "working");
      expect(store.get(task.id)?.status.state).toBe("working");

      const errMsg = userMessage("boom");
      const failed = store.setStatus(task.id, "failed", errMsg);
      expect(failed.status.state).toBe("failed");
      expect(failed.status.message).toEqual(errMsg);
    });

    it("appends messages in order and stamps task/context ids", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      store.appendMessage(task.id, { messageId: "a1", role: "agent", parts: [] });
      const history = store.get(task.id)!.history;
      expect(history).toHaveLength(2);
      expect(history[1]?.role).toBe("agent");
      expect(history[1]?.taskId).toBe(task.id);
      expect(history[1]?.contextId).toBe(task.contextId);
    });

    it("sets artifacts", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      store.setArtifacts(task.id, [{ artifactId: "art1", parts: [] }]);
      expect(store.get(task.id)?.artifacts).toHaveLength(1);
    });

    it("records an answer as one change", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, "working");

      const done = store.complete(
        task.id,
        { messageId: "a1", role: "agent", parts: [{ kind: "text", text: "the answer" }] },
        [{ artifactId: "art1", parts: [] }],
      );

      expect(done.status.state).toBe("completed");
      const stored = store.get(task.id)!;
      expect(stored.status.state).toBe("completed");
      expect(stored.history).toHaveLength(2);
      expect(stored.history[1]?.taskId).toBe(task.id);
      expect(stored.artifacts).toHaveLength(1);
    });

    /**
     * A refused transition writes nothing. Applied first, the answer would sit
     * in a task that never reached `completed` - and the caller, seeing the
     * write throw, marks it `failed`: one task carrying both the failure the
     * client is shown and an answer every later turn of the conversation
     * replays.
     */
    it("leaves nothing behind when the completion is refused", () => {
      const store = open();
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, "working");
      store.cancel(task.id);

      expect(() =>
        store.complete(task.id, { messageId: "a1", role: "agent", parts: [] }, [
          { artifactId: "art1", parts: [] },
        ]),
      ).toThrow(InvalidTaskTransition);

      const stored = store.get(task.id)!;
      expect(stored.status.state).toBe("canceled");
      expect(stored.history).toHaveLength(1);
      expect(stored.artifacts ?? []).toHaveLength(0);
    });
  });

  describe(" retention", () => {
    it("evicts the oldest task once maxTasks is exceeded", () => {
      const store = open({ maxTasks: 3 });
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
      const store = open({ ttlMs: 500, clock: () => clockValue });
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, "completed");
      expect(store.get(task.id)).toBeDefined();

      clockValue += 501;
      expect(store.get(task.id)).toBeUndefined();
    });

    it("drops expired tasks when a new one is created, so the map does not grow", () => {
      let clockValue = 0;
      const store = open({ ttlMs: 100, clock: () => clockValue });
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
      const store = open({ ttlMs: 100, clock: () => clockValue });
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
      const store = open({ ttlMs: 100, clock: () => clockValue });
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
      const store = open({ maxTasks: 2, ttlMs: 0 });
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
      const store = open({ maxTasks: 1, ttlMs: 0 });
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
      const store = open({ maxTasks: 1, ttlMs: 0 });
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
      const store = open({ maxTasks: 1, ttlMs: 0 });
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
      const store = open({ ttlMs: 100, clock: () => clockValue });
      const task = store.create({ userMessage: userMessage() });
      store.setStatus(task.id, "working");

      clockValue += 1_000;
      // Polling tasks/get must not delete the task the executor is still using.
      expect(store.get(task.id)?.status.state).toBe("working");
    });

    it("expires a task once it finishes, even if it was protected while working", () => {
      let clockValue = 0;
      const store = open({ ttlMs: 100, clock: () => clockValue });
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
      const store = open({ ttlMs: 500, clock: () => clockValue });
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
      const store = open({ maxTasks: 0, ttlMs: 0 });
      const first = store.create({ userMessage: userMessage() });
      for (let i = 0; i < 5; i++) store.create({ userMessage: userMessage() });
      expect(store.size).toBe(6);
      expect(store.get(first.id)).toBeDefined();
    });

    it("retains everything when the ttl is disabled", () => {
      let clockValue = 0;
      const store = open({ ttlMs: 0, clock: () => clockValue });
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
      const store = open({ ttlMs: 100, activeGraceMs: 1_000, clock: () => clockValue });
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
      const store = open({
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

  describe(" activeGraceMs 0", () => {
    /**
     * `0` used to remove the in-flight exemption altogether - the opposite of
     * the other `0`s in the options, which disable a limit - so a documented
     * setting made every sweep evict the very task a request was working on.
     */
    it("never evicts an unfinished task, however old, when the grace period is 0", () => {
      let clockValue = 0;
      const store = open({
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
      const store = open({ ttlMs: 100, activeGraceMs: 0, clock: () => clockValue });
      const done = store.create({ userMessage: userMessage() });
      store.setStatus(done.id, "completed");

      clockValue += 1_000;

      expect(store.get(done.id)).toBeUndefined();
    });
  });

  describe(" state machine", () => {
    const start = (store: TaskStore) => store.create({ userMessage: userMessage() });

    it("walks the happy path submitted → working → completed", () => {
      const store = open();
      const task = start(store);
      expect(store.setStatus(task.id, "working").status.state).toBe("working");
      expect(store.setStatus(task.id, "completed").status.state).toBe("completed");
    });

    it("lets a task end straight from submitted, and be canceled or fail from working", () => {
      const store = open();
      for (const end of ["completed", "failed", "canceled"] as const) {
        const fromSubmitted = start(store);
        expect(store.setStatus(fromSubmitted.id, end).status.state).toBe(end);

        const fromWorking = start(store);
        store.setStatus(fromWorking.id, "working");
        expect(store.setStatus(fromWorking.id, end).status.state).toBe(end);
      }
    });

    it("represents input-required and resumes work from it", () => {
      const store = open();
      const task = start(store);
      store.setStatus(task.id, "working");
      expect(store.setStatus(task.id, "input-required").status.state).toBe("input-required");
      expect(store.setStatus(task.id, "working").status.state).toBe("working");
      store.setStatus(task.id, "input-required");
      expect(store.setStatus(task.id, "canceled").status.state).toBe("canceled");
    });

    it("refuses to leave a terminal state", () => {
      const store = open();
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
      const store = open();
      const task = start(store);
      expect(() => store.setStatus(task.id, "submitted")).toThrow(InvalidTaskTransition);
      store.setStatus(task.id, "working");
      expect(() => store.setStatus(task.id, "working")).toThrow(
        /cannot go from working to working/,
      );
      expect(() => store.setStatus(task.id, "submitted")).toThrow(InvalidTaskTransition);
      expect(canTransition("working", "submitted")).toBe(false);
    });

    it("names the task and both states in the error", () => {
      const store = open();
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

  describe(" lookups", () => {
    it("returns undefined for an unknown task", () => {
      expect(open().get("nope")).toBeUndefined();
    });

    it("throws when mutating an unknown task", () => {
      const store = open();
      expect(() => store.setStatus("nope", "working")).toThrow(/Unknown task/);
      expect(() => store.appendMessage("nope", userMessage())).toThrow(/Unknown task/);
      expect(() => store.setArtifacts("nope", [])).toThrow(/Unknown task/);
    });
  });

  describe("cancel", () => {
    it("cancels a submitted or working task and records why", () => {
      for (const state of ["submitted", "working"] as const) {
        const store = open();
        const task = store.create({ userMessage: userMessage() });
        if (state === "working") store.setStatus(task.id, "working");

        const message: Message = {
          messageId: "c",
          role: "agent",
          parts: [{ kind: "text", text: "The request was canceled." }],
        };
        const canceled = store.cancel(task.id, message);

        expect(canceled.status.state).toBe("canceled");
        expect(canceled.status.message).toEqual(message);
        expect(store.get(task.id)?.status.state).toBe("canceled");
      }
    });

    it("refuses a task that already finished, naming the state it is in", () => {
      const store = open();
      for (const state of ["completed", "failed", "canceled"] as const) {
        const task = store.create({ userMessage: userMessage() });
        store.setStatus(task.id, state);
        expect(() => store.cancel(task.id)).toThrow(InvalidTaskTransition);
        expect(() => store.cancel(task.id)).toThrow(new RegExp(`from ${state} to canceled`));
      }
    });

    it("tells an unknown task apart from one that cannot be canceled", () => {
      const store = open();
      expect(() => store.cancel("nope")).toThrow(UnknownTask);
      // An expired task is unknown, not uncancelable: `get` no longer finds it.
      let clockValue = 0;
      const expiring = open({ ttlMs: 10, activeGraceMs: 1, clock: () => clockValue });
      const task = expiring.create({ userMessage: userMessage() });
      expiring.setStatus(task.id, "completed");
      clockValue += 1_000;
      expect(() => expiring.cancel(task.id)).toThrow(UnknownTask);
    });
  });

  describe("listByContext", () => {
    it("returns the tasks of one conversation, oldest first", () => {
      const store = open();
      const first = store.create({ contextId: "ctx-a", userMessage: userMessage("one") });
      store.create({ contextId: "ctx-b", userMessage: userMessage("other conversation") });
      const second = store.create({ contextId: "ctx-a", userMessage: userMessage("two") });

      expect(store.listByContext("ctx-a").map((entry) => entry.task.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect(store.listByContext("ctx-b")).toHaveLength(1);
    });

    it("is empty for a context nothing has been stored under", () => {
      expect(open().listByContext("never-seen")).toEqual([]);
    });

    it("leaves out tasks that have expired", () => {
      let clockValue = 0;
      const store = open({ ttlMs: 100, activeGraceMs: 1, clock: () => clockValue });
      const old = store.create({ contextId: "ctx", userMessage: userMessage("old") });
      store.setStatus(old.id, "completed");
      clockValue += 1_000;
      const fresh = store.create({ contextId: "ctx", userMessage: userMessage("fresh") });

      expect(store.listByContext("ctx").map((entry) => entry.task.id)).toEqual([fresh.id]);
    });

    it("groups every task created without a contextId under its own", () => {
      const store = open();
      const a = store.create({ userMessage: userMessage() });
      const b = store.create({ userMessage: userMessage() });
      expect(a.contextId).not.toBe(b.contextId);
      expect(store.listByContext(a.contextId).map((entry) => entry.task.id)).toEqual([a.id]);
    });
  });
}

describe("SqliteTaskStore persistence", () => {
  function reopenable() {
    const dir = mkdtempSync(join(tmpdir(), "a2a-tasks-"));
    tempDirs.push(dir);
    const path = join(dir, "nested", "tasks.sqlite");
    return {
      path,
      open: (opts: TaskStoreOptions = {}) => track(new SqliteTaskStore({ ...opts, path })),
    };
  }

  it("still holds the task after the process that wrote it is gone", () => {
    const { open } = reopenable();
    const first = open();
    const task = first.create({ contextId: "ctx", userMessage: userMessage("remember me") });
    first.setStatus(task.id, "working");
    first.appendMessage(task.id, { messageId: "a", role: "agent", parts: [] });
    first.setArtifacts(task.id, [{ artifactId: "art", parts: [] }]);
    first.setStatus(task.id, "completed");
    first.close();

    const reopened = open();
    const stored = reopened.get(task.id);
    expect(stored?.status.state).toBe("completed");
    expect(stored?.history).toHaveLength(2);
    expect(stored?.artifacts).toHaveLength(1);
    expect(reopened.listByContext("ctx").map((entry) => entry.task.id)).toEqual([task.id]);
  });

  it("creates the file and the directory holding it", () => {
    const { path, open } = reopenable();
    expect(existsSync(path)).toBe(false);
    open();
    expect(existsSync(path)).toBe(true);
  });

  it("migrates once and is happy to reopen an up-to-date file", () => {
    const { open } = reopenable();
    const first = open();
    expect(first.schemaVersion).toBe(1);
    first.create({ userMessage: userMessage() });
    first.close();

    const second = open();
    expect(second.schemaVersion).toBe(1);
    expect(second.size).toBe(1);
  });

  it("runs in WAL mode so a read does not block the writer", () => {
    expect(openSqlite().journalMode).toBe("wal");
  });

  /**
   * A crash leaves rows in `submitted` or `working` with no executor and no
   * run-registry entry, so nothing can ever move them again: `tasks/get`
   * reported work in progress that was not in progress, and an active task is
   * protected from the retention sweep - so it said so for the whole grace
   * period, and for ever with activeGraceMs 0.
   */
  it("fails the tasks the process that stopped was still running", () => {
    const { open } = reopenable();
    const first = open();
    const submitted = first.create({ userMessage: userMessage("never started") });
    const working = first.create({ userMessage: userMessage("half done") });
    first.setStatus(working.id, "working");
    const finished = first.create({ userMessage: userMessage("done") });
    first.setStatus(finished.id, "working");
    first.setStatus(finished.id, "completed");
    first.close();

    const reopened = open({ activeGraceMs: 0 });

    expect(reopened.get(submitted.id)?.status.state).toBe("failed");
    expect(reopened.get(working.id)?.status.state).toBe("failed");
    expect(reopened.get(working.id)?.status.message?.parts[0]).toMatchObject({
      kind: "text",
      text: expect.stringContaining("stopped before this task finished"),
    });
    // A task that had already settled is left exactly as it was.
    expect(reopened.get(finished.id)?.status.state).toBe("completed");
  });

  /** Failed is terminal, so the recovered task is evictable like any other. */
  it("lets the recovered task be swept once its ttl passes", () => {
    const { open } = reopenable();
    const clock = { now: 1_000 };
    const first = open({ clock: () => clock.now });
    const task = first.create({ userMessage: userMessage("orphan") });
    first.setStatus(task.id, "working");
    first.close();

    const reopened = open({ ttlMs: 100, clock: () => clock.now });
    expect(reopened.get(task.id)?.status.state).toBe("failed");

    clock.now = 1_000_000;
    expect(reopened.get(task.id)).toBeUndefined();
  });

  /**
   * Retention is what the process was started with, not what the file was last
   * written under. Sweeping only on create() and on a terminal transition, a
   * store reopened with a smaller A2A_MAX_TASKS went on serving every row above
   * the new limit until somebody happened to send a message - and with the TTL
   * off, which is the documented way to keep tasks indefinitely, nothing ever
   * came to reclaim them.
   */
  it("applies the retention it was opened with, before anything is asked of it", () => {
    const { open } = reopenable();
    const first = open({ maxTasks: 10, ttlMs: 0 });
    const ids = [1, 2, 3, 4].map((n) => {
      const task = first.create({ userMessage: userMessage(`note ${n}`) });
      first.setStatus(task.id, "working");
      first.setStatus(task.id, "completed");
      return task.id;
    });
    first.close();

    const reopened = open({ maxTasks: 2, ttlMs: 0 });

    expect(reopened.size).toBe(2);
    // The oldest go first, as they do in every other sweep.
    expect(ids.map((id) => reopened.get(id) !== undefined)).toEqual([false, false, true, true]);
  });

  /** And the same for a TTL the rows were already outside of. */
  it("drops what the ttl it was opened with had already expired", () => {
    const { open } = reopenable();
    const clock = { now: 1_000 };
    const first = open({ ttlMs: 0, clock: () => clock.now });
    const task = first.create({ userMessage: userMessage("old") });
    first.setStatus(task.id, "working");
    first.setStatus(task.id, "completed");
    first.close();

    clock.now = 1_000_000;
    const reopened = open({ ttlMs: 100, clock: () => clock.now });

    expect(reopened.size).toBe(0);
  });

  it("keeps every conversation's tasks apart across a reopen", () => {
    const { open } = reopenable();
    const first = open();
    first.create({ contextId: "a", userMessage: userMessage("one") });
    first.create({ contextId: "b", userMessage: userMessage("two") });
    first.close();

    const second = open();
    expect(second.listByContext("a")).toHaveLength(1);
    expect(second.listByContext("b")).toHaveLength(1);
    expect(second.listByContext("c")).toEqual([]);
  });
});

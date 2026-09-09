import { randomUUID } from "node:crypto";
import type { Artifact, Message, Task, TaskState } from "../shared/types.js";

/**
 * States in which a task is still being processed by an in-flight request.
 *
 * `handleMessageSend` creates a task, awaits the executor, and then writes the
 * result back by id; if retention removed it in between, that write throws
 * `Unknown task` — and so does the `setStatus` in the catch block that tries to
 * record the failure, so the second throw escapes and the caller receives an
 * internal error instead of the answer that had already been computed. Tasks in
 * these states are therefore exempt from eviction.
 */
const ACTIVE_STATES: ReadonlySet<TaskState> = new Set<TaskState>(["submitted", "working"]);

/**
 * Legal transitions of the A2A task lifecycle as this agent drives it.
 *
 *   submitted ──► working ──► completed | failed | canceled
 *       │            │
 *       │            └──► input-required ──► working | completed | failed | canceled
 *       └──► completed | failed | canceled      (a task can end before it starts)
 *
 * Terminal states have no exits. `setStatus` rejects anything else, so a bug
 * - or a late `tasks/cancel` racing a completion - cannot resurrect a finished
 * task or record a state the history does not explain.
 */
const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  submitted: ["working", "completed", "failed", "canceled"],
  working: ["completed", "failed", "canceled", "input-required"],
  "input-required": ["working", "completed", "failed", "canceled"],
  completed: [],
  failed: [],
  canceled: [],
};

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "completed",
  "failed",
  "canceled",
]);

/** Free-form annotations stored with a task, e.g. the request that created it. */
export type TaskMetadata = Record<string, unknown>;

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Whether a task in this state is still being processed by a request. */
export function isActiveState(state: TaskState): boolean {
  return ACTIVE_STATES.has(state);
}

/**
 * Retention policy, as two pure predicates.
 *
 * They live here rather than inside a store so that every implementation -
 * in-memory today, SQLite next to it - answers "may I drop this task?" the same
 * way. The alternative is two copies of a rule whose whole point is that a task
 * being worked on right now must survive it.
 */
export function isExpiredAt(createdAt: number, now: number, ttlMs: number): boolean {
  if (ttlMs <= 0) return false;
  return now - createdAt > ttlMs;
}

export function isProtectedAt(
  state: TaskState,
  createdAt: number,
  now: number,
  activeGraceMs: number,
): boolean {
  if (!isActiveState(state)) return false;
  if (activeGraceMs <= 0) return true;
  return now - createdAt <= activeGraceMs;
}

/** Thrown by `setStatus` for a transition the lifecycle does not allow. */
export class InvalidTaskTransition extends Error {
  constructor(
    readonly taskId: string,
    readonly from: TaskState,
    readonly to: TaskState,
  ) {
    super(`Task ${taskId} cannot go from ${from} to ${to}`);
    this.name = "InvalidTaskTransition";
  }
}

/** Thrown when a task id names nothing the store holds (or holds any more). */
export class UnknownTask extends Error {
  constructor(readonly taskId: string) {
    super(`Unknown task ${taskId}`);
    this.name = "UnknownTask";
  }
}

/**
 * How long an unfinished task keeps that exemption.
 *
 * The exemption is bounded by default. `executor.run()` has a deadline of its
 * own (A2A_EXECUTOR_TIMEOUT_MS), so a hung upstream call fails the task rather
 * than leaving it in `working`; this grace period is the second line of
 * defence for the case where that deadline is disabled or something else keeps
 * a task unfinished. Past this age an unfinished task is treated as abandoned
 * and becomes evictable like any other. `0` removes the bound: an unfinished
 * task is then never evicted - see `isProtected`.
 *
 * Eviction is lazy: it runs on `create()`, on a terminal `setStatus()` and on
 * `get()`, never on a timer. So the bound is "at most max(ttlMs, activeGraceMs)
 * worth of tasks as of the last store operation", not a wall-clock guarantee —
 * an idle process holds whatever it held when the last request finished, until
 * the next one arrives. That residue is at most peak concurrency, and every
 * task in it belongs to an HTTP request that is itself still open and holding
 * more memory than the task record; a sweep timer would not release that. A
 * store that must reclaim while idle wants the Redis/database backing the
 * README already recommends, where expiry is the store's job.
 */
const DEFAULT_ACTIVE_GRACE_MS = 60 * 60 * 1000; // 1 hour

/** Tasks kept before the oldest is dropped. */
const DEFAULT_MAX_TASKS = 1000;
/** How long a task stays retrievable via `tasks/get`, in milliseconds. */
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

export interface TaskStoreOptions {
  /**
   * Maximum number of tasks retained; oldest are evicted first. Default 1000.
   * `0` disables the cap — matching `ttlMs`, and avoiding the reading where a
   * cap of zero would evict every task the instant it was created.
   */
  maxTasks?: number;
  /** Age after which a task is dropped, in ms. Default 1 hour. `0` disables. */
  ttlMs?: number;
  /**
   * How long an unfinished task is exempt from eviction, in ms. Default 1 hour.
   * `0` means the exemption never lapses: an unfinished task is never evicted.
   * See DEFAULT_ACTIVE_GRACE_MS.
   */
  activeGraceMs?: number;
  /** Injectable clock, for tests. Defaults to `Date.now`. */
  clock?: () => number;
}

/**
 * What the A2A layer needs of a task store, and all it may assume.
 *
 * The server talks to this rather than to a class, so the same request handlers
 * drive the in-memory store, the SQLite one, or anything else added later
 * (Redis, Postgres). Two rules every implementation owes the caller:
 *
 *   - the lifecycle is the one `canTransition` describes, so an illegal move
 *     raises InvalidTaskTransition and an id nothing holds raises UnknownTask;
 *   - retention never drops a task that is still being worked on, within the
 *     bounds of `isProtectedAt`.
 *
 * A returned `Task` is a value, not a live handle: read it, do not keep it and
 * expect later writes to show up in it. The in-memory store happens to hand
 * back its own object, a persistent one hands back a fresh copy, and code that
 * relied on the difference would work on one and not the other.
 */
/**
 * A task as one exchange of a conversation: the task, and when it was asked.
 *
 * `Task.status.timestamp` says when a task last spoke; nothing on the wire
 * says when it was created, and the store is what knows. `buildHistory` needs
 * both to tell a reply to an answer from a question asked alongside it.
 */
export interface ConversationTask {
  task: Task;
  /** Milliseconds since the epoch, on the store's clock. */
  askedAt: number;
}

export interface TaskStore {
  create(opts: { contextId?: string; userMessage: Message; metadata?: TaskMetadata }): Task;
  get(id: string): Task | undefined;
  /** Every task of one conversation, oldest first, expired ones dropped, with when each was asked. */
  listByContext(contextId: string): ConversationTask[];
  setStatus(id: string, state: TaskState, statusMessage?: Message): Task;
  /** Moves a task to `canceled`; only `submitted` and `working` allow it. */
  cancel(id: string, statusMessage?: Message): Task;
  appendMessage(id: string, message: Message): Task;
  setArtifacts(id: string, artifacts: Artifact[]): Task;
  /**
   * Records an answer as one change: the agent's message, the artifacts it
   * produced and the move to `completed`.
   *
   * One operation rather than three calls, because a store that can fail
   * mid-way must not leave the answer half-written. Split, a persistent store
   * that accepted the history entry and then refused the artifacts left a task
   * still `working` with the answer already in it - and the caller, seeing the
   * write fail, marked it `failed`. That task then carried both: the failure
   * the client is shown, and the answer `buildHistory` replays into every
   * later turn of the conversation.
   */
  complete(id: string, message: Message, artifacts: Artifact[]): Task;
  /** Tasks currently retained. Exposed for tests and metrics. */
  readonly size: number;
  /** Releases whatever the store holds open. A no-op for the in-memory one. */
  close(): void;
}

/**
 * In-memory task store: the default, and the right one for a single replica
 * that can afford to lose tasks on restart. `SqliteTaskStore` is the
 * alternative when they must survive one (A2A_TASK_STORE=sqlite).
 *
 * Retention is bounded. The map previously only ever grew: every `message/send`
 * inserted a task and nothing removed it, so an agent left running accumulated
 * every task it had ever served — each holding its full message history and
 * artifacts, which include the whole model answer and every tool result. That is
 * a memory leak on any long-lived process, and a cheap way for a caller to
 * exhaust the heap on an exposed one. Tasks now expire after `ttlMs` and the
 * oldest are dropped once `maxTasks` is reached.
 *
 * Neither rule removes a task that is still being executed, so retention
 * reclaims finished work without breaking in-flight requests. That exemption is
 * itself bounded by `activeGraceMs`, so a task that never reaches a terminal
 * state cannot pin memory for ever — see ACTIVE_STATES and
 * DEFAULT_ACTIVE_GRACE_MS.
 */
export class InMemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, Task>();
  /** Insertion time per task id, used for TTL expiry. */
  private readonly createdAt = new Map<string, number>();
  private readonly maxTasks: number;
  private readonly ttlMs: number;
  private readonly activeGraceMs: number;
  private readonly clock: () => number;

  constructor(opts: TaskStoreOptions = {}) {
    this.maxTasks = opts.maxTasks ?? DEFAULT_MAX_TASKS;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.activeGraceMs = opts.activeGraceMs ?? DEFAULT_ACTIVE_GRACE_MS;
    this.clock = opts.clock ?? Date.now;
  }

  create(opts: { contextId?: string; userMessage: Message; metadata?: TaskMetadata }): Task {
    this.evictExpired();

    const id = randomUUID();
    const contextId = opts.contextId ?? randomUUID();
    const task: Task = {
      kind: "task",
      id,
      contextId,
      status: { state: "submitted", timestamp: now() },
      history: [{ ...opts.userMessage, taskId: id, contextId }],
      artifacts: [],
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
    this.tasks.set(id, task);
    this.createdAt.set(id, this.clock());

    this.enforceSizeCap();

    return task;
  }

  get(id: string): Task | undefined {
    const task = this.tasks.get(id);
    if (!task) return undefined;

    // An expired task is dropped on read — unless it is still executing, in
    // which case polling `tasks/get` past the TTL would delete the task out
    // from under the request that is still working on it. A caller asking about
    // a running task should be told it is running, not that it never existed.
    if (this.isExpired(id) && !this.isProtected(id, task)) {
      this.delete(id);
      return undefined;
    }

    return task;
  }

  /**
   * Moves a task along the lifecycle. Throws InvalidTaskTransition for a move
   * the state machine does not allow - including any move out of a terminal
   * state and a move to the state the task is already in.
   */
  setStatus(id: string, state: TaskState, statusMessage?: Message): Task {
    const task = this.expect(id);
    if (!canTransition(task.status.state, state)) {
      throw new InvalidTaskTransition(id, task.status.state, state);
    }
    task.status = { state, timestamp: now(), message: statusMessage };

    // Reaching a terminal state is the moment a task becomes evictable, so the
    // cap is re-applied here as well as on insert. Otherwise a burst of
    // concurrent requests that overshot the cap while every task was in flight
    // stayed overshot until the next `create()` — and if traffic stopped, for
    // good, leaving the map as large as peak concurrency with nothing to
    // reclaim it.
    if (!isActiveState(state)) {
      this.enforceSizeCap();
    }

    return task;
  }

  /**
   * Every task of one conversation, oldest first, expired ones dropped.
   *
   * A2A groups turns by `contextId`: each message creates its own task, and the
   * conversation is the tasks that share the id. This is what lets a later
   * message see the earlier ones (see `history.ts`). A linear scan is right for
   * a store bounded at `maxTasks` and held in a Map; the SQLite one indexes the
   * column instead.
   */
  listByContext(contextId: string): ConversationTask[] {
    const out: ConversationTask[] = [];
    // A copy of the keys: `get` evicts expired tasks as it reads them.
    for (const id of [...this.tasks.keys()]) {
      const task = this.get(id);
      if (task && task.contextId === contextId) {
        out.push({ task, askedAt: this.createdAt.get(id) ?? 0 });
      }
    }
    return out;
  }

  /**
   * Moves a task to `canceled`, which only `submitted` and `working` allow.
   *
   * The state machine is the single source of truth for "cancelable", so a
   * finished task raises InvalidTaskTransition here rather than being silently
   * re-marked - the caller turns that into A2A's "task not cancelable". This
   * only records the decision; stopping the work that is running for the task
   * is the caller's job (see RunRegistry), and the two are deliberately
   * separate: a task can be canceled in a replica that is not the one running
   * it, and a run can be aborted for reasons that are not a cancellation.
   */
  cancel(id: string, statusMessage?: Message): Task {
    if (!this.get(id)) throw new UnknownTask(id);
    return this.setStatus(id, "canceled", statusMessage);
  }

  appendMessage(id: string, message: Message): Task {
    const task = this.expect(id);
    task.history.push({ ...message, taskId: id, contextId: task.contextId });
    return task;
  }

  setArtifacts(id: string, artifacts: Artifact[]): Task {
    const task = this.expect(id);
    task.artifacts = artifacts;
    return task;
  }

  complete(id: string, message: Message, artifacts: Artifact[]): Task {
    const task = this.expect(id);
    // Before anything is written: a refused transition must not leave the
    // answer in a task that never reached `completed`.
    if (!canTransition(task.status.state, "completed")) {
      throw new InvalidTaskTransition(id, task.status.state, "completed");
    }

    task.history.push({ ...message, taskId: id, contextId: task.contextId });
    task.artifacts = artifacts;

    return this.setStatus(id, "completed");
  }

  /** Number of tasks currently retained. Exposed for tests and metrics. */
  get size(): number {
    return this.tasks.size;
  }

  /** Nothing to release: the store is a Map. Here to satisfy the interface. */
  close(): void {}

  /**
   * Mutations deliberately ignore the TTL: a task being worked on right now must
   * not vanish mid-flight just because it outlived the retention window. The
   * eviction paths protect active tasks too, so this should never be reachable
   * for one — it stays as a guard rather than a load-bearing rule.
   */
  private expect(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new UnknownTask(id);
    return t;
  }

  /**
   * Drops the oldest evictable tasks until the store is back inside `maxTasks`.
   *
   * Stops early when everything retained is still executing: going over the cap
   * is the lesser problem, because dropping a live task makes its request fail
   * with an internal error instead of returning the answer it has already
   * computed. The overshoot is bounded by how many requests can be in flight at
   * once, and is reclaimed as those tasks finish.
   */
  private enforceSizeCap(): void {
    while (this.maxTasks > 0 && this.tasks.size > this.maxTasks) {
      const victim = this.oldestEvictable();
      if (victim === undefined) break;
      this.delete(victim);
    }
  }

  /**
   * Whether a task must survive eviction: it is still being executed, and has
   * not yet outlived the grace period that bounds that exemption.
   *
   * `activeGraceMs: 0` used to mean "no exemption at all", the opposite of
   * every other `0` in this store's options, which disable a limit. With the
   * cap or the ttl reached, an in-flight task was swept mid-run and the write
   * of its own result threw. `0` now means the exemption has no time bound.
   */
  private isProtected(id: string, task: Task): boolean {
    const created = this.createdAt.get(id);
    if (created === undefined) return false;
    return isProtectedAt(task.status.state, created, this.clock(), this.activeGraceMs);
  }

  private isExpired(id: string): boolean {
    const created = this.createdAt.get(id);
    if (created === undefined) return false;
    return isExpiredAt(created, this.clock(), this.ttlMs);
  }

  private delete(id: string): void {
    this.tasks.delete(id);
    this.createdAt.delete(id);
  }

  /**
   * Drops everything past its TTL, except tasks still being executed.
   * Insertion order means the scan can stop at the first task still inside the
   * window, so this stays O(evicted) rather than O(retained) on the common path.
   */
  private evictExpired(): void {
    if (this.ttlMs <= 0) return;
    const cutoff = this.clock() - this.ttlMs;
    for (const [id, created] of this.createdAt) {
      // `>=`, to match isExpired()'s `age > ttlMs`. With `>` a task whose age
      // was exactly ttlMs survived a `get()` but was deleted by this sweep, so
      // whether it was still readable at the boundary depended on whether
      // another request happened to arrive.
      if (created >= cutoff) break;
      const task = this.tasks.get(id);
      if (task && this.isProtected(id, task)) continue;
      this.delete(id);
    }
  }

  /**
   * The oldest task that is not currently being executed, or undefined when
   * every retained task is still in flight. Insertion order makes the first
   * match the oldest.
   */
  private oldestEvictable(): string | undefined {
    for (const [id, task] of this.tasks) {
      if (!this.isProtected(id, task)) return id;
    }
    return undefined;
  }
}

function now(): string {
  return new Date().toISOString();
}

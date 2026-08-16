import { randomUUID } from "node:crypto";
import type { Artifact, Message, Task, TaskState } from "../shared/types.js";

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
  /** Injectable clock, for tests. Defaults to `Date.now`. */
  clock?: () => number;
}

/**
 * In-memory task store. Real deployments would back this with Redis or a
 * database so that long-running tasks survive restarts and can be resumed.
 *
 * Retention is bounded. The map previously only ever grew: every `message/send`
 * inserted a task and nothing removed it, so an agent left running accumulated
 * every task it had ever served — each holding its full message history and
 * artifacts, which include the whole model answer and every tool result. That is
 * a memory leak on any long-lived process, and a cheap way for a caller to
 * exhaust the heap on an exposed one. Tasks now expire after `ttlMs` and the
 * oldest are dropped once `maxTasks` is reached.
 */
export class TaskStore {
  private readonly tasks = new Map<string, Task>();
  /** Insertion time per task id, used for TTL expiry. */
  private readonly createdAt = new Map<string, number>();
  private readonly maxTasks: number;
  private readonly ttlMs: number;
  private readonly clock: () => number;

  constructor(opts: TaskStoreOptions = {}) {
    this.maxTasks = opts.maxTasks ?? DEFAULT_MAX_TASKS;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.clock = opts.clock ?? Date.now;
  }

  create(opts: { contextId?: string; userMessage: Message }): Task {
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
    };
    this.tasks.set(id, task);
    this.createdAt.set(id, this.clock());

    // A Map iterates in insertion order, so the first key is the oldest task.
    while (this.maxTasks > 0 && this.tasks.size > this.maxTasks) {
      const oldest = this.tasks.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }

    return task;
  }

  get(id: string): Task | undefined {
    if (this.isExpired(id)) {
      this.delete(id);
      return undefined;
    }
    return this.tasks.get(id);
  }

  setStatus(id: string, state: TaskState, statusMessage?: Message): Task {
    const task = this.expect(id);
    task.status = { state, timestamp: now(), message: statusMessage };
    return task;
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

  /** Number of tasks currently retained. Exposed for tests and metrics. */
  get size(): number {
    return this.tasks.size;
  }

  /**
   * Mutations deliberately ignore the TTL: a task being worked on right now must
   * not vanish mid-flight just because it outlived the retention window. Only
   * reads and inserts apply expiry.
   */
  private expect(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Unknown task ${id}`);
    return t;
  }

  private isExpired(id: string): boolean {
    if (this.ttlMs <= 0) return false;
    const created = this.createdAt.get(id);
    if (created === undefined) return false;
    return this.clock() - created > this.ttlMs;
  }

  private delete(id: string): void {
    this.tasks.delete(id);
    this.createdAt.delete(id);
  }

  /**
   * Drops everything past its TTL. Insertion order means the scan can stop at
   * the first task still inside the window, so this stays O(evicted) rather than
   * O(retained) on the common path.
   */
  private evictExpired(): void {
    if (this.ttlMs <= 0) return;
    const cutoff = this.clock() - this.ttlMs;
    for (const [id, created] of this.createdAt) {
      if (created > cutoff) break;
      this.delete(id);
    }
  }
}

function now(): string {
  return new Date().toISOString();
}

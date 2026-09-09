import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database, { type Database as Db, type Statement } from "better-sqlite3";
import type { Artifact, Message, Task, TaskState } from "../shared/types.js";
import {
  canTransition,
  InvalidTaskTransition,
  isActiveState,
  isExpiredAt,
  isProtectedAt,
  UnknownTask,
  type ConversationTask,
  type TaskMetadata,
  type TaskStore,
  type TaskStoreOptions,
} from "./task-store.js";

/** The schema this build expects; `migrate` brings an older file up to it. */
const SCHEMA_VERSION = 1;

export interface SqliteTaskStoreOptions extends TaskStoreOptions {
  /** The database file. `:memory:` keeps it in the process, for tests. */
  path: string;
}

/** One stored row. The Task itself travels as JSON; the columns are the index. */
interface Row {
  /** Insertion order. See the schema for why `created_at` cannot serve. */
  seq: number;
  id: string;
  context_id: string;
  state: string;
  created_at: number;
  document: string;
}

/**
 * A task store that survives a restart.
 *
 * Same contract and the same retention policy as the in-memory store - the
 * predicates in `task-store.ts` are shared, not reimplemented - with the
 * records in a single SQLite file instead of a Map. What that buys: a task
 * started before a deploy can still be read after it, `tasks/get` and
 * conversation history keep working across a crash, and the store no longer
 * has to be small enough for the heap.
 *
 * What it does *not* buy: a store several replicas can share. SQLite is one
 * file on one filesystem, and A2A_TASK_STORE is per process. Multiple replicas
 * want Postgres or Redis behind this same interface; the point of the
 * interface is that the request handlers do not change when they get one.
 *
 * Design notes:
 *
 *   - **The whole Task is one JSON column.** Only what is queried or indexed -
 *     id, context, state, creation time - is normalised. The Task shape is a
 *     protocol type that will keep growing; splitting it across columns would
 *     mean a migration per field for no gain, since nothing filters on parts,
 *     artifacts or timestamps.
 *   - **WAL.** A reader (a `tasks/get`) does not block the writer, and a write
 *     is one append rather than a rewrite of the page it touches. Both matter
 *     for a store written on every status change.
 *   - **`synchronous = NORMAL`.** With WAL this loses at most the last
 *     transactions in a machine-level crash, and costs an fsync per write
 *     rather than several. Task records are recoverable state, not money.
 *   - **Migration on open**, keyed on `PRAGMA user_version`: no separate
 *     migration step to forget before starting the agent.
 */
export class SqliteTaskStore implements TaskStore {
  private readonly db: Db;
  private readonly maxTasks: number;
  private readonly ttlMs: number;
  private readonly activeGraceMs: number;
  private readonly clock: () => number;
  private readonly stmts: {
    insert: Statement<[string, string, string, number, string]>;
    byId: Statement<[string], Row>;
    byContext: Statement<[string], Row>;
    update: Statement<[string, string, string]>;
    delete: Statement<[string]>;
    count: Statement<[], { n: number }>;
    oldest: Statement<[], Row>;
    active: Statement<[], Row>;
  };

  constructor(opts: SqliteTaskStoreOptions) {
    this.maxTasks = opts.maxTasks ?? DEFAULTS.maxTasks;
    this.ttlMs = opts.ttlMs ?? DEFAULTS.ttlMs;
    this.activeGraceMs = opts.activeGraceMs ?? DEFAULTS.activeGraceMs;
    this.clock = opts.clock ?? Date.now;

    if (opts.path !== ":memory:") mkdirSync(dirname(opts.path), { recursive: true });
    this.db = new Database(opts.path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    migrate(this.db);

    this.stmts = {
      insert: this.db.prepare(
        "INSERT INTO tasks (id, context_id, state, created_at, document) VALUES (?, ?, ?, ?, ?)",
      ),
      byId: this.db.prepare("SELECT * FROM tasks WHERE id = ?"),
      byContext: this.db.prepare("SELECT * FROM tasks WHERE context_id = ? ORDER BY seq"),
      update: this.db.prepare("UPDATE tasks SET state = ?, document = ? WHERE id = ?"),
      delete: this.db.prepare("DELETE FROM tasks WHERE id = ?"),
      count: this.db.prepare("SELECT COUNT(*) AS n FROM tasks"),
      // Oldest first, and iterated rather than materialised: both sweeps stop
      // as soon as they have what they need.
      oldest: this.db.prepare("SELECT * FROM tasks ORDER BY seq"),
      active: this.db.prepare("SELECT * FROM tasks WHERE state IN ('submitted', 'working')"),
    };

    this.failOrphanedTasks();

    // Retention is what this process was configured with, not what the file
    // was last written under. Sweeping only on create() and on a terminal
    // transition meant reopening a store with a smaller A2A_MAX_TASKS - or
    // with a TTL the rows already sit outside of - kept serving every row
    // above the new limit until somebody happened to send a message, and kept
    // serving them for good with the TTL off. After failOrphanedTasks(),
    // because the rows it just moved to `failed` are no longer protected and
    // are exactly the ones this sweep should be free to drop.
    this.evictExpired();
    this.enforceSizeCap();
  }

  /**
   * Fails the tasks the previous process was running when it stopped.
   *
   * A crash or a `kill -9` leaves rows in `submitted` or `working` with no
   * executor and no entry in the run registry, and nothing can ever move them
   * again: `tasks/get` reports work in progress that is not in progress, and
   * because an active task is protected from the retention sweep it says so
   * for the whole grace period - for ever with A2A_ACTIVE_TASK_GRACE_MS=0,
   * which is the documented way to ask that active tasks never be swept.
   *
   * Safe precisely because the store is per process: A2A_TASK_STORE is one
   * file for one agent, so an active row found at open belonged to the
   * instance this one replaces. Point two agents at the same file - which the
   * class docblock already says not to do - and the one starting would fail
   * the other's live tasks.
   */
  private failOrphanedTasks(): void {
    for (const row of this.stmts.active.all()) {
      const task = toTask(row);
      task.status = {
        state: "failed",
        timestamp: nowIso(),
        message: {
          messageId: randomUUID(),
          role: "agent",
          parts: [
            {
              kind: "text",
              text: "The agent stopped before this task finished; send the request again.",
            },
          ],
          taskId: task.id,
          contextId: task.contextId,
        },
      };
      this.write(task);
    }
  }

  create(opts: { contextId?: string; userMessage: Message; metadata?: TaskMetadata }): Task {
    this.evictExpired();

    const id = randomUUID();
    const contextId = opts.contextId ?? randomUUID();
    const task: Task = {
      kind: "task",
      id,
      contextId,
      status: { state: "submitted", timestamp: nowIso() },
      history: [{ ...opts.userMessage, taskId: id, contextId }],
      artifacts: [],
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
    this.stmts.insert.run(id, contextId, task.status.state, this.clock(), JSON.stringify(task));

    this.enforceSizeCap();

    return task;
  }

  get(id: string): Task | undefined {
    const row = this.stmts.byId.get(id);
    if (!row) return undefined;
    if (this.isExpired(row) && !this.isProtected(row)) {
      this.stmts.delete.run(id);
      return undefined;
    }
    return toTask(row);
  }

  listByContext(contextId: string): ConversationTask[] {
    const out: ConversationTask[] = [];
    for (const row of this.stmts.byContext.all(contextId)) {
      if (this.isExpired(row) && !this.isProtected(row)) {
        this.stmts.delete.run(row.id);
        continue;
      }
      out.push({ task: toTask(row), askedAt: row.created_at });
    }
    return out;
  }

  setStatus(id: string, state: TaskState, statusMessage?: Message): Task {
    const task = this.expect(id);
    if (!canTransition(task.status.state, state)) {
      throw new InvalidTaskTransition(id, task.status.state, state);
    }
    task.status = { state, timestamp: nowIso(), message: statusMessage };
    this.write(task);

    // Reaching a terminal state is the moment a task becomes evictable, so the
    // cap is re-applied here as well as on insert.
    if (!isActiveState(state)) this.enforceSizeCap();

    return task;
  }

  cancel(id: string, statusMessage?: Message): Task {
    if (!this.get(id)) throw new UnknownTask(id);
    return this.setStatus(id, "canceled", statusMessage);
  }

  appendMessage(id: string, message: Message): Task {
    const task = this.expect(id);
    task.history.push({ ...message, taskId: id, contextId: task.contextId });
    this.write(task);
    return task;
  }

  setArtifacts(id: string, artifacts: Artifact[]): Task {
    const task = this.expect(id);
    task.artifacts = artifacts;
    this.write(task);
    return task;
  }

  /**
   * One row, one UPDATE: the message, the artifacts and the terminal state
   * reach the file together or not at all. Three writes let a disk that filled
   * between them leave the answer stored on a task still `working`, which the
   * caller then marked `failed` - a task carrying both the failure the client
   * is shown and the answer every later turn of the conversation replays.
   */
  complete(id: string, message: Message, artifacts: Artifact[]): Task {
    const task = this.expect(id);
    if (!canTransition(task.status.state, "completed")) {
      throw new InvalidTaskTransition(id, task.status.state, "completed");
    }

    task.history.push({ ...message, taskId: id, contextId: task.contextId });
    task.artifacts = artifacts;
    task.status = { state: "completed", timestamp: nowIso() };
    this.write(task);
    this.enforceSizeCap();

    return task;
  }

  get size(): number {
    return this.stmts.count.get()?.n ?? 0;
  }

  close(): void {
    this.db.close();
  }

  /** The schema version of the open file. Exposed so a test can pin migration. */
  get schemaVersion(): number {
    return this.db.pragma("user_version", { simple: true }) as number;
  }

  /** The journal mode actually in force - "wal" unless the filesystem refused it. */
  get journalMode(): string {
    return this.db.pragma("journal_mode", { simple: true }) as string;
  }

  /**
   * Mutations deliberately ignore the TTL, exactly as the in-memory store does:
   * a task being worked on right now must not vanish mid-flight because it
   * outlived the retention window.
   */
  private expect(id: string): Task {
    const row = this.stmts.byId.get(id);
    if (!row) throw new UnknownTask(id);
    return toTask(row);
  }

  private write(task: Task): void {
    this.stmts.update.run(task.status.state, JSON.stringify(task), task.id);
  }

  private isExpired(row: Row): boolean {
    return isExpiredAt(row.created_at, this.clock(), this.ttlMs);
  }

  private isProtected(row: Row): boolean {
    return isProtectedAt(row.state as TaskState, row.created_at, this.clock(), this.activeGraceMs);
  }

  private evictExpired(): void {
    if (this.ttlMs <= 0) return;
    const doomed: string[] = [];
    for (const row of this.stmts.oldest.iterate()) {
      // Rows come oldest first, so the first one inside the window ends the scan.
      if (!this.isExpired(row)) break;
      if (!this.isProtected(row)) doomed.push(row.id);
    }
    // Deleting during the iteration would mutate the result set being read.
    for (const id of doomed) this.stmts.delete.run(id);
  }

  /**
   * Drops the oldest evictable tasks until the store is back inside `maxTasks`.
   * Stops early when everything retained is still being worked on: overshooting
   * the cap is the lesser problem, and the overshoot is reclaimed as those
   * tasks finish.
   */
  private enforceSizeCap(): void {
    if (this.maxTasks <= 0) return;
    let over = this.size - this.maxTasks;
    if (over <= 0) return;
    const doomed: string[] = [];
    for (const row of this.stmts.oldest.iterate()) {
      if (over <= 0) break;
      if (this.isProtected(row)) continue;
      doomed.push(row.id);
      over--;
    }
    for (const id of doomed) this.stmts.delete.run(id);
  }
}

/** Mirrors the in-memory store's defaults; both read the same env variables. */
const DEFAULTS = { maxTasks: 1000, ttlMs: 60 * 60 * 1000, activeGraceMs: 60 * 60 * 1000 };

/**
 * Brings the file up to SCHEMA_VERSION, running only the steps it still needs.
 *
 * `PRAGMA user_version` is SQLite's own four bytes of header for exactly this,
 * so the schema needs no table of its own and a fresh file starts at 0. Each
 * future change appends a step and bumps the constant; the whole thing runs in
 * one transaction, so a half-applied schema is not a state the file can be in.
 */
function migrate(db: Db): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current >= SCHEMA_VERSION) return;

  db.exec("BEGIN");
  try {
    if (current < 1) {
      // `seq` is what "oldest first" means, for listings and for eviction.
      // `created_at` cannot serve: it is a millisecond clock, so two tasks
      // created in the same tick tie and the order falls back to a random
      // UUID - which is not the order they arrived in, and the in-memory store
      // (a Map, insertion-ordered) would disagree. AUTOINCREMENT rather than a
      // plain rowid because rows are deleted here, and a bare rowid is free to
      // reuse the highest freed value.
      db.exec(`
        CREATE TABLE tasks (
          seq        INTEGER PRIMARY KEY AUTOINCREMENT,
          id         TEXT    NOT NULL UNIQUE,
          context_id TEXT    NOT NULL,
          state      TEXT    NOT NULL,
          created_at INTEGER NOT NULL,
          document   TEXT    NOT NULL
        );
        CREATE INDEX tasks_by_context ON tasks (context_id, seq);
      `);
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function toTask(row: Row): Task {
  return JSON.parse(row.document) as Task;
}

function nowIso(): string {
  return new Date().toISOString();
}

import { randomUUID } from "node:crypto";
import type { Artifact, Message, Task, TaskState } from "../shared/types.js";

/**
 * In-memory task store. Real deployments would back this with Redis or a
 * database so that long-running tasks survive restarts and can be resumed.
 */
export class TaskStore {
  private readonly tasks = new Map<string, Task>();

  create(opts: { contextId?: string; userMessage: Message }): Task {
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
    return task;
  }

  get(id: string): Task | undefined {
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

  private expect(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Unknown task ${id}`);
    return t;
  }
}

function now(): string {
  return new Date().toISOString();
}

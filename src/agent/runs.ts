/**
 * The executor runs in flight, one AbortController per task.
 *
 * A run is registered when its request starts the executor and released when
 * the executor returns, so anything that must stop a task early - `tasks/cancel`,
 * a client that hangs up on a `message/stream` - only needs the task id: it
 * aborts the controller and the executor's own signal handling turns that into
 * an `ExecutorAbortedError` with reason `canceled`, which the request handler
 * records on the task.
 */
export class RunRegistry {
  private readonly controllers = new Map<string, AbortController>();

  /** Registers a run for `taskId` and returns the controller that aborts it. */
  start(taskId: string): AbortController {
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    return controller;
  }

  /** Forgets the run; a later `abort()` for this task is a no-op. */
  finish(taskId: string): void {
    this.controllers.delete(taskId);
  }

  /**
   * Aborts the run of `taskId`, if one is in flight. Returns whether there was
   * one - false means the task is not running in this process (already
   * finished, or never started here), so there is nothing to stop.
   */
  abort(taskId: string, reason: string): boolean {
    const controller = this.controllers.get(taskId);
    if (!controller) return false;
    controller.abort(new RunAborted(reason));
    return true;
  }

  /** Runs currently in flight. Exposed for tests and metrics. */
  get size(): number {
    return this.controllers.size;
  }
}

/** The abort reason a registry abort carries; says why the run was stopped. */
export class RunAborted extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RunAborted";
  }
}

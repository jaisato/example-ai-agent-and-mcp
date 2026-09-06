import { describe, expect, it } from "vitest";
import { RunAborted, RunRegistry } from "./runs.js";

describe("RunRegistry", () => {
  it("hands out one controller per task and aborts it by task id", () => {
    const runs = new RunRegistry();
    const a = runs.start("task-a");
    const b = runs.start("task-b");
    expect(runs.size).toBe(2);

    expect(runs.abort("task-a", "tasks/cancel")).toBe(true);

    expect(a.signal.aborted).toBe(true);
    expect(a.signal.reason).toBeInstanceOf(RunAborted);
    expect((a.signal.reason as Error).message).toBe("tasks/cancel");
    expect(b.signal.aborted).toBe(false);
  });

  it("reports that there was nothing to abort for an unknown or finished task", () => {
    const runs = new RunRegistry();
    expect(runs.abort("never-started", "x")).toBe(false);

    const controller = runs.start("done");
    runs.finish("done");
    expect(runs.size).toBe(0);
    expect(runs.abort("done", "x")).toBe(false);
    expect(controller.signal.aborted).toBe(false);
  });
});

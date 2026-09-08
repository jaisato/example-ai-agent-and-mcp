import { describe, expect, it } from "vitest";
import {
  buildHistory,
  DEFAULT_CONTEXT_MAX_CHARS,
  DEFAULT_CONTEXT_MAX_MESSAGES,
} from "./history.js";
import type { Message, Part, Task } from "../shared/types.js";

let seq = 0;

function message(role: "user" | "agent", ...parts: Part[]): Message {
  return { messageId: `m${seq++}`, role, parts };
}

function text(role: "user" | "agent", body: string): Message {
  return message(role, { kind: "text", text: body });
}

/** A finished task: one question, one answer, and the tool trace it produced. */
function turn(question: string, reply: string): Task {
  return {
    kind: "task",
    id: `t${seq++}`,
    contextId: "ctx",
    status: { state: "completed", timestamp: "2024-01-01T00:00:00.000Z" },
    history: [text("user", question), text("agent", reply)],
    artifacts: [
      {
        artifactId: "a",
        name: "answer",
        parts: [
          { kind: "text", text: reply },
          { kind: "data", data: { toolCalls: [{ name: "kb_search", output: "a tool result" }] } },
        ],
      },
    ],
  };
}

/** The same task, having answered at a given moment. */
function answeredAt(task: Task, timestamp: string): Task {
  return { ...task, status: { ...task.status, timestamp } };
}

function task(...history: Message[]): Task {
  return {
    kind: "task",
    id: `t${seq++}`,
    contextId: "ctx",
    status: { state: "completed", timestamp: "2024-01-01T00:00:00.000Z" },
    history,
    artifacts: [],
  };
}

describe("buildHistory", () => {
  it("replays the conversation oldest first with API roles", () => {
    expect(buildHistory([turn("first?", "one"), turn("second?", "two")])).toEqual([
      { role: "user", text: "first?" },
      { role: "assistant", text: "one" },
      { role: "user", text: "second?" },
      { role: "assistant", text: "two" },
    ]);
  });

  it("leaves tool calls and data parts out", () => {
    const history = buildHistory([turn("q", "a")]);
    expect(JSON.stringify(history)).not.toContain("kb_search");
    expect(JSON.stringify(history)).not.toContain("a tool result");
    // A message made only of data parts contributes nothing at all.
    expect(buildHistory([task(message("user", { kind: "data", data: { x: 1 } }))])).toEqual([]);
  });

  it("joins the text parts of one message and skips blank ones", () => {
    const history = buildHistory([
      task(
        message("user", { kind: "text", text: "line one" }, { kind: "text", text: "line two" }),
        text("agent", "  ok  "),
        text("user", "   "),
      ),
    ]);
    expect(history).toEqual([
      { role: "user", text: "line one\nline two" },
      { role: "assistant", text: "ok" },
    ]);
  });

  it("returns nothing for a conversation that has not happened yet", () => {
    expect(buildHistory([])).toEqual([]);
  });

  it("merges consecutive turns of the same role so the roles alternate", () => {
    // One task, two messages back: the Messages API takes one turn per role.
    const history = buildHistory([
      task(text("user", "hello?"), text("agent", "here"), text("agent", "sorry for the delay")),
    ]);
    expect(history).toEqual([
      { role: "user", text: "hello?" },
      { role: "assistant", text: "here\nsorry for the delay" },
    ]);
  });

  /**
   * A task that failed or was canceled asked something and never said anything
   * back. The executor that ran the next task did not see that prompt either -
   * it was trailing then, and trailing prompts are dropped - so replaying it
   * merged it into the next question and made that task's answer stand as the
   * answer to both: a conversation the model is told it had.
   */
  it("drops a question an interior task never answered", () => {
    const history = buildHistory([
      task(text("user", "are you there?")),
      task(text("user", "hello?"), text("agent", "here")),
    ]);
    expect(history).toEqual([
      { role: "user", text: "hello?" },
      { role: "assistant", text: "here" },
    ]);
  });

  it("drops a trailing question nobody answered", () => {
    // Its task was canceled or failed; pairing it with the new message would
    // send two user turns in a row, which the Messages API rejects.
    const history = buildHistory([turn("answered", "yes"), task(text("user", "never answered"))]);
    expect(history).toEqual([
      { role: "user", text: "answered" },
      { role: "assistant", text: "yes" },
    ]);
  });

  /**
   * Two message/send calls on one context can be in flight at once - a context
   * is a conversation, not a lock - and the second asker had not seen the
   * first answer, because it did not exist yet. Replayed as question, answer,
   * question, answer, the model is told the second question was a reply to the
   * first answer: it resolves "and the other one?" against something nobody
   * had read. An answer that landed before one asked earlier is the proof that
   * the two overlapped.
   */
  it("does not present two overlapping exchanges as one following the other", () => {
    const first = answeredAt(turn("first?", "one"), "2024-01-01T00:00:02.000Z");
    const second = answeredAt(turn("second?", "two"), "2024-01-01T00:00:01.000Z");

    // Both questions, then both answers, each in the order it happened: what a
    // branch in a conversation is, rather than a chain neither asker took part
    // in. Merging the same-role runs is what turns it into two turns.
    expect(buildHistory([first, second])).toEqual([
      { role: "user", text: "first?\nsecond?" },
      { role: "assistant", text: "two\none" },
    ]);
  });

  it("keeps an exchange that followed the branch out of it", () => {
    const first = answeredAt(turn("first?", "one"), "2024-01-01T00:00:02.000Z");
    const second = answeredAt(turn("second?", "two"), "2024-01-01T00:00:01.000Z");
    const third = answeredAt(turn("third?", "three"), "2024-01-01T00:00:03.000Z");

    expect(buildHistory([first, second, third])).toEqual([
      { role: "user", text: "first?\nsecond?" },
      { role: "assistant", text: "two\none" },
      { role: "user", text: "third?" },
      { role: "assistant", text: "three" },
    ]);
  });

  /**
   * And exchanges that answered in the order they were asked are a sequence,
   * which is the ordinary case and reads exactly as it did.
   */
  it("leaves a conversation that never overlapped alone", () => {
    const first = answeredAt(turn("first?", "one"), "2024-01-01T00:00:01.000Z");
    const second = answeredAt(turn("second?", "two"), "2024-01-01T00:00:02.000Z");

    expect(buildHistory([first, second])).toEqual([
      { role: "user", text: "first?" },
      { role: "assistant", text: "one" },
      { role: "user", text: "second?" },
      { role: "assistant", text: "two" },
    ]);
  });

  it("drops a leading answer left without its question", () => {
    const history = buildHistory([task(text("agent", "orphan")), turn("q", "a")]);
    expect(history[0]).toEqual({ role: "user", text: "q" });
  });

  it("keeps the newest turns when there are more than maxMessages", () => {
    const tasks = [turn("q1", "a1"), turn("q2", "a2"), turn("q3", "a3")];
    expect(buildHistory(tasks, { maxMessages: 2 })).toEqual([
      { role: "user", text: "q3" },
      { role: "assistant", text: "a3" },
    ]);
  });

  it("keeps the newest turns that fit maxChars", () => {
    const tasks = [turn("q1", "x".repeat(100)), turn("q2", "short")];
    const history = buildHistory(tasks, { maxChars: 40 });
    expect(history).toEqual([
      { role: "user", text: "q2" },
      { role: "assistant", text: "short" },
    ]);
  });

  it("returns nothing rather than half a turn when even the newest is too big", () => {
    expect(buildHistory([turn("q", "x".repeat(100))], { maxChars: 10 })).toEqual([]);
  });

  it("treats either bound at zero as continuity turned off", () => {
    const tasks = [turn("q", "a")];
    expect(buildHistory(tasks, { maxMessages: 0 })).toEqual([]);
    expect(buildHistory(tasks, { maxChars: 0 })).toEqual([]);
  });

  it("applies its documented defaults", () => {
    const many = Array.from({ length: DEFAULT_CONTEXT_MAX_MESSAGES }, (_, i) =>
      turn(`q${i}`, `a${i}`),
    );
    expect(buildHistory(many)).toHaveLength(DEFAULT_CONTEXT_MAX_MESSAGES);
    expect(DEFAULT_CONTEXT_MAX_CHARS).toBeGreaterThan(0);
  });

  it("always hands back an alternating list that a model call can use", () => {
    const history = buildHistory([
      task(text("agent", "orphan")),
      turn("q1", "a1"),
      task(text("user", "double"), text("user", "question")),
      turn("q2", "a2"),
      task(text("user", "unanswered")),
    ]);
    expect(history[0]?.role).toBe("user");
    expect(history.at(-1)?.role).toBe("assistant");
    for (let i = 1; i < history.length; i++) {
      expect(history[i]?.role).not.toBe(history[i - 1]?.role);
    }
  });
});

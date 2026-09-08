import type { Message, Task } from "../shared/types.js";
import type { HistoryTurn } from "./executor.js";

/** Prior turns loaded into a model call by default. `0` turns continuity off. */
export const DEFAULT_CONTEXT_MAX_MESSAGES = 20;
/** Characters of prior turns loaded by default. `0` turns continuity off. */
export const DEFAULT_CONTEXT_MAX_CHARS = 20_000;

export interface ContextLimits {
  /** Prior turns at most, newest kept. Default DEFAULT_CONTEXT_MAX_MESSAGES. */
  maxMessages?: number;
  /** Characters of prior turns at most, newest kept. Default DEFAULT_CONTEXT_MAX_CHARS. */
  maxChars?: number;
}

/**
 * The conversation so far, as the model should see it.
 *
 * A2A groups turns by `contextId`: each `message/send` creates its own task, and
 * all the tasks of one conversation share that id. Without this the agent
 * answered every message as though it were the first - "and what about the
 * second one?" had nothing to refer to.
 *
 * What is loaded, and what is not:
 *
 *   - **User and agent messages only.** Tool calls and their results are left
 *     out. They are the *how* of a previous answer, not the conversation: they
 *     cost the most tokens of anything in a task, they go stale the moment the
 *     knowledge base changes, and replaying them would need the tool_use and
 *     tool_result blocks to be paired exactly right or the API rejects the
 *     request. The answer they produced is already in the agent message. A
 *     caller that wants the detail has it in the task artifacts.
 *   - **Text parts only.** A data part carries a payload for a program, not
 *     something the model can read as conversation.
 *   - **Bounded**, newest first: at most `maxMessages` turns and `maxChars`
 *     characters. An unbounded history is a bill that grows with every turn
 *     and, eventually, a request the context window cannot hold.
 *
 *   - **Answered prompts only.** A task that failed or was canceled asked
 *     something and never said anything back, and its prompt is not a turn of
 *     the conversation: the executor that ran the *next* task never saw it
 *     either, because it was trailing then and trailing user turns are
 *     dropped. Replayed now it would merge into the next prompt, and that
 *     task's answer would stand as the answer to both - a conversation the
 *     model is told it had.
 *
 * The result is a strictly alternating list that starts with a user turn and
 * ends with an agent one - consecutive same-role turns are merged, a leading
 * agent turn and a trailing user turn are dropped - because the caller appends
 * the new user message after it and the Messages API requires roles to
 * alternate.
 */
export function buildHistory(tasks: readonly Task[], limits: ContextLimits = {}): HistoryTurn[] {
  const maxMessages = limits.maxMessages ?? DEFAULT_CONTEXT_MAX_MESSAGES;
  const maxChars = limits.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
  if (maxMessages <= 0 || maxChars <= 0) return [];

  const merged = merge(tasks.flatMap(answered));
  return bound(merged, maxMessages, maxChars);
}

/**
 * One task's turns, with any prompt it never answered taken off the end.
 *
 * Done per task rather than once over the flattened list: there, only the very
 * last prompt could be dropped, and an unanswered task in the middle of a
 * context merged its prompt into the next one.
 */
function answered(task: Task): HistoryTurn[] {
  const turns = task.history.flatMap(toTurn);
  while (turns.at(-1)?.role === "user") turns.pop();

  return turns;
}

function toTurn(message: Message): HistoryTurn[] {
  const text = message.parts
    .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  if (!text) return [];
  return [{ role: message.role === "agent" ? "assistant" : "user", text }];
}

/** Folds runs of same-role turns into one, so the result strictly alternates. */
function merge(turns: readonly HistoryTurn[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (last && last.role === turn.role) out[out.length - 1] = joined(last, turn);
    else out.push(turn);
  }
  return out;
}

function joined(a: HistoryTurn, b: HistoryTurn): HistoryTurn {
  return { role: a.role, text: `${a.text}\n${b.text}` };
}

/** Keeps the newest turns that fit both budgets, then fixes up the ends. */
function bound(turns: readonly HistoryTurn[], maxMessages: number, maxChars: number) {
  let start = Math.max(0, turns.length - maxMessages);
  let chars = 0;
  for (let i = start; i < turns.length; i++) chars += lengthAt(turns, i);
  while (start < turns.length && chars > maxChars) {
    chars -= lengthAt(turns, start);
    start++;
  }

  const kept = turns.slice(start);
  // Roles alternate after `merge`, so at most one turn goes at each end.
  if (kept[0]?.role === "assistant") kept.shift();
  if (kept.at(-1)?.role === "user") kept.pop();
  return kept;
}

function lengthAt(turns: readonly HistoryTurn[], index: number): number {
  return turns[index]?.text.length ?? 0;
}

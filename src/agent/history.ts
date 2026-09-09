import type { Message, Task } from "../shared/types.js";
import type { HistoryTurn } from "./executor.js";
import type { ConversationTask } from "./task-store.js";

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
 *   - **Each question after the answers its asker had seen.** A context is a
 *     conversation, not a lock: two `message/send` calls on one context may be
 *     in flight at once, and neither asker saw the other's answer. See
 *     `interleave()`.
 *
 * The result is a strictly alternating list that starts with a user turn and
 * ends with an agent one - consecutive same-role turns are merged, a leading
 * agent turn and a trailing user turn are dropped - because the caller appends
 * the new user message after it and the Messages API requires roles to
 * alternate.
 */
export function buildHistory(
  tasks: readonly ConversationTask[],
  limits: ContextLimits = {},
): HistoryTurn[] {
  const maxMessages = limits.maxMessages ?? DEFAULT_CONTEXT_MAX_MESSAGES;
  const maxChars = limits.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
  if (maxMessages <= 0 || maxChars <= 0) return [];

  const exchanges = tasks
    .map((entry): Exchange => ({
      askedAt: entry.askedAt,
      spokeAt: spokeAt(entry.task),
      ...split(answered(entry.task)),
    }))
    .filter((exchange) => exchange.question.length > 0 || exchange.answer.length > 0);

  return bound(merge(interleave(exchanges)), maxMessages, maxChars);
}

/** One task of the conversation: when it was asked, when it last spoke, and what it said. */
interface Exchange {
  askedAt: number;
  /** Undefined when the task's timestamp cannot be read. */
  spokeAt: number | undefined;
  /** The leading user turns: what was asked. */
  question: HistoryTurn[];
  /** Everything after them: the answer, and any further turns of the task. */
  answer: HistoryTurn[];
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

/** A task's turns as what it asked - the leading user turns - and the rest. */
function split(turns: readonly HistoryTurn[]): { question: HistoryTurn[]; answer: HistoryTurn[] } {
  let asked = 0;
  while (asked < turns.length && turns[asked]?.role === "user") asked++;

  return { question: turns.slice(0, asked), answer: turns.slice(asked) };
}

/**
 * The exchanges as one conversation: each question after the answers its
 * asker had seen, each answer after its question, and nothing more implied.
 *
 * A context is a conversation, not a lock, and A2A gives every message its own
 * task: two `message/send` calls on one context may be in flight at once, and
 * neither asker saw the other's answer. Laid out one after the other they read
 * as a chain, and the model resolves the second question against the first
 * answer - "and the other one?" against something nobody had read when it was
 * asked.
 *
 * What an asker had seen is what had been answered when they asked, and a task
 * records both moments: when it was asked, which the store keeps, and when it
 * last spoke, which its status does. So the exchanges are taken in the order
 * they were asked, and before each question come the answers that had landed
 * strictly before it, in the order they landed; an answer nobody had seen yet
 * waits for the first question whose asker had, or for the end. A conversation that
 * answers in the order it was asked comes through untouched; two questions in
 * flight at once come out as the branch they were - both questions, then both
 * answers; and a reply to one of them, asked after its answer while the other
 * was still open, stays a reply to it. The rule this replaces grouped by
 * "answered before something asked earlier", which cannot see that last case:
 * it folded the reply into the open exchange along with the answer it replied
 * to, and replayed that answer after the reply.
 */
function interleave(exchanges: readonly Exchange[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  // Asked, with an answer not replayed yet.
  let open: Exchange[] = [];

  const replay = (landedBy: (spokeAt: number | undefined) => boolean): void => {
    const landed = open.filter((exchange) => landedBy(exchange.spokeAt));
    open = open.filter((exchange) => !landedBy(exchange.spokeAt));
    landed.sort((a, b) => (a.spokeAt ?? Number.MAX_VALUE) - (b.spokeAt ?? Number.MAX_VALUE));
    for (const exchange of landed) out.push(...exchange.answer);
  };

  for (const exchange of [...exchanges].sort((a, b) => a.askedAt - b.askedAt)) {
    // Strictly before. Both moments are millisecond clocks, so an answer
    // stamped in the same millisecond as a question may have landed after it
    // was asked: equal stamps prove nothing, and of the two ways to read them
    // wrong, telling the model an asker had seen an answer they had not is
    // the one this exists to avoid. A tie is read as not seen.
    replay((spokeAt) => spokeAt !== undefined && spokeAt < exchange.askedAt);
    out.push(...exchange.question);
    open.push(exchange);
  }
  replay(() => true);

  return out;
}

/** When a task last said something, or undefined when it cannot say. */
function spokeAt(task: Task): number | undefined {
  const at = Date.parse(task.status.timestamp);

  return Number.isNaN(at) ? undefined : at;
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

import "dotenv/config";
import { randomUUID } from "node:crypto";
import { argv } from "node:process";
import { durationEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import { parseSseEvents } from "../shared/sse.js";
import type {
  AgentCard,
  Artifact,
  JsonRpcRequest,
  JsonRpcResponse,
  Message,
  StreamResult,
  Task,
} from "../shared/types.js";

/**
 * Minimal A2A client. Discovers an agent via its Agent Card and sends a
 * single text message via `message/send` - or `message/stream`, printing the
 * answer as it is produced - or cancels a task that is still running. Useful
 * for smoke-testing the agent from the CLI:
 *
 *     npm run client -- "What is the A2A protocol?"
 *     npm run client -- --stream "Summarise every note."
 *     npm run client -- --agent http://localhost:4000 "..."
 *     npm run client -- --cancel <taskId>
 *
 * Exit codes: 0 answered, 1 the agent or the transport failed, 2 usage.
 */

const USAGE =
  "usage: client [--agent <url>] [--token <token>] [--stream] <message>\n" +
  "       client [--agent <url>] [--token <token>] --cancel <taskId>";

export class UsageError extends Error {}

export interface CliArgs {
  agent: string;
  token?: string;
  /** Use `message/stream` and print the answer as it arrives. */
  stream: boolean;
  /** Set by `--cancel <taskId>`: cancel that task instead of sending a message. */
  cancel?: string;
  text: string;
}

/** Flags that take the next argument as their value. */
const VALUE_FLAGS = ["--agent", "--token", "--cancel"] as const;

function isValueFlag(a: string): a is (typeof VALUE_FLAGS)[number] {
  return (VALUE_FLAGS as readonly string[]).includes(a);
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  let agent = env.A2A_AGENT_URL ?? "http://localhost:4000";
  // Reuse the same env var as the server so one token in .env serves both.
  let token = env.A2A_AUTH_TOKEN;
  let stream = false;
  let cancel: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== undefined && isValueFlag(a)) {
      // A flag with nothing after it used to be swallowed into the message
      // text, so `client "hi" --agent` sent "hi --agent" to the default agent.
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${a} requires a value`);
      if (a === "--agent") agent = value;
      else if (a === "--token") token = value;
      else cancel = value;
      i++;
    } else if (a === "--stream") {
      stream = true;
    } else if (a !== undefined) {
      rest.push(a);
    }
  }
  return { agent, token, stream, cancel, text: rest.join(" ").trim() };
}

/** Everything the CLI touches in the outside world, replaceable in tests. */
export interface ClientIo {
  fetch: typeof fetch;
  /** A whole line of normal output. */
  stdout: (line: string) => void;
  /** A fragment of normal output, no newline added - streamed deltas. */
  write: (chunk: string) => void;
  stderr: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

/** Runs the CLI once and returns its exit code. */
export async function runClient(rawArgs: string[], io: Partial<ClientIo> = {}): Promise<number> {
  const fetchFn = io.fetch ?? fetch;
  // Nearly everything printed comes from the agent - the card's name, version
  // and url, the answer, the streamed deltas, status and error messages - so
  // every sink drops the control characters a terminal would act on.
  const stdout = printing(io.stdout ?? ((line: string) => console.log(line)));
  const write = printing(io.write ?? ((chunk: string) => void process.stdout.write(chunk)));
  const stderr = printing(io.stderr ?? ((line: string) => console.error(line)));
  const env = io.env ?? process.env;

  let args: CliArgs;
  try {
    args = parseArgs(rawArgs, env);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (!args.cancel && !args.text) {
    stderr(USAGE);
    return 2;
  }
  if (!isValidHttpUrl(args.agent)) {
    stderr(`invalid agent URL: ${args.agent}`);
    return 2;
  }

  const timeoutMs = durationEnv(env.A2A_CLIENT_TIMEOUT_MS, 30000);
  // A stream lives as long as the run behind it, and a run may legitimately
  // take minutes: the agent's own executor deadline defaults to 300 s. The
  // request timeout was being applied to the whole response body, so a
  // perfectly healthy stream was cut off at 30 s and the answer thrown away.
  // This budget outlives the agent's deadline on purpose - better to be told
  // the run timed out than to hang up on it and never know.
  const streamTimeoutMs = durationEnv(env.A2A_CLIENT_STREAM_TIMEOUT_MS, 330_000);

  try {
    const card = await fetchAgentCard(fetchFn, args.agent, timeoutMs);
    stderr(`→ ${card.name} v${card.version} @ ${card.url}`);

    const rpcUrl = new URL(card.url);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (args.token) {
      // The card tells us where to send messages, and anyone able to serve a
      // card - a proxy, a compromised agent - could point it elsewhere. The
      // bearer token was issued for the agent the user named, so it only
      // travels to that origin.
      if (sameOrigin(rpcUrl, args.agent)) {
        headers.authorization = `Bearer ${args.token}`;
      } else {
        stderr(
          `warning: the agent card points at ${rpcUrl.origin}, not ${new URL(args.agent).origin}; ` +
            "the bearer token is not sent to a different origin",
        );
      }
    }

    const message: Message = {
      messageId: randomUUID(),
      role: "user",
      parts: [{ kind: "text", text: args.text }],
    };
    const rpc: JsonRpcRequest = args.cancel
      ? { jsonrpc: "2.0", id: randomUUID(), method: "tasks/cancel", params: { id: args.cancel } }
      : {
          jsonrpc: "2.0",
          id: randomUUID(),
          method: args.stream ? "message/stream" : "message/send",
          params: { message },
        };
    const streaming = args.stream && !args.cancel;
    if (streaming) headers.accept = "text/event-stream";
    const response = await fetchFn(rpcUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(rpc),
      signal: AbortSignal.timeout(streaming ? streamTimeoutMs : timeoutMs),
    });
    if (!response.ok) {
      stderr(`agent returned HTTP ${response.status}`);
      return 1;
    }

    // A stream request refused before the stream starts - a message over
    // A2A_MAX_INPUT_CHARS, an unknown method - is answered with an HTTP 200
    // JSON-RPC error, deliberately: the failure is in the envelope, not in the
    // transport. Fed to the SSE parser that yields no events, and the reader
    // saw "the stream ended early" instead of the server's own reason.
    const isEventStream = (response.headers.get("content-type") ?? "").includes(
      "text/event-stream",
    );
    if (streaming && isEventStream) return printStream(response, { stdout, write, stderr });

    const json = (await response.json()) as JsonRpcResponse<Task>;
    if ("error" in json) {
      stderr(`agent error: ${json.error.message}`);
      return 1;
    }

    const task = json.result;
    stdout(answerText(task));
    const truncated = isTruncated(task) ? " truncated" : "";
    stderr(`\n[task ${task.id} state=${task.status.state}${truncated}]`);
    return succeeded(task.status.state, args.cancel !== undefined) ? 0 : 1;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/**
 * Consumes a `message/stream` response. Text chunks are printed as they
 * arrive; a chunk that starts the artifact over (`append: false` after text was
 * already shown - a new model turn after a tool call) begins a new line. The
 * complete artifact that closes the stream is the answer of record: it is
 * printed again only if it differs from what was streamed.
 */
async function printStream(
  response: Response,
  io: Pick<ClientIo, "stdout" | "write" | "stderr">,
): Promise<number> {
  if (!response.body) {
    io.stderr("agent returned an empty stream");
    return 1;
  }
  let taskId: string | undefined;
  let state: string | undefined;
  let streamed = "";
  let finalText: string | undefined;
  let statusText: string | undefined;
  let truncated = false;
  let reachedFinal = false;

  for await (const payload of parseSseEvents(response.body)) {
    let envelope: JsonRpcResponse<StreamResult>;
    try {
      envelope = JSON.parse(payload) as JsonRpcResponse<StreamResult>;
    } catch {
      io.stderr("agent sent an event that is not JSON");
      return 1;
    }
    if ("error" in envelope) {
      io.stderr(`agent error: ${envelope.error.message}`);
      return 1;
    }
    const event = envelope.result;
    if (event.kind === "task") {
      taskId = event.id;
      state = event.status.state;
    } else if (event.kind === "status-update") {
      taskId = event.taskId;
      state = event.status.state;
      const text = textOf(event.status.message);
      if (event.final) {
        reachedFinal = true;
        statusText = text;
      } else if (text) io.stderr(`[${text}]`);
    } else {
      const text = artifactText(event.artifact);
      if (event.lastChunk) {
        finalText = text;
        truncated = isTruncatedArtifact(event.artifact);
      } else if (text) {
        if (!event.append && streamed) io.write("\n");
        if (!event.append) streamed = "";
        io.write(text);
        streamed += text;
      }
    }
  }

  if (streamed) io.write("\n");
  if (finalText !== undefined) {
    if (finalText.trim() !== streamed.trim()) io.stdout(finalText);
  } else if (statusText) {
    // No answer arrived: the task failed or was canceled, and the status says why.
    io.stdout(statusText);
  } else if (!streamed) {
    io.stdout("(no answer)");
  }
  io.stderr(
    `\n[task ${taskId ?? "?"} state=${state ?? "unknown"}${truncated ? " truncated" : ""}]`,
  );

  if (!reachedFinal) {
    // The stream ended without the event that marks the task terminal: the
    // connection dropped, the agent died, a proxy timed out. Exiting 0 said
    // "done" for an answer that is anybody's guess, and a script checking the
    // exit code could not tell the two apart.
    io.stderr(
      "the stream ended before the task reached a final state; the answer may be incomplete",
    );
    return 1;
  }

  // Reaching a final state is not the same as reaching a good one. A task the
  // agent reports as failed exited 0, so a script that only checks the exit
  // code read the agent's own report of failure as success - and the reason,
  // printed on stderr, was the only place it appeared.
  return succeeded(state, false) ? 0 : 1;
}

/**
 * Whether a terminal state is the outcome the caller asked for.
 *
 * "completed" is an answer; "failed", "rejected", "canceled" and a task parked
 * at "input-required" are not. `--cancel` is the exception: reaching
 * "canceled" is exactly what it went to do.
 */
function succeeded(state: string | undefined, cancelling: boolean): boolean {
  return state === (cancelling ? "canceled" : "completed");
}

async function fetchAgentCard(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<AgentCard> {
  const cardUrl = `${url.replace(/\/$/, "")}/.well-known/agent.json`;
  const r = await fetchFn(cardUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`Failed to fetch agent card: HTTP ${r.status}`);
  const card = (await r.json()) as AgentCard;
  if (typeof card.url !== "string" || !isValidHttpUrl(card.url)) {
    throw new Error("Agent card does not carry a valid http(s) url");
  }
  return card;
}

/**
 * The agent's reply: the last agent message in the history, or - for a task
 * that failed or was canceled, which carries no reply - the status message
 * that explains why.
 */
function answerText(task: Task): string {
  const lastAgentMsg = [...task.history].reverse().find((m) => m.role === "agent");
  return textOf(lastAgentMsg) ?? textOf(task.status.message) ?? "(no answer)";
}

function textOf(message: Message | undefined): string | undefined {
  return message?.parts.find((p): p is { kind: "text"; text: string } => p.kind === "text")?.text;
}

function artifactText(artifact: Artifact): string {
  return artifact.parts
    .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
    .map((p) => p.text)
    .join("");
}

/** The server flags an answer cut short by the model's output limit in the artifact. */
function isTruncated(task: Task): boolean {
  return task.artifacts.some(isTruncatedArtifact);
}

function isTruncatedArtifact(artifact: Artifact): boolean {
  return artifact.parts.some((p) => p.kind === "data" && p.data.truncated === true);
}

export function sameOrigin(a: URL | string, b: URL | string): boolean {
  return new URL(a).origin === new URL(b).origin;
}

/** Control characters (C0, DEL and C1) other than newline and tab. */
const CONTROL_CHARACTERS = /(?![\n\t])\p{Cc}/gu;

/**
 * `text` without the control characters a terminal would act on.
 *
 * What this CLI prints comes from the agent, and the agent is not necessarily
 * trusted: whoever serves the card chooses its name, version and url (the same
 * reason the token stays on the --agent origin), and an answer can quote a
 * note anyone wrote. Printed as they came, an ESC or a C1 CSI in any of them is
 * a terminal escape sequence: it can move the cursor and overwrite or erase
 * lines already shown - the warning that the token was withheld among them -
 * retitle the window, or, where the terminal allows OSC 52, write to the
 * clipboard. A carriage return can overwrite a line the same way.
 */
export function printable(text: string): string {
  return text.replace(CONTROL_CHARACTERS, "");
}

function printing(sink: (text: string) => void): (text: string) => void {
  return (text) => sink(printable(text));
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// Only run when invoked directly (e.g. `tsx src/client/index.ts`), not when
// imported by tests.
if (isDirectRun(import.meta.url)) {
  runClient(argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}

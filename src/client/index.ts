import "dotenv/config";
import { randomUUID } from "node:crypto";
import { argv } from "node:process";
import { numberEnv } from "../shared/env.js";
import { isDirectRun } from "../shared/main.js";
import type { AgentCard, JsonRpcRequest, JsonRpcResponse, Message, Task } from "../shared/types.js";

/**
 * Minimal A2A client. Discovers an agent via its Agent Card and sends a
 * single text message via `message/send`. Useful for smoke-testing the agent
 * from the CLI:
 *
 *     npm run client -- "What is the A2A protocol?"
 *     npm run client -- --agent http://localhost:4000 "..."
 *
 * Exit codes: 0 answered, 1 the agent or the transport failed, 2 usage.
 */

const USAGE = "usage: client [--agent <url>] [--token <token>] <message>";

export class UsageError extends Error {}

export interface CliArgs {
  agent: string;
  token?: string;
  text: string;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  let agent = env.A2A_AGENT_URL ?? "http://localhost:4000";
  // Reuse the same env var as the server so one token in .env serves both.
  let token = env.A2A_AUTH_TOKEN;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent" || a === "--token") {
      // A flag with nothing after it used to be swallowed into the message
      // text, so `client "hi" --agent` sent "hi --agent" to the default agent.
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${a} requires a value`);
      if (a === "--agent") agent = value;
      else token = value;
      i++;
    } else if (a !== undefined) {
      rest.push(a);
    }
  }
  return { agent, token, text: rest.join(" ").trim() };
}

/** Everything the CLI touches in the outside world, replaceable in tests. */
export interface ClientIo {
  fetch: typeof fetch;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

/** Runs the CLI once and returns its exit code. */
export async function runClient(rawArgs: string[], io: Partial<ClientIo> = {}): Promise<number> {
  const fetchFn = io.fetch ?? fetch;
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const env = io.env ?? process.env;

  let args: CliArgs;
  try {
    args = parseArgs(rawArgs, env);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (!args.text) {
    stderr(USAGE);
    return 2;
  }
  if (!isValidHttpUrl(args.agent)) {
    stderr(`invalid agent URL: ${args.agent}`);
    return 2;
  }

  const timeoutMs = numberEnv(env.A2A_CLIENT_TIMEOUT_MS, 30000);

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
    const rpc: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "message/send",
      params: { message },
    };
    const response = await fetchFn(rpcUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(rpc),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      stderr(`agent returned HTTP ${response.status}`);
      return 1;
    }
    const json = (await response.json()) as JsonRpcResponse<Task>;
    if ("error" in json) {
      stderr(`agent error: ${json.error.message}`);
      return 1;
    }

    const task = json.result;
    stdout(answerText(task));
    const truncated = isTruncated(task) ? " truncated" : "";
    stderr(`\n[task ${task.id} state=${task.status.state}${truncated}]`);
    return 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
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

/** The server flags an answer cut short by the model's output limit in the artifact. */
function isTruncated(task: Task): boolean {
  return task.artifacts.some((a) =>
    a.parts.some((p) => p.kind === "data" && p.data.truncated === true),
  );
}

export function sameOrigin(a: URL | string, b: URL | string): boolean {
  return new URL(a).origin === new URL(b).origin;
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

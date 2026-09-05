import "dotenv/config";
import { randomUUID } from "node:crypto";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";
import { numberEnv } from "../shared/env.js";
import type { AgentCard, JsonRpcRequest, JsonRpcResponse, Message, Task } from "../shared/types.js";

/**
 * Minimal A2A client. Discovers an agent via its Agent Card and sends a
 * single text message via `message/send`. Useful for smoke-testing the agent
 * from the CLI:
 *
 *     npm run client -- "What is the A2A protocol?"
 *     npm run client -- --agent http://localhost:4000 "..."
 */
async function main() {
  const args = parseArgs(argv.slice(2));
  if (!args.text) {
    console.error("usage: client [--agent <url>] [--token <token>] <message>");
    process.exit(2);
  }
  if (!isValidHttpUrl(args.agent)) {
    console.error(`invalid agent URL: ${args.agent}`);
    process.exit(2);
  }

  const timeoutMs = numberEnv(process.env.A2A_CLIENT_TIMEOUT_MS, 30000);

  const card = await fetchAgentCard(args.agent, timeoutMs);
  console.error(`→ ${card.name} v${card.version} @ ${card.url}`);

  const reqId = randomUUID();
  const message: Message = {
    messageId: randomUUID(),
    role: "user",
    parts: [{ kind: "text", text: args.text }],
  };
  const rpc: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: reqId,
    method: "message/send",
    params: { message },
  };

  const headers: Record<string, string> = { "content-type": "application/json" };
  // Send the bearer token when the agent has A2A_AUTH_TOKEN enabled.
  if (args.token) headers.authorization = `Bearer ${args.token}`;

  const response = await fetch(card.url, {
    method: "POST",
    headers,
    body: JSON.stringify(rpc),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    console.error(`agent returned HTTP ${response.status}`);
    process.exit(1);
  }
  const json = (await response.json()) as JsonRpcResponse<Task>;
  if ("error" in json) {
    console.error(`agent error: ${json.error.message}`);
    process.exit(1);
  }

  const task = json.result;
  const lastAgentMsg = [...task.history].reverse().find((m) => m.role === "agent");
  const text =
    lastAgentMsg?.parts.find((p): p is { kind: "text"; text: string } => p.kind === "text")?.text ??
    "(no answer)";

  console.log(text);
  console.error(`\n[task ${task.id} state=${task.status.state}]`);
}

export interface CliArgs {
  agent: string;
  token?: string;
  text: string;
}

export function parseArgs(argv: string[]): CliArgs {
  let agent = process.env.A2A_AGENT_URL ?? "http://localhost:4000";
  // Reuse the same env var as the server so one token in .env serves both.
  let token = process.env.A2A_AUTH_TOKEN;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--agent" && next) {
      agent = next;
      i++;
    } else if (a === "--token" && next) {
      token = next;
      i++;
    } else if (a !== undefined) {
      rest.push(a);
    }
  }
  return { agent, token, text: rest.join(" ").trim() };
}

async function fetchAgentCard(url: string, timeoutMs: number): Promise<AgentCard> {
  const cardUrl = `${url.replace(/\/$/, "")}/.well-known/agent.json`;
  const r = await fetch(cardUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`Failed to fetch agent card: HTTP ${r.status}`);
  return (await r.json()) as AgentCard;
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
if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

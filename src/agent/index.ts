import "dotenv/config";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createLogger } from "../shared/logger.js";
import { numberEnv, trustProxyEnv } from "../shared/env.js";
import { buildAgentCard } from "./agent-card.js";
import {
  AgentExecutor,
  DEFAULT_MAX_RETRIES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
} from "./executor.js";
import { McpToolClient } from "./mcp-client.js";
import {
  buildServer,
  DEFAULT_MAX_BATCH,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_MAX_PARTS,
  type SecurityOptions,
} from "./server.js";
import { TaskStore } from "./task-store.js";

async function main() {
  const logger = createLogger("agent");

  // Surface otherwise-silent async failures instead of exiting with code 0.
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "unhandled promise rejection");
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    logger.error({ err }, "uncaught exception");
    process.exit(1);
  });

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    logger.error("ANTHROPIC_API_KEY is required (copy .env.example to .env)");
    process.exit(1);
  }

  const port = numberEnv(process.env.A2A_PORT, 4000);
  const publicUrl = process.env.A2A_PUBLIC_URL || `http://localhost:${port}`;
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";
  const maxTokens = numberEnv(process.env.ANTHROPIC_MAX_TOKENS, 1024);

  // Spawn the MCP server alongside the agent. Same repo, stdio transport.
  // In dev we run the TypeScript source via tsx; from a compiled `dist` build
  // we run the emitted .js directly so no dev tooling is needed at runtime.
  const here = dirname(fileURLToPath(import.meta.url));
  const compiled = import.meta.url.endsWith(".js");
  const mcpEntry = resolve(here, "..", "mcp-server", compiled ? "index.js" : "index.ts");
  const mcp = new McpToolClient({
    command: process.execPath, // node binary running the agent
    args: compiled ? [mcpEntry] : ["--import", "tsx", mcpEntry],
    logger: logger.child({ scope: "mcp-client" }),
  });
  await mcp.start();
  logger.info({ tools: (await mcp.listTools()).map((t) => t.name) }, "MCP tools loaded");

  const executor = new AgentExecutor(mcp, logger.child({ scope: "executor" }), {
    apiKey,
    model,
    maxTokens,
    // Every upstream call is bounded: per-attempt timeout and retry count on
    // the model client, and a wall-clock deadline for the whole run (0 = off).
    requestTimeoutMs: numberEnv(process.env.ANTHROPIC_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    maxRetries: numberEnv(process.env.ANTHROPIC_MAX_RETRIES, DEFAULT_MAX_RETRIES, 0),
    runTimeoutMs: numberEnv(process.env.A2A_EXECUTOR_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS, 0),
  });
  // Retention is bounded so a long-running agent does not accumulate every task
  // it has ever served. `0` on either knob disables that half of the policy.
  const tasks = new TaskStore({
    maxTasks: numberEnv(process.env.A2A_MAX_TASKS, 1000, 0),
    ttlMs: numberEnv(process.env.A2A_TASK_TTL_MS, 60 * 60 * 1000, 0),
    // Caps how long an unfinished task is exempt from eviction; `0` means an
    // unfinished task is never evicted.
    activeGraceMs: numberEnv(process.env.A2A_ACTIVE_TASK_GRACE_MS, 60 * 60 * 1000, 0),
  });
  const security = securityFromEnv();
  const card = buildAgentCard(publicUrl, { authRequired: Boolean(security.authToken) });

  const app = buildServer({
    card,
    executor,
    tasks,
    logger,
    security,
    // The MCP child is the one dependency a request cannot do without.
    readiness: () =>
      mcp.isHealthy() ? { ready: true } : { ready: false, reason: "MCP server not connected" },
  });
  const server = app.listen(port, () => {
    logger.info(
      { port, publicUrl, model, agentCard: `${publicUrl}/.well-known/agent.json` },
      "A2A agent listening",
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mcp.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/** Build the optional security config from environment variables (all off by default). */
function securityFromEnv(): SecurityOptions {
  const sec: SecurityOptions = {};
  if (process.env.A2A_AUTH_TOKEN) sec.authToken = process.env.A2A_AUTH_TOKEN;
  if (process.env.A2A_ALLOWED_ORIGINS) {
    sec.allowedOrigins = process.env.A2A_ALLOWED_ORIGINS.split(",")
      .map((o) => o.trim())
      .filter(Boolean);
  }
  const rateLimit = numberEnv(process.env.A2A_RATE_LIMIT, 0, 0);
  if (rateLimit > 0) {
    sec.rateLimit = {
      windowMs: numberEnv(process.env.A2A_RATE_LIMIT_WINDOW_MS, 60_000),
      limit: rateLimit,
    };
  }
  sec.maxInputChars = numberEnv(process.env.A2A_MAX_INPUT_CHARS, DEFAULT_MAX_INPUT_CHARS);
  sec.maxParts = numberEnv(process.env.A2A_MAX_PARTS, DEFAULT_MAX_PARTS);
  sec.maxBatch = numberEnv(process.env.A2A_MAX_BATCH, DEFAULT_MAX_BATCH);
  const trustProxy = trustProxyEnv(process.env.A2A_TRUST_PROXY);
  if (trustProxy !== undefined) sec.trustProxy = trustProxy;
  return sec;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

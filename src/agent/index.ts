import "dotenv/config";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createLogger } from "../shared/logger.js";
import { buildAgentCard } from "./agent-card.js";
import { AgentExecutor } from "./executor.js";
import { McpToolClient } from "./mcp-client.js";
import { buildServer } from "./server.js";
import { TaskStore } from "./task-store.js";

async function main() {
  const logger = createLogger("agent");

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    logger.error("ANTHROPIC_API_KEY is required (copy .env.example to .env)");
    process.exit(1);
  }

  const port = Number(process.env.A2A_PORT || 4000);
  const publicUrl = process.env.A2A_PUBLIC_URL || `http://localhost:${port}`;
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";

  // Spawn the MCP server alongside the agent. Same repo, stdio transport.
  const here = dirname(fileURLToPath(import.meta.url));
  const mcpEntry = resolve(here, "..", "mcp-server", "index.ts");
  const mcp = new McpToolClient({
    command: process.execPath, // node binary running the agent
    args: ["--import", "tsx", mcpEntry],
    logger: logger.child({ scope: "mcp-client" }),
  });
  await mcp.start();
  logger.info({ tools: (await mcp.listTools()).map((t) => t.name) }, "MCP tools loaded");

  const executor = new AgentExecutor(mcp, logger.child({ scope: "executor" }), {
    apiKey,
    model,
  });
  const tasks = new TaskStore();
  const card = buildAgentCard(publicUrl);

  const app = buildServer({ card, executor, tasks, logger });
  const server = app.listen(port, () => {
    logger.info(
      { port, publicUrl, model, agentCard: `${publicUrl}/.well-known/agent.json` },
      "A2A agent listening",
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    server.close();
    await mcp.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import type { Logger } from "../shared/logger.js";
import type {
  AgentCard,
  Artifact,
  JsonRpcRequest,
  JsonRpcResponse,
  Message,
  Task,
} from "../shared/types.js";
import type { AgentExecutor } from "./executor.js";
import type { MessageSendParamsInput } from "./rpc-schemas.js";
import {
  formatIssues,
  messageSendParamsSchema,
  tasksGetParamsSchema,
} from "./rpc-schemas.js";
import type { TaskStore } from "./task-store.js";

export interface BuildServerOpts {
  card: AgentCard;
  executor: AgentExecutor;
  tasks: TaskStore;
  logger: Logger;
}

/**
 * Builds the Express app exposing the A2A surface:
 *   GET  /.well-known/agent.json   → Agent Card
 *   POST /                         → JSON-RPC 2.0 endpoint
 *
 * Methods implemented: `message/send`, `tasks/get`.
 */
export function buildServer({ card, executor, tasks, logger }: BuildServerOpts): Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/.well-known/agent.json", (_req, res) => {
    res.json(card);
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/", async (req: Request, res: Response) => {
    const body = req.body as JsonRpcRequest;
    if (!isJsonRpc(body)) {
      res.status(400).json(rpcError(null, -32600, "Invalid JSON-RPC request"));
      return;
    }

    try {
      switch (body.method) {
        case "message/send": {
          const parsed = messageSendParamsSchema.safeParse(body.params);
          if (!parsed.success) {
            res.json(rpcError(body.id, -32602, `Invalid params: ${formatIssues(parsed.error)}`));
            return;
          }
          const task = await handleMessageSend(parsed.data, { executor, tasks, logger });
          res.json(rpcOk(body.id, task));
          return;
        }
        case "tasks/get": {
          const parsed = tasksGetParamsSchema.safeParse(body.params);
          if (!parsed.success) {
            res.json(rpcError(body.id, -32602, `Invalid params: ${formatIssues(parsed.error)}`));
            return;
          }
          const params = parsed.data;
          const task = tasks.get(params.id);
          if (!task) {
            res.json(rpcError(body.id, -32001, `Task ${params.id} not found`));
            return;
          }
          res.json(rpcOk(body.id, task));
          return;
        }
        default:
          res.json(rpcError(body.id, -32601, `Method not found: ${body.method}`));
      }
    } catch (err) {
      // The message can carry provider responses, file paths or credentials
      // from a failing upstream call, so it stays in the log.
      logger.error({ err }, "JSON-RPC handler failed");
      res.json(rpcError(body.id, -32603, "Internal error"));
    }
  });

  return app;
}

async function handleMessageSend(
  params: MessageSendParamsInput,
  ctx: { executor: AgentExecutor; tasks: TaskStore; logger: Logger },
): Promise<Task> {
  const userMessage = params.message as Message;
  const userText = userMessage.parts
    .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  if (!userText) throw new Error("user message has no text parts");

  const task = ctx.tasks.create({ contextId: userMessage.contextId, userMessage });
  ctx.tasks.setStatus(task.id, "working");

  try {
    const result = await ctx.executor.run(userText);

    const agentMessage: Message = {
      messageId: randomUUID(),
      role: "agent",
      parts: [{ kind: "text", text: result.text }],
      taskId: task.id,
      contextId: task.contextId,
    };
    ctx.tasks.appendMessage(task.id, agentMessage);

    const artifact: Artifact = {
      artifactId: randomUUID(),
      name: "answer",
      parts: [
        { kind: "text", text: result.text },
        {
          kind: "data",
          data: { toolCalls: result.toolCalls },
        },
      ],
    };
    ctx.tasks.setArtifacts(task.id, [artifact]);
    return ctx.tasks.setStatus(task.id, "completed");
  } catch (err) {
    ctx.logger.error({ err, taskId: task.id }, "task failed");
    const errorMessage: Message = {
      messageId: randomUUID(),
      role: "agent",
      parts: [{ kind: "text", text: `Agent error: ${(err as Error).message}` }],
      taskId: task.id,
      contextId: task.contextId,
    };
    return ctx.tasks.setStatus(task.id, "failed", errorMessage);
  }
}

function isJsonRpc(body: unknown): body is JsonRpcRequest {
  return (
    !!body &&
    typeof body === "object" &&
    (body as { jsonrpc?: string }).jsonrpc === "2.0" &&
    typeof (body as { method?: unknown }).method === "string"
  );
}

function rpcOk<T>(id: JsonRpcRequest["id"], result: T): JsonRpcResponse<T> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

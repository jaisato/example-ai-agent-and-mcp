import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import type { Logger } from "../shared/logger.js";
import type {
  AgentCard,
  Artifact,
  JsonRpcRequest,
  JsonRpcResponse,
  Message,
  Task,
  TaskState,
} from "../shared/types.js";
import { ExecutorAbortedError, type AgentExecutor, type ExecutorResult } from "./executor.js";
import type { MessageSendParamsInput } from "./rpc-schemas.js";
import { formatIssues, messageSendParamsSchema, tasksGetParamsSchema } from "./rpc-schemas.js";
import type { TaskStore } from "./task-store.js";

/**
 * Optional, production-oriented hardening for the A2A surface. Everything here
 * is off (or permissive) by default so the example still runs with zero config;
 * `agent/index.ts` populates it from environment variables.
 */
export interface SecurityOptions {
  /** When set, the JSON-RPC endpoint requires `Authorization: Bearer <token>`. */
  authToken?: string;
  /** When non-empty, enables CORS restricted to these origins. */
  allowedOrigins?: string[];
  /** When `max > 0`, rate-limits the JSON-RPC endpoint. */
  rateLimit?: { windowMs: number; max: number };
  /** Reject user messages longer than this many characters (default 8000). */
  maxInputChars?: number;
}

export interface BuildServerOpts {
  card: AgentCard;
  executor: AgentExecutor;
  tasks: TaskStore;
  logger: Logger;
  security?: SecurityOptions;
}

/** A client-safe error: its message and code are returned to the caller verbatim. */
class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Builds the Express app exposing the A2A surface:
 *   GET  /.well-known/agent.json   → Agent Card (public)
 *   GET  /healthz                  → health check (public)
 *   POST /                         → JSON-RPC 2.0 endpoint (optionally secured)
 *
 * Methods implemented: `message/send`, `tasks/get`.
 */
export function buildServer({ card, executor, tasks, logger, security }: BuildServerOpts): Express {
  const sec = security ?? {};
  const maxInputChars = sec.maxInputChars ?? 8000;

  const app = express();
  if (sec.allowedOrigins && sec.allowedOrigins.length > 0) {
    app.use(cors({ origin: sec.allowedOrigins }));
  }
  // strict:false so a top-level primitive - `null`, a bare string - parses
  // instead of being rejected by body-parser. It is well-formed JSON, so the
  // answer owed is -32600 (not a Request object) rather than -32700 (unparseable),
  // and only isJsonRpc below can tell the difference.
  app.use(express.json({ limit: "1mb", strict: false }));

  // Discovery + health stay public so other agents can find this one.
  app.get("/.well-known/agent.json", (_req, res) => {
    res.json(card);
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Optional middleware applied only to the JSON-RPC endpoint.
  const rpcMiddleware: RequestHandler[] = [];
  if (sec.rateLimit && sec.rateLimit.max > 0) {
    rpcMiddleware.push(
      rateLimit({
        windowMs: sec.rateLimit.windowMs,
        max: sec.rateLimit.max,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) => {
          res.status(429).json(rpcError(null, -32000, "Too many requests"));
        },
      }),
    );
  }
  if (sec.authToken) {
    rpcMiddleware.push(makeAuthMiddleware(sec.authToken));
  }

  app.post("/", ...rpcMiddleware, async (req: Request, res: Response) => {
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
          const task = await handleMessageSend(parsed.data, {
            executor,
            tasks,
            logger,
            maxInputChars,
          });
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
      if (err instanceof JsonRpcError) {
        // Validation errors are safe to surface to the caller.
        res.json(rpcError(body.id, err.code, err.message));
        return;
      }
      // Unexpected errors: the message can carry provider responses, file paths
      // or credentials from a failing upstream call, so it stays in the log and
      // the caller gets something generic.
      logger.error({ err }, "JSON-RPC handler failed");
      res.json(rpcError(body.id, -32603, "Internal error"));
    }
  });

  // Errors raised before any route runs - a body express.json() could not parse,
  // or one over the 1mb limit - never reached the handler above. Express's
  // default handler then answered them, which means an HTML page instead of the
  // JSON-RPC envelope every client here expects, carrying err.stack whenever
  // NODE_ENV is not "production".
  app.use(jsonRpcErrorHandler(logger));

  return app;
}

/**
 * Turns body-parser (and any other pre-route) failure into a JSON-RPC error
 * object. Four arguments, including the unused `next`: that arity is how Express
 * recognises an error handler.
 */
function jsonRpcErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const { type, status, statusCode } = err as {
      type?: string;
      status?: number;
      statusCode?: number;
    };

    if (type === "entity.too.large") {
      res.status(413).json(rpcError(null, -32600, "Request body too large"));
      return;
    }

    // body-parser tags a malformed JSON body as entity.parse.failed; the
    // JSON-RPC code for that is -32700. With strict parsing off, this is only
    // ever JSON that genuinely does not parse.
    if (type === "entity.parse.failed" || err instanceof SyntaxError) {
      res.status(400).json(rpcError(null, -32700, "Parse error"));
      return;
    }

    // Everything else body-parser rejects - an unsupported charset or content
    // encoding (415), an aborted or mis-declared request - is the caller's
    // input, not a fault here. Keep the status it chose and answer -32600
    // instead of logging a server error the server did not have.
    const clientStatus = status ?? statusCode;
    if (typeof clientStatus === "number" && clientStatus >= 400 && clientStatus < 500) {
      res.status(clientStatus).json(rpcError(null, -32600, "Invalid Request"));
      return;
    }

    logger.error({ err }, "unhandled request error");
    res.status(500).json(rpcError(null, -32603, "Internal error"));
  };
}

async function handleMessageSend(
  params: MessageSendParamsInput,
  ctx: { executor: AgentExecutor; tasks: TaskStore; logger: Logger; maxInputChars: number },
): Promise<Task> {
  // Shape, role and "has usable text" are all settled by the schema before the
  // request reaches here, so this body only deals with the size budget, which
  // is configuration rather than protocol.
  const userMessage: Message = params.message;
  const userText = userMessage.parts
    .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  if (!userText) throw new JsonRpcError(-32602, "user message has no text parts");
  if (userText.length > ctx.maxInputChars) {
    throw new JsonRpcError(-32602, `user message exceeds the ${ctx.maxInputChars}-character limit`);
  }

  const task = ctx.tasks.create({ contextId: userMessage.contextId, userMessage });
  ctx.tasks.setStatus(task.id, "working");

  let result: ExecutorResult;
  try {
    result = await ctx.executor.run(userText);
  } catch (err) {
    return failTask(ctx, task, err);
  }

  const agentMessage: Message = {
    messageId: randomUUID(),
    role: "agent",
    parts: [{ kind: "text", text: result.text }],
    taskId: task.id,
    contextId: task.contextId,
  };
  const artifact: Artifact = {
    artifactId: randomUUID(),
    name: "answer",
    parts: [
      { kind: "text", text: result.text },
      {
        kind: "data",
        data: {
          toolCalls: result.toolCalls,
          stopReason: result.stopReason,
          // Set when the model hit its output limit: `text` is a partial answer.
          truncated: result.truncated,
        },
      },
    ],
  };

  try {
    ctx.tasks.appendMessage(task.id, agentMessage);
    ctx.tasks.setArtifacts(task.id, [artifact]);
    return ctx.tasks.setStatus(task.id, "completed");
  } catch (err) {
    // Only reachable when retention dropped the task while the executor ran
    // (an unfinished task outliving A2A_ACTIVE_TASK_GRACE_MS). The answer
    // exists, so the caller gets it - detached from the store, so it cannot be
    // fetched again via tasks/get, which is the lesser loss.
    ctx.logger.warn({ err, taskId: task.id }, "task evicted while in flight; answering anyway");
    return {
      ...task,
      status: { state: "completed", timestamp: nowIso() },
      history: [...task.history, agentMessage],
      artifacts: [artifact],
    };
  }
}

/**
 * Records an executor failure on the task. The real error stays in the log and
 * the client gets a generic message, except for a deadline, which is safe to
 * name and useful to know. A canceled run maps to the `canceled` state so
 * `tasks/cancel` only has to abort the signal.
 */
function failTask(ctx: { tasks: TaskStore; logger: Logger }, task: Task, err: unknown): Task {
  let state: TaskState = "failed";
  let text = "Agent error: the request could not be completed.";
  if (err instanceof ExecutorAbortedError && err.reason === "timeout") {
    ctx.logger.warn({ taskId: task.id, reason: err.message }, "task timed out");
    text = "Agent error: the request timed out before an answer was produced.";
  } else if (err instanceof ExecutorAbortedError) {
    ctx.logger.info({ taskId: task.id }, "task canceled");
    state = "canceled";
    text = "The request was canceled.";
  } else {
    ctx.logger.error({ err, taskId: task.id }, "task failed");
  }

  const statusMessage: Message = {
    messageId: randomUUID(),
    role: "agent",
    parts: [{ kind: "text", text }],
    taskId: task.id,
    contextId: task.contextId,
  };
  try {
    return ctx.tasks.setStatus(task.id, state, statusMessage);
  } catch (storeErr) {
    // The task was evicted mid-flight (see above). Answer from the copy we
    // hold instead of turning a reported failure into an internal error.
    ctx.logger.warn({ err: storeErr, taskId: task.id }, "task evicted while in flight");
    return { ...task, status: { state, timestamp: nowIso(), message: statusMessage } };
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeAuthMiddleware(expected: string): RequestHandler {
  return (req, res, next) => {
    const header = req.headers.authorization ?? "";
    const presented = /^Bearer (.+)$/.exec(header)?.[1];
    if (presented === undefined || !safeEqual(presented, expected)) {
      res.status(401).json(rpcError(null, -32000, "Unauthorized"));
      return;
    }
    next();
  };
}

/**
 * Constant-time string comparison. Hashing both inputs to fixed-length digests
 * first means the comparison length is constant regardless of input length, so
 * it neither leaks the token length via timing nor throws on a length mismatch.
 */
function safeEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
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

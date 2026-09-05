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

/** Longest accepted `JSON.stringify(params.message)`, in characters. */
export const DEFAULT_MAX_INPUT_CHARS = 8000;
/** Most parts accepted in one user message. */
export const DEFAULT_MAX_PARTS = 16;
/** Most calls accepted in one JSON-RPC batch. */
export const DEFAULT_MAX_BATCH = 20;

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
  /** When `limit > 0`, rate-limits the JSON-RPC endpoint. */
  rateLimit?: { windowMs: number; limit: number };
  /**
   * Reject a user message whose JSON serialisation is longer than this many
   * characters (default DEFAULT_MAX_INPUT_CHARS). Measured on the whole
   * message rather than on its text alone, so data parts count too.
   */
  maxInputChars?: number;
  /** Reject a user message with more parts than this (default DEFAULT_MAX_PARTS). */
  maxParts?: number;
  /** Reject a JSON-RPC batch with more calls than this (default DEFAULT_MAX_BATCH). */
  maxBatch?: number;
  /**
   * Express's `trust proxy` setting. Behind a reverse proxy the rate limiter
   * otherwise keys every request on the proxy's address.
   */
  trustProxy?: boolean | number | string;
}

/** Answers `/readyz`: whether the agent can serve a request right now, and if not, why. */
export type ReadinessProbe = () => { ready: true } | { ready: false; reason: string };

export interface BuildServerOpts {
  card: AgentCard;
  executor: AgentExecutor;
  tasks: TaskStore;
  logger: Logger;
  security?: SecurityOptions;
  /** Defaults to "always ready". `agent/index.ts` wires the MCP connection state in. */
  readiness?: ReadinessProbe;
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

type RpcId = JsonRpcRequest["id"];

interface RpcContext {
  executor: AgentExecutor;
  tasks: TaskStore;
  logger: Logger;
  maxInputChars: number;
  maxParts: number;
}

/**
 * Builds the Express app exposing the A2A surface:
 *   GET  /.well-known/agent.json   → Agent Card (public)
 *   GET  /healthz                  → liveness: the process answers (public)
 *   GET  /readyz                   → readiness: dependencies are up (public)
 *   POST /                         → JSON-RPC 2.0 endpoint (optionally secured)
 *
 * Methods implemented: `message/send`, `tasks/get`.
 *
 * HTTP status policy: the HTTP layer only reports transport outcomes. A body
 * that reached the JSON-RPC layer is always answered 200 with a JSON-RPC
 * envelope - success or error object, including -32700 and -32600 - so a
 * client can dispatch on the envelope alone. Only failures that happen before
 * the JSON-RPC layer keep an HTTP error status: 401 (auth), 429 (rate limit),
 * 413 (body too large), 415 (unsupported charset) and 500 (a fault here).
 * Those still carry a JSON-RPC error body, with the request id where it is
 * known, so no client ever has to parse HTML.
 */
export function buildServer({
  card,
  executor,
  tasks,
  logger,
  security,
  readiness,
}: BuildServerOpts): Express {
  const sec = security ?? {};
  const isReady: ReadinessProbe = readiness ?? (() => ({ ready: true }));
  const maxBatch = sec.maxBatch ?? DEFAULT_MAX_BATCH;
  const ctx: RpcContext = {
    executor,
    tasks,
    logger,
    maxInputChars: sec.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS,
    maxParts: sec.maxParts ?? DEFAULT_MAX_PARTS,
  };

  const app = express();
  if (sec.trustProxy !== undefined) app.set("trust proxy", sec.trustProxy);
  if (sec.allowedOrigins && sec.allowedOrigins.length > 0) {
    app.use(cors({ origin: sec.allowedOrigins }));
  }

  // Discovery + health stay public so other agents can find this one.
  app.get("/.well-known/agent.json", (_req, res) => {
    res.json(card);
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Liveness and readiness are different questions: a process whose MCP child
  // is down should stay up (it reconnects) but stop receiving traffic.
  app.get("/readyz", (_req, res) => {
    const state = isReady();
    if (state.ready) {
      res.json({ status: "ok" });
      return;
    }
    res.status(503).json({ status: "unavailable", reason: state.reason });
  });

  // Optional middleware applied only to the JSON-RPC endpoint. Both run before
  // the body is parsed: an unauthenticated or rate-limited caller should not
  // get to spend this process's time (or a megabyte of its memory) on JSON.
  const rpcMiddleware: RequestHandler[] = [];
  if (sec.rateLimit && sec.rateLimit.limit > 0) {
    rpcMiddleware.push(
      rateLimit({
        windowMs: sec.rateLimit.windowMs,
        limit: sec.rateLimit.limit,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req, res) => {
          res.status(429).json(rpcError(idOf(req), -32000, "Too many requests"));
        },
      }),
    );
  }
  if (sec.authToken) {
    rpcMiddleware.push(makeAuthMiddleware(sec.authToken));
  }

  // strict:false so a top-level primitive - `null`, a bare string - parses
  // instead of being rejected by body-parser. It is well-formed JSON, so the
  // answer owed is -32600 (not a Request object) rather than -32700
  // (unparseable), and only parseCall below can tell the difference.
  const jsonBody = express.json({ limit: "1mb", strict: false });

  app.post(
    "/",
    ...rpcMiddleware,
    jsonBody,
    asyncHandler(async (req, res) => {
      const body: unknown = req.body;

      if (Array.isArray(body)) {
        const calls = body as unknown[];
        if (calls.length === 0) {
          res.json(rpcError(null, -32600, "Invalid Request: empty batch"));
          return;
        }
        if (calls.length > maxBatch) {
          res.json(rpcError(null, -32600, `Invalid Request: batch exceeds ${maxBatch} calls`));
          return;
        }
        const settled = await Promise.all(calls.map((call) => dispatch(call, ctx)));
        const responses = settled.filter((r): r is JsonRpcResponse => r !== undefined);
        // A batch of notifications only gets no response at all.
        if (responses.length === 0) {
          res.status(204).end();
          return;
        }
        res.json(responses);
        return;
      }

      const response = await dispatch(body, ctx);
      if (response === undefined) {
        res.status(204).end();
        return;
      }
      res.json(response);
    }),
  );

  // Errors raised before any route runs - a body express.json() could not parse,
  // or one over the 1mb limit - never reached the handler above. Express's
  // default handler then answered them, which means an HTML page instead of the
  // JSON-RPC envelope every client here expects, carrying err.stack whenever
  // NODE_ENV is not "production".
  app.use(jsonRpcErrorHandler(logger));

  return app;
}

/**
 * Express 4 does not await route handlers, so a rejected promise from an async
 * one leaves the request hanging until the client gives up. Route rejections
 * into the error handler instead.
 */
function asyncHandler(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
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

    // Transport-level: the body never reached the JSON-RPC layer.
    if (type === "entity.too.large") {
      res.status(413).json(rpcError(null, -32600, "Request body too large"));
      return;
    }

    // body-parser tags a malformed JSON body as entity.parse.failed; the
    // JSON-RPC code for that is -32700. With strict parsing off, this is only
    // ever JSON that genuinely does not parse. It is a JSON-RPC-level error,
    // so it travels with HTTP 200 like every other envelope.
    if (type === "entity.parse.failed" || err instanceof SyntaxError) {
      res.json(rpcError(null, -32700, "Parse error"));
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

type ParsedCall =
  | { ok: true; request: JsonRpcRequest; notification: boolean }
  | { ok: false; error: JsonRpcResponse };

/**
 * Validates one JSON-RPC Request object. A member `id` that is absent makes
 * the call a notification; an `id` that is present but not a string, number
 * or null is an invalid Request. Per the spec, an invalid Request is answered
 * with `id: null`, since the id could not be trusted.
 */
function parseCall(raw: unknown): ParsedCall {
  const invalid = (detail: string): ParsedCall => ({
    ok: false,
    error: rpcError(null, -32600, `Invalid Request: ${detail}`),
  });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalid("not a Request object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.jsonrpc !== "2.0") return invalid('jsonrpc must be "2.0"');
  if (typeof obj.method !== "string") return invalid("method must be a string");
  const notification = !("id" in obj);
  if (!notification && !isValidId(obj.id)) return invalid("id must be a string, a number or null");
  if (obj.params !== undefined && (typeof obj.params !== "object" || obj.params === null)) {
    return invalid("params must be an object or an array");
  }
  return {
    ok: true,
    notification,
    request: {
      jsonrpc: "2.0",
      id: notification ? null : (obj.id as RpcId),
      method: obj.method,
      params: obj.params,
    },
  };
}

function isValidId(id: unknown): id is RpcId {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

/**
 * Runs one call and returns the response owed for it: an envelope for a
 * request, nothing for a notification - which is still processed, and whose
 * outcome is logged rather than answered, as the spec requires.
 */
async function dispatch(raw: unknown, ctx: RpcContext): Promise<JsonRpcResponse | undefined> {
  const parsed = parseCall(raw);
  if (!parsed.ok) return parsed.error;

  const response = await callMethod(parsed.request, ctx);
  if (parsed.notification) {
    if ("error" in response) {
      ctx.logger.debug(
        { method: parsed.request.method, code: response.error.code },
        "notification failed; no response sent",
      );
    }
    return undefined;
  }
  return response;
}

async function callMethod(request: JsonRpcRequest, ctx: RpcContext): Promise<JsonRpcResponse> {
  const { id, method, params } = request;
  try {
    switch (method) {
      case "message/send": {
        const parsed = messageSendParamsSchema.safeParse(params);
        if (!parsed.success) {
          return rpcError(id, -32602, `Invalid params: ${formatIssues(parsed.error)}`);
        }
        return rpcOk(id, await handleMessageSend(parsed.data, ctx));
      }
      case "tasks/get": {
        const parsed = tasksGetParamsSchema.safeParse(params);
        if (!parsed.success) {
          return rpcError(id, -32602, `Invalid params: ${formatIssues(parsed.error)}`);
        }
        const task = ctx.tasks.get(parsed.data.id);
        if (!task) return rpcError(id, -32001, `Task ${parsed.data.id} not found`);
        return rpcOk(id, task);
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (err instanceof JsonRpcError) {
      // Validation errors are safe to surface to the caller.
      return rpcError(id, err.code, err.message);
    }
    // Unexpected errors: the message can carry provider responses, file paths
    // or credentials from a failing upstream call, so it stays in the log and
    // the caller gets something generic.
    ctx.logger.error({ err, method }, "JSON-RPC handler failed");
    return rpcError(id, -32603, "Internal error");
  }
}

async function handleMessageSend(params: MessageSendParamsInput, ctx: RpcContext): Promise<Task> {
  // Shape, role and "has usable text" are all settled by the schema before the
  // request reaches here, so this body only deals with the size budget, which
  // is configuration rather than protocol.
  const userMessage: Message = params.message;
  if (userMessage.parts.length > ctx.maxParts) {
    throw new JsonRpcError(-32602, `user message has more than ${ctx.maxParts} parts`);
  }
  // Measured on the serialised message: a data part can be as large as any
  // text, and the whole message is what gets stored with the task.
  const size = JSON.stringify(userMessage).length;
  if (size > ctx.maxInputChars) {
    throw new JsonRpcError(-32602, `user message exceeds the ${ctx.maxInputChars}-character limit`);
  }
  const userText = userMessage.parts
    .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();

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
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer realm="a2a"')
        .json(rpcError(idOf(req), -32000, "Unauthorized"));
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

/**
 * The request id to echo from middleware that answers before the handler. The
 * body is parsed after auth and rate limiting, so this is usually `null` -
 * which the spec allows when the id cannot be determined - but if a body is
 * already there (another parser mounted earlier), its id is used.
 */
function idOf(req: Request): RpcId {
  const body: unknown = req.body;
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const id = (body as { id?: unknown }).id;
    if (isValidId(id)) return id;
  }
  return null;
}

function rpcOk<T>(id: RpcId, result: T): JsonRpcResponse<T> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

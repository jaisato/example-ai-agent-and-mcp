import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import cors from "cors";
import rateLimit, {
  MemoryStore,
  type AugmentedRequest,
  type RateLimitInfo,
  type Store,
} from "express-rate-limit";
import type { Logger } from "../shared/logger.js";
import type {
  AgentCard,
  Artifact,
  JsonRpcRequest,
  JsonRpcResponse,
  Message,
  StreamResult,
  Task,
  TaskState,
} from "../shared/types.js";
import {
  ExecutorAbortedError,
  type AgentExecutor,
  type ExecutorEvent,
  type ExecutorResult,
  type HistoryTurn,
} from "./executor.js";
import { buildHistory, type ContextLimits } from "./history.js";
import type { MessageSendParamsInput } from "./rpc-schemas.js";
import {
  formatIssues,
  messageSendParamsSchema,
  tasksCancelParamsSchema,
  tasksGetParamsSchema,
} from "./rpc-schemas.js";
import { requestIdMiddleware, scopeOf, type RequestScope } from "./request-id.js";
import { RunRegistry } from "./runs.js";
import {
  artifactChunk,
  artifactFinal,
  DEFAULT_KEEP_ALIVE_MS,
  openSse,
  progressMessage,
  statusUpdate,
} from "./stream.js";
import {
  InvalidTaskTransition,
  TERMINAL_STATES,
  UnknownTask,
  type TaskStore,
} from "./task-store.js";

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
  /**
   * When `limit > 0`, rate-limits the JSON-RPC endpoint.
   *
   * `store` replaces the in-process counter. One process counts only its own
   * traffic, so a deployment behind several replicas hands each caller the
   * limit once per replica; a shared store (Redis, say) makes the window one
   * window. It is also what lets a test drive two requests through the
   * reservation in a chosen order.
   */
  rateLimit?: { windowMs: number; limit: number; store?: Store };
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

/** Tuning for `message/stream`; the defaults are right for anything but tests. */
export interface StreamingOptions {
  /** Interval between SSE keep-alive comments (default DEFAULT_KEEP_ALIVE_MS). */
  keepAliveMs?: number;
}

/**
 * How much of a conversation is replayed to the model on a follow-up message.
 * Either bound at `0` turns continuity off: every message is answered on its
 * own, as it was before contexts were loaded at all.
 */
export type ContextOptions = ContextLimits;

/**
 * Answers `/readyz`: whether the agent can serve a request right now, and if
 * not, why. `details` is reported either way - with several tool servers,
 * "not ready" is not useful until it says which one is down.
 */
export type ReadinessProbe = () =>
  | { ready: true; details?: Record<string, unknown> }
  | { ready: false; reason: string; details?: Record<string, unknown> };

export interface BuildServerOpts {
  card: AgentCard;
  executor: AgentExecutor;
  tasks: TaskStore;
  logger: Logger;
  security?: SecurityOptions;
  streaming?: StreamingOptions;
  context?: ContextOptions;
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
  /** Bound to this request's id, so every line of its work is correlatable. */
  logger: Logger;
  /** Recorded on the task, so `tasks/get` can produce it after the log rolls. */
  requestId: string;
  /** The executor runs in flight, so a task can be stopped by id. */
  runs: RunRegistry;
  maxInputChars: number;
  maxParts: number;
  keepAliveMs: number;
  context: ContextLimits;
}

/**
 * Builds the Express app exposing the A2A surface:
 *   GET  /.well-known/agent.json   → Agent Card (public)
 *   GET  /healthz                  → liveness: the process answers (public)
 *   GET  /readyz                   → readiness: dependencies are up (public)
 *   POST /                         → JSON-RPC 2.0 endpoint (optionally secured)
 *
 * Methods implemented: `message/send`, `message/stream` (SSE), `tasks/get`,
 * `tasks/cancel`.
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
  streaming,
  context,
  readiness,
}: BuildServerOpts): Express {
  const sec = security ?? {};
  const isReady: ReadinessProbe = readiness ?? (() => ({ ready: true }));
  const maxBatch = sec.maxBatch ?? DEFAULT_MAX_BATCH;
  const runs = new RunRegistry();
  /** Everything a request handler needs that is the same for every request. */
  const shared = {
    executor,
    tasks,
    runs,
    maxInputChars: sec.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS,
    maxParts: sec.maxParts ?? DEFAULT_MAX_PARTS,
    keepAliveMs: streaming?.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS,
    context: context ?? {},
  };
  /** ...and the two things that are not: this request's id and its logger. */
  const contextFor = (scope: RequestScope): RpcContext => ({ ...shared, ...scope });

  const app = express();
  // Express adds "X-Powered-By: Express" to every response - the 401s, 429s and
  // 404s of anyone probing the endpoint included - which tells them which
  // framework, and so which advisories, to try. The Express security best
  // practices start by turning it off.
  app.disable("x-powered-by");
  if (sec.trustProxy !== undefined) app.set("trust proxy", sec.trustProxy);
  if (sec.allowedOrigins && sec.allowedOrigins.length > 0) {
    app.use(cors({ origin: sec.allowedOrigins }));
  }
  // First, so that every response - a 401, a 429, a health check - carries the
  // header and every log line of the request carries the id.
  app.use(requestIdMiddleware(logger));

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
    const details = state.details ? { details: state.details } : {};
    if (state.ready) {
      res.json({ status: "ok", ...details });
      return;
    }
    res.status(503).json({ status: "unavailable", reason: state.reason, ...details });
  });

  // Optional middleware applied only to the JSON-RPC endpoint. Both run before
  // the body is parsed: an unauthenticated or rate-limited caller should not
  // get to spend this process's time (or a megabyte of its memory) on JSON.
  const rpcMiddleware: RequestHandler[] = [];
  // Held so a batch can be charged for the calls it carries. The middleware
  // runs before the body is parsed - on purpose: a caller over its limit must
  // not get to spend a megabyte of this process's memory on JSON - so by the
  // time the batch is known, its one hit has already been counted. Without the
  // rest, a limit of one request a window still bought DEFAULT_MAX_BATCH model
  // executions, and a batch of notifications bought them without even waiting
  // for an answer.
  const limiterStore =
    sec.rateLimit && sec.rateLimit.limit > 0
      ? (sec.rateLimit.store ?? new MemoryStore())
      : undefined;
  if (sec.rateLimit && sec.rateLimit.limit > 0) {
    rpcMiddleware.push(
      rateLimit({
        windowMs: sec.rateLimit.windowMs,
        // Named rather than left as `true`, which resolves to this: the draft
        // decides which header carries `remaining`, and batchFits() below has
        // to correct that header itself.
        standardHeaders: "draft-6",
        limit: sec.rateLimit.limit,
        legacyHeaders: false,
        store: limiterStore,
        handler: (req, res) => {
          res.status(429).json(rpcError(idOf(req), -32000, "Too many requests"));
        },
      }),
    );
  }

  /** Seconds until the window resets, as the limiter's own headers count them. */
  function resetSeconds(state: RateLimitInfo): number {
    const windowMs = sec.rateLimit?.windowMs ?? 0;
    if (!(state.resetTime instanceof Date)) return Math.ceil(windowMs / 1000);

    return Math.max(0, Math.ceil((state.resetTime.getTime() - Date.now()) / 1000));
  }

  /**
   * Charges a batch for the calls beyond the first, and says whether it fits.
   *
   * Refused rather than merely counted: a batch that does not fit costs
   * nothing to reject and everything to run, and the caller learns the same
   * thing it would have learnt one call at a time.
   *
   * The headers are the caller's copy of all this, and they were written by the
   * middleware before the batch was known - from its single hit. A batch of
   * three against a limit of three therefore went out saying two requests were
   * still available, and the next one was rejected; and a batch refused here
   * never reached the limiter's own handler, so it carried no Retry-After at
   * all. Both are put right on the way out.
   *
   * Charged first and judged afterwards, on the total the charge produced.
   * Asking `state.remaining` and then incrementing is a check against a
   * snapshot the middleware took, and two batches from one key race through
   * it: against a limit of three, two two-call batches each read a remaining
   * of two and one, each found room for its extra call, and four model
   * executions ran on a budget of three. Reserving first makes the store the
   * one place that decides - whoever's increment crosses the limit sees it in
   * its own answer - and a reservation that does not fit is handed straight
   * back, so a refused batch leaves the count exactly as it found it.
   */
  async function batchFits(req: Request, res: Response, calls: number): Promise<boolean> {
    // The middleware puts this there when it lets the request through; without
    // a limiter there is nothing to charge and every batch fits.
    const state: RateLimitInfo | undefined = (req as AugmentedRequest).rateLimit;
    if (!limiterStore || !state) return true;

    const extra = calls - 1;
    if (extra <= 0) return true;

    let total = state.used;
    for (let i = 0; i < extra; i++) {
      total = (await limiterStore.increment(state.key)).totalHits;
    }

    if (total > state.limit) {
      // Hand every unit of this reservation back: the batch is not running, so
      // it must not hold quota that another caller could have used.
      for (let i = 0; i < extra; i++) await limiterStore.decrement(state.key);
      // What the caller is missing is when a batch this size would fit, which
      // is the reset.
      res.setHeader("Retry-After", String(resetSeconds(state)));

      return false;
    }

    res.setHeader("RateLimit-Remaining", String(Math.max(0, state.limit - total)));

    return true;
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
      const ctx = contextFor(scopeOf(req, logger));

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
        if (!(await batchFits(req, res, calls.length))) {
          res.status(429).json(rpcError(null, -32000, "Too many requests"));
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

      // A streamed answer takes over the response: it is SSE, not one JSON
      // document, so it cannot share the batch path above or the envelope path
      // below. Only a request (with an id) can be streamed - a notification has
      // nobody to stream to and is refused by callMethod like any other.
      const parsed = parseCall(body);
      if (parsed.ok && !parsed.notification && parsed.request.method === "message/stream") {
        await handleMessageStream(parsed.request, ctx, res);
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
      case "message/stream":
        // Only reachable inside a batch or as a notification: a stream needs a
        // response of its own to flow through (see buildServer).
        return rpcError(
          id,
          -32600,
          "Invalid Request: message/stream must be a single request, not batched or a notification",
        );
      case "tasks/get": {
        const parsed = tasksGetParamsSchema.safeParse(params);
        if (!parsed.success) {
          return rpcError(id, -32602, `Invalid params: ${formatIssues(parsed.error)}`);
        }
        const task = ctx.tasks.get(parsed.data.id);
        if (!task) return rpcError(id, -32001, `Task ${parsed.data.id} not found`);
        return rpcOk(id, task);
      }
      case "tasks/cancel": {
        const parsed = tasksCancelParamsSchema.safeParse(params);
        if (!parsed.success) {
          return rpcError(id, -32602, `Invalid params: ${formatIssues(parsed.error)}`);
        }
        return rpcOk(id, handleTasksCancel(parsed.data.id, ctx));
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

/**
 * `tasks/cancel`: stop a task that is still running and record it as `canceled`.
 *
 * The state machine decides what "cancelable" means - only `submitted` and
 * `working` lead to `canceled` - so a finished task is refused with A2A's
 * `-32002` rather than silently re-marked, and an id the store does not hold
 * (or no longer holds) is `-32001`, the same answer `tasks/get` gives.
 *
 * The store is written first and the run aborted second: recording the decision
 * must not depend on the run being in *this* process. When it is, the abort
 * unblocks the in-flight `message/send` or `message/stream`, whose executor
 * raises `ExecutorAbortedError("canceled")`; `failTask` then finds the terminal
 * state already stored and returns it, so the caller of the original request
 * receives the canceled task rather than an error.
 */
function handleTasksCancel(taskId: string, ctx: RpcContext): Task {
  let canceled: Task;
  try {
    canceled = ctx.tasks.cancel(taskId, cancelMessage(taskId, ctx.tasks.get(taskId)?.contextId));
  } catch (err) {
    if (err instanceof UnknownTask) throw new JsonRpcError(-32001, `Task ${taskId} not found`);
    if (err instanceof InvalidTaskTransition) {
      throw new JsonRpcError(-32002, `Task ${taskId} is not cancelable: it is already ${err.from}`);
    }
    throw err;
  }
  const aborted = ctx.runs.abort(taskId, "tasks/cancel");
  // `aborted: false` is normal, not an error: the task had not started running
  // here, or another replica holds it.
  ctx.logger.info({ taskId, aborted }, "task canceled by request");
  return canceled;
}

function cancelMessage(taskId: string, contextId?: string): Message {
  return {
    messageId: randomUUID(),
    role: "agent",
    parts: [{ kind: "text", text: "The request was canceled." }],
    taskId,
    ...(contextId ? { contextId } : {}),
  };
}

/** What a validated `message/send` or `message/stream` request asks for. */
interface PreparedMessage {
  userMessage: Message;
  userText: string;
  /** The conversation this turn belongs to; undefined starts a new one. */
  contextId?: string;
  /** Earlier turns of that conversation, already bounded. */
  history: HistoryTurn[];
}

/**
 * Applies the size budget to a message the schema already accepted, and
 * resolves the conversation it continues. Shape, role and "has usable text"
 * are settled by the schema before the request reaches here, so this only
 * deals with configuration and context rather than protocol.
 *
 * The history is read *before* the new task exists, so this turn's own user
 * message is not fed back to the model as though it had already been asked.
 */
function prepareMessage(params: MessageSendParamsInput, ctx: RpcContext): PreparedMessage {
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

  const contextId = resolveContextId(userMessage, ctx);
  const history = contextId ? buildHistory(ctx.tasks.listByContext(contextId), ctx.context) : [];
  return { userMessage, userText, contextId, history };
}

/**
 * Which conversation a message belongs to.
 *
 * An explicit `contextId` wins - it is the caller saying so, and a `contextId`
 * the agent has never seen simply starts a conversation under that id rather
 * than being rejected: the ids are the caller's to choose, and refusing one
 * would make a client that generates its own ids unable to talk to us at all.
 * Failing that, a `taskId` naming a task we still hold identifies the
 * conversation that task belongs to. Neither: a fresh context.
 */
function resolveContextId(message: Message, ctx: RpcContext): string | undefined {
  if (message.contextId) return message.contextId;
  if (message.taskId) return ctx.tasks.get(message.taskId)?.contextId;
  return undefined;
}

async function handleMessageSend(params: MessageSendParamsInput, ctx: RpcContext): Promise<Task> {
  const prepared = prepareMessage(params, ctx);

  const task = ctx.tasks.create({
    contextId: prepared.contextId,
    userMessage: prepared.userMessage,
    metadata: { requestId: ctx.requestId },
  });
  try {
    ctx.tasks.setStatus(task.id, "working");
  } catch (err) {
    // The write after `create`, which is a second trip to the store and can
    // fail on its own - a SQLite file locked in between is enough. Left to
    // propagate it was a -32603 over a task sitting in `submitted`: an active
    // state, so retention holds it for the whole grace period, and for ever
    // with A2A_ACTIVE_TASK_GRACE_MS at 0. The run has not started, so there is
    // nothing to stop; what is needed is the terminal state, which is the same
    // thing the completion write below asks failTask for.
    return failTask(ctx, task, err);
  }

  const run = ctx.runs.start(task.id);
  let result: ExecutorResult;
  try {
    result = await ctx.executor.run(prepared.userText, {
      signal: run.signal,
      history: prepared.history,
      logger: ctx.logger,
    });
  } catch (err) {
    return failTask(ctx, task, err);
  } finally {
    ctx.runs.finish(task.id);
  }

  try {
    return completeTask(ctx, task, result).task;
  } catch (err) {
    // The store would not record the answer. Left to propagate, this became a
    // -32603 while the run was already gone and the task stayed `working` for
    // as long as the store kept it - for ever with A2A_ACTIVE_TASK_GRACE_MS at
    // 0, since a task that never leaves an active state is never swept. The
    // streaming path already ends such a run at `failed`; so does this one.
    return failTask(ctx, task, err);
  }
}

/**
 * `message/stream`: the same work as `message/send`, delivered as it happens.
 *
 * The response is an SSE stream whose every `data:` line is a JSON-RPC response
 * envelope carrying the request's `id`, so a client can correlate the stream
 * with the call that opened it. The events, in order:
 *
 *   1. the `Task` itself, in state `submitted` - the client learns its id and
 *      contextId before any work starts;
 *   2. a `status-update` for `working`, and one per tool call in between,
 *      carrying an interim agent message;
 *   3. `artifact-update` chunks as the model streams its answer;
 *   4. the complete `artifact-update` (`lastChunk: true`) when the run succeeded;
 *   5. the terminal `status-update` (`completed`, `failed` or `canceled`) with
 *      `final: true`, which is always the last event.
 *
 * A client that hangs up aborts the run, and the task ends `canceled`.
 */
async function handleMessageStream(
  request: JsonRpcRequest,
  ctx: RpcContext,
  res: Response,
): Promise<void> {
  const { id } = request;
  const parsed = messageSendParamsSchema.safeParse(request.params);
  if (!parsed.success) {
    res.json(rpcError(id, -32602, `Invalid params: ${formatIssues(parsed.error)}`));
    return;
  }
  let prepared: PreparedMessage;
  let task: Task;
  try {
    prepared = prepareMessage(parsed.data, ctx);
    task = ctx.tasks.create({
      contextId: prepared.contextId,
      userMessage: prepared.userMessage,
      metadata: { requestId: ctx.requestId },
    });
  } catch (err) {
    // Nothing has been streamed yet, so the error travels as a plain envelope.
    if (err instanceof JsonRpcError) {
      res.json(rpcError(id, err.code, err.message));
      return;
    }
    ctx.logger.error({ err, method: "message/stream" }, "JSON-RPC handler failed");
    res.json(rpcError(id, -32603, "Internal error"));
    return;
  }

  const sse = openSse(res, { keepAliveMs: ctx.keepAliveMs });
  const emit = (result: StreamResult) => sse.send(rpcOk(id, result));
  emit(task);

  const run = ctx.runs.start(task.id);
  // The client is gone: there is nobody left to answer, so stop paying for the
  // run. Going through the registry means a run already finished (and removed)
  // is not aborted, and that the reason reads the same as a `tasks/cancel`.
  res.on("close", () => {
    ctx.runs.abort(task.id, "client disconnected");
  });

  // Ends the stream on a failure, and stays on the stream to do it. failTask
  // rethrows when the store still holds the task and simply would not write,
  // and by here the response is committed to SSE: an exception out of this
  // handler reaches express with the headers long sent, so it could answer
  // nothing and the client would be left holding an open stream that never
  // ends. The error envelope goes down the stream instead, which is a line the
  // client is already reading.
  const endWith = (err: unknown) => {
    try {
      emit(statusUpdate(failTask(ctx, task, err), true));
    } catch (storeErr) {
      ctx.logger.error({ err: storeErr, taskId: task.id }, "could not record the task outcome");
      sse.send(rpcError(id, -32603, "Internal error"));
    }
  };

  try {
    let working: Task;
    try {
      working = ctx.tasks.setStatus(task.id, "working");
      emit(statusUpdate(working, false));
    } catch (err) {
      // The same second trip to the store the non-streaming path guards, and
      // the same outcome without a guard: the task stays in `submitted`, an
      // active state retention never sweeps, and here the exception would have
      // left through the finally below - closing the stream on a client that
      // was told a task had started and never told how it ended. The stream is
      // open, so it hears about it the way it hears about any other failure.
      endWith(err);

      return;
    }

    const artifactId = randomUUID();
    let appendNext = false;
    const onEvent = (event: ExecutorEvent) => {
      switch (event.type) {
        case "turn_start":
          appendNext = false;
          break;
        case "text":
          emit(artifactChunk(task, artifactId, event.delta, appendNext));
          appendNext = true;
          break;
        case "tool_call":
          emit(
            statusUpdate(working, false, {
              message: progressMessage(task, `Calling tool ${event.name}`),
              metadata: { tool: event.name },
            }),
          );
          break;
        case "tool_result":
          break;
      }
    };

    let result: ExecutorResult;
    try {
      result = await ctx.executor.run(prepared.userText, {
        signal: run.signal,
        onEvent,
        history: prepared.history,
        logger: ctx.logger,
      });
    } catch (err) {
      endWith(err);
      return;
    }
    let done: { task: Task; artifact: Artifact };
    try {
      done = completeTask(ctx, task, result, artifactId);
    } catch (err) {
      // The store would not record the answer. The stream is open, so the
      // client hears about it the same way it hears about an executor failure.
      endWith(err);
      return;
    }
    if (done.task.status.state === "completed") emit(artifactFinal(done.task, done.artifact));
    emit(statusUpdate(done.task, true));
  } finally {
    ctx.runs.finish(task.id);
    sse.close();
  }
}

/**
 * Records the executor's answer on the task: agent message, artifact,
 * `completed`. Returns the task as stored, or - when the store dropped the task
 * while the executor ran (an unfinished task outliving A2A_ACTIVE_TASK_GRACE_MS)
 * - a detached copy carrying the answer, so the caller still gets it even
 * though `tasks/get` no longer will.
 *
 * A task already in a terminal state keeps it: a `tasks/cancel` that landed
 * just as the model finished means the answer is not wanted, and the state
 * machine forbids resurrecting a finished task in any case.
 *
 * A store that simply could not write - rather than one that no longer holds
 * the task - throws out of here. That is not eviction, and answering
 * `completed` for a task the store still has in `working` is a state no
 * subsequent `tasks/get` would agree with.
 */
function completeTask(
  ctx: RpcContext,
  task: Task,
  result: ExecutorResult,
  artifactId = randomUUID(),
): { task: Task; artifact: Artifact } {
  const agentMessage: Message = {
    messageId: randomUUID(),
    role: "agent",
    parts: [{ kind: "text", text: result.text }],
    taskId: task.id,
    contextId: task.contextId,
  };
  const artifact: Artifact = {
    artifactId,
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
    // What the answer cost, cache hits included. On the artifact rather than in
    // the data part because it is about how the answer was produced, not part
    // of it - and a caller adding up spend wants one place to read, not a
    // search through parts.
    metadata: { usage: result.usage },
  };

  const current = ctx.tasks.get(task.id);
  if (current && TERMINAL_STATES.has(current.status.state)) {
    ctx.logger.info(
      { taskId: task.id, state: current.status.state },
      "answer discarded: the task had already finished",
    );
    return { task: current, artifact };
  }

  try {
    // One call, so a store that fails part way does not leave the answer on a
    // task that never reached `completed`: the catch below then marks it
    // `failed`, and that task carries both the failure the client is shown and
    // an answer buildHistory replays into every later turn.
    return { task: ctx.tasks.complete(task.id, agentMessage, [artifact]), artifact };
  } catch (err) {
    // Retention swept the task while the executor ran. The answer is real and
    // `tasks/get` will not serve it, so hand back a detached copy.
    if (err instanceof UnknownTask) {
      ctx.logger.warn({ err, taskId: task.id }, "task evicted while in flight; answering anyway");
      return {
        task: {
          ...task,
          status: { state: "completed", timestamp: nowIso() },
          history: [...task.history, agentMessage],
          artifacts: [artifact],
        },
        artifact,
      };
    }

    // A `tasks/cancel` landed between the read above and these writes.
    const stored = ctx.tasks.get(task.id);
    if (stored && TERMINAL_STATES.has(stored.status.state)) {
      ctx.logger.info(
        { taskId: task.id, state: stored.status.state },
        "answer discarded: the task finished while it was being written",
      );
      return { task: stored, artifact };
    }

    // Anything else is the store refusing to write - a full disk, a locked
    // SQLite file. The task is still there and still `working`, so reporting
    // `completed` would hand the client a state no later tasks/get agrees
    // with. Let it travel as the failure it is.
    throw err;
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
    // Someone else already wrote a terminal state - `tasks/cancel` records
    // `canceled` the moment it aborts the run, and this handler is what then
    // observes that abort. The stored task is the one that says what happened.
    const stored = ctx.tasks.get(task.id);
    if (stored && TERMINAL_STATES.has(stored.status.state)) return stored;

    // Retention swept the task while the executor ran (see completeTask). The
    // failure is real and `tasks/get` will not serve it, so hand back a
    // detached copy rather than turn a reported failure into an internal error.
    if (storeErr instanceof UnknownTask || !stored) {
      ctx.logger.warn({ err: storeErr, taskId: task.id }, "task evicted while in flight");
      return { ...task, status: { state, timestamp: nowIso(), message: statusMessage } };
    }

    // Anything else is the store refusing to write - a full disk, a locked
    // SQLite file - and it still holds the task, unfinished. Answering `failed`
    // from a copy would hand the client a terminal state no later `tasks/get`
    // agrees with, for a task nothing will ever move out of `working`. The same
    // rule completeTask follows for the same reason: let it travel as the
    // failure it is.
    ctx.logger.error(
      { err: storeErr, taskId: task.id, state: stored.status.state },
      "could not record the task outcome",
    );
    throw storeErr;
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

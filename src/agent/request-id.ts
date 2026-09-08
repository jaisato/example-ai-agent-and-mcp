import { randomUUID } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import type { Logger } from "../shared/logger.js";

/** The header read from the caller and echoed on every response. */
export const REQUEST_ID_HEADER = "x-request-id";

/** Longest id accepted from a caller; anything longer gets a fresh one. */
export const MAX_REQUEST_ID_CHARS = 128;

/**
 * Ids that may be adopted from a caller: the shape of a UUID, a ULID, a
 * W3C trace id or a Kubernetes-ish name. Deliberately narrow, because this
 * value ends up in log lines, in a response header and in task metadata that
 * `tasks/get` hands back: a caller must not be able to inject a newline into
 * the log, a control character into a header, or a megabyte into the store.
 */
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;

/** What a request carries beyond its body: its id and a logger bound to it. */
export interface RequestScope {
  requestId: string;
  logger: Logger;
}

const scopes = new WeakMap<Request, RequestScope>();

/** The caller's id if it is usable, otherwise nothing (the caller gets ours). */
export function sanitizeRequestId(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim() : undefined;
  if (!value || value.length > MAX_REQUEST_ID_CHARS || !SAFE_ID.test(value)) return undefined;
  return value;
}

/**
 * Gives every request an id and a logger bound to it.
 *
 * The agent's work for one message is spread over a request handler, an
 * executor loop and however many MCP calls the model decides to make, each
 * logging on its own. Without a correlation id those lines interleave with
 * every other in-flight request and there is no way, afterwards, to answer
 * "what happened to *this* call" - which is exactly the question asked when a
 * caller reports a failure.
 *
 * The id is the caller's when they sent a usable one - so a trace that starts
 * upstream keeps its identity across the hop - and generated otherwise. Either
 * way it is echoed in the response header, so the caller can quote it, and
 * stored on the task, so `tasks/get` can produce it long after the log line
 * scrolled away.
 *
 * Mounted before authentication, so a 401 or a 429 is traceable too.
 */
export function requestIdMiddleware(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const requestId = sanitizeRequestId(req.headers[REQUEST_ID_HEADER]) ?? randomUUID();
    res.setHeader(REQUEST_ID_HEADER, requestId);
    scopes.set(req, { requestId, logger: logger.child({ requestId }) });
    next();
  };
}

/**
 * The scope of a request, or a fallback when the middleware did not run - a
 * route mounted before it, or a handler called directly from a test. Logging
 * must never depend on the tracing being wired up.
 */
export function scopeOf(req: Request, fallback: Logger): RequestScope {
  return scopes.get(req) ?? { requestId: "unknown", logger: fallback };
}

/** The id already put on the response, for handlers that only need the value. */
export function requestIdOf(res: Response): string | undefined {
  const header = res.getHeader(REQUEST_ID_HEADER);
  return typeof header === "string" ? header : undefined;
}

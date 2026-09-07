import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { McpToolFailed, McpUnavailableError } from "./mcp-client.js";

/**
 * Why a tool call failed, in terms the model can act on.
 *
 *   - `invalid_arguments` — the call itself was wrong (schema mismatch, unknown
 *     tool). Different arguments may work; the same ones never will.
 *   - `unavailable`       — the tool server is not reachable. Nothing about the
 *     call was wrong, and nothing in this turn will fix it.
 *   - `timeout`           — the call did not finish in time. Worth one retry.
 *   - `internal`          — the tool ran and failed. Repeating it identically
 *     is unlikely to help.
 */
export type ToolErrorCode = "invalid_arguments" | "unavailable" | "timeout" | "internal";

export interface ToolError {
  code: ToolErrorCode;
  /** One short sentence, safe to hand to the model. Never a stack or a path. */
  message: string;
  /** Whether trying the same call again could plausibly succeed. */
  retryable: boolean;
  /**
   * Which server was unreachable, on an `unavailable` failure: the prefix of
   * the tool's own name, and the prefix the model is told to stop calling.
   *
   * A pool serves several servers, and one of them going down says nothing
   * about the others. Without this the model was told to stop calling tools
   * altogether and to report the knowledge base unreachable - when the server
   * that failed may have been the ticket system, and the knowledge base was
   * right there, still answering. Absent on every other code: what went wrong
   * there was the call, not the server.
   */
  server?: string;
}

/** Longest error message forwarded to the model; the rest is in the log. */
const MAX_MESSAGE_CHARS = 300;

const GENERIC = "the tool call failed";

/**
 * Classifies a failed tool call.
 *
 * Handing the model `err.message` was the easy thing and the wrong one. It made
 * every failure look alike - the model could not tell "you passed the wrong
 * arguments, fix them" from "the tool server is down, stop trying" - so it
 * retried what could never work and gave up on what a second call would have
 * fixed, burning a tool turn either way. And whatever the message happened to
 * contain went into the model's context and out again in the answer: an
 * absolute path from a child process, a stack frame, whatever a third-party
 * MCP server chose to print.
 *
 * So the executor sends a small object instead, and the classification is made
 * here rather than at every call site. The message is sanitised - paths
 * stripped, whitespace collapsed, length capped - and an error this function
 * does not recognise contributes no message at all: an unknown failure is the
 * one most likely to be carrying something that should not leave the process.
 * The original always goes to the log.
 */
export function toToolError(err: unknown): ToolError {
  if (err instanceof McpUnavailableError) {
    return {
      code: "unavailable",
      message: "the tool server is not connected",
      retryable: false,
    };
  }

  // A tool that ran and reported a failure of its own: "knowledge base is
  // full", "note is too large". The text comes from the tool and is the most
  // useful thing the model can be told, so it travels - sanitised.
  if (err instanceof McpToolFailed) {
    return { code: "internal", message: safeMessage(err.message), retryable: false };
  }

  if (err instanceof McpError) return fromMcpError(err);

  if (isAbort(err)) {
    return { code: "timeout", message: "the tool call timed out", retryable: true };
  }

  return { code: "internal", message: GENERIC, retryable: false };
}

/**
 * The MCP/JSON-RPC codes the spec names, and what each means for the model.
 * An entry with no `message` of its own keeps the server's: those codes are
 * about the call that was made, not about the server's insides.
 */
const MCP_CODES: ReadonlyMap<number, Omit<ToolError, "message"> & { message?: string }> = new Map([
  [ErrorCode.InvalidParams, { code: "invalid_arguments", retryable: false } as const],
  [ErrorCode.InvalidRequest, { code: "invalid_arguments", retryable: false } as const],
  [ErrorCode.MethodNotFound, { code: "invalid_arguments", retryable: false } as const],
  [
    ErrorCode.ConnectionClosed,
    { code: "unavailable", retryable: false, message: "the tool server closed the connection" },
  ],
  [
    ErrorCode.RequestTimeout,
    { code: "timeout", retryable: true, message: "the tool call timed out" },
  ],
]);

function fromMcpError(err: McpError): ToolError {
  // `McpError.code` is a plain number: the protocol lets a server define codes
  // of its own, and anything not named above is treated as an internal failure.
  const mapping = MCP_CODES.get(err.code);
  if (!mapping) return { code: "internal", message: GENERIC, retryable: false };
  return {
    code: mapping.code,
    message: mapping.message ?? safeMessage(err.message),
    retryable: mapping.retryable,
  };
}

/** An AbortSignal fired: the run deadline, or a per-call timeout. */
function isAbort(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

/**
 * Trims a message down to something safe to put in a model's context.
 *
 * Absolute paths are the concrete leak this guards against - a stack line, a
 * `node:fs` error, a third-party server printing its own install directory -
 * and they are also useless to the model, so they go. Newlines go with them,
 * because a multi-line blob in a tool result reads to the model like content.
 */
export function safeMessage(raw: string): string {
  const cleaned = raw
    // POSIX absolute paths of two or more segments, and Windows drive paths.
    .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@+~-]+){2,}[\\/]?/g, "<path>")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return GENERIC;
  return cleaned.length > MAX_MESSAGE_CHARS
    ? `${cleaned.slice(0, MAX_MESSAGE_CHARS - 1).trimEnd()}…`
    : cleaned;
}

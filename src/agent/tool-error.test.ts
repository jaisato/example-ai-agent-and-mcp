import { describe, expect, it } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { McpToolFailed, McpUnavailableError } from "./mcp-client.js";
import { safeMessage, toToolError } from "./tool-error.js";

describe("toToolError", () => {
  it("tells a disconnected tool server apart from a bad call", () => {
    expect(toToolError(new McpUnavailableError())).toEqual({
      code: "unavailable",
      message: "the tool server is not connected",
      retryable: false,
    });
  });

  it("keeps the words of a tool that ran and reported a failure", () => {
    expect(toToolError(new McpToolFailed("kb_add", "knowledge base is full"))).toEqual({
      code: "internal",
      message: "knowledge base is full",
      retryable: false,
    });
  });

  it("maps the protocol's rejections of the call itself to invalid_arguments", () => {
    for (const code of [
      ErrorCode.InvalidParams,
      ErrorCode.InvalidRequest,
      ErrorCode.MethodNotFound,
    ]) {
      const error = toToolError(new McpError(code, "query: expected string, received number"));
      expect(error.code).toBe("invalid_arguments");
      expect(error.retryable).toBe(false);
      expect(error.message).toContain("expected string");
    }
  });

  it("maps a closed connection and a protocol timeout to their own codes", () => {
    expect(toToolError(new McpError(ErrorCode.ConnectionClosed, "closed"))).toMatchObject({
      code: "unavailable",
      retryable: false,
    });
    expect(toToolError(new McpError(ErrorCode.RequestTimeout, "took too long"))).toMatchObject({
      code: "timeout",
      retryable: true,
    });
  });

  it("says nothing about a protocol error it does not recognise", () => {
    const error = toToolError(new McpError(ErrorCode.InternalError, "at /srv/app/handler.js:42"));
    expect(error).toEqual({ code: "internal", message: "the tool call failed", retryable: false });
  });

  it("recognises an aborted call as a timeout worth one retry", () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      const err = new Error("aborted");
      err.name = name;
      expect(toToolError(err)).toEqual({
        code: "timeout",
        message: "the tool call timed out",
        retryable: true,
      });
    }
  });

  it("gives an unknown failure a code and no message of its own", () => {
    for (const err of [new Error("ENOENT /home/user/.config/creds"), "a string", undefined, 42]) {
      expect(toToolError(err)).toEqual({
        code: "internal",
        message: "the tool call failed",
        retryable: false,
      });
    }
  });
});

describe("safeMessage", () => {
  it("strips absolute paths, on either kind of separator", () => {
    expect(safeMessage("cannot read /srv/app/data/kb.json")).toBe("cannot read <path>");
    expect(safeMessage("cannot read C:\\Users\\me\\kb.json")).toBe("cannot read <path>");
    // A single segment is a word, not a path: "/tmp" and "and/or" stay put.
    expect(safeMessage("use the and/or form")).toBe("use the and/or form");
  });

  it("collapses newlines so a blob cannot pose as content", () => {
    expect(safeMessage("first line\n\n  second line\t")).toBe("first line second line");
  });

  it("caps the length and marks where it cut", () => {
    const capped = safeMessage("x".repeat(1000));
    expect(capped.length).toBe(300);
    expect(capped.endsWith("…")).toBe(true);
  });

  it("falls back to the generic message when nothing usable is left", () => {
    expect(safeMessage("   ")).toBe("the tool call failed");
    expect(safeMessage("/srv/app/data")).toBe("<path>");
  });
});

import { describe, it, expect, afterEach } from "vitest";
import { parseArgs, isValidHttpUrl } from "./index.js";

const originalAgentUrl = process.env.A2A_AGENT_URL;
const originalAuthToken = process.env.A2A_AUTH_TOKEN;
afterEach(() => {
  if (originalAgentUrl === undefined) delete process.env.A2A_AGENT_URL;
  else process.env.A2A_AGENT_URL = originalAgentUrl;
  if (originalAuthToken === undefined) delete process.env.A2A_AUTH_TOKEN;
  else process.env.A2A_AUTH_TOKEN = originalAuthToken;
});

describe("parseArgs", () => {
  it("joins positional words into the message text", () => {
    delete process.env.A2A_AGENT_URL;
    const args = parseArgs(["what", "is", "a2a"]);
    expect(args.text).toBe("what is a2a");
    expect(args.agent).toBe("http://localhost:4000");
  });

  it("reads the agent URL from the --agent flag", () => {
    const args = parseArgs(["--agent", "http://example.test", "hello"]);
    expect(args.agent).toBe("http://example.test");
    expect(args.text).toBe("hello");
  });

  it("falls back to A2A_AGENT_URL from the environment", () => {
    process.env.A2A_AGENT_URL = "http://from-env:9000";
    const args = parseArgs(["hi"]);
    expect(args.agent).toBe("http://from-env:9000");
  });
});

describe("parseArgs token", () => {
  it("reads the bearer token from --token", () => {
    delete process.env.A2A_AUTH_TOKEN;
    const args = parseArgs(["--token", "s3cret", "hello"]);
    expect(args.token).toBe("s3cret");
    expect(args.text).toBe("hello");
  });

  it("falls back to A2A_AUTH_TOKEN from the environment", () => {
    process.env.A2A_AUTH_TOKEN = "env-token";
    expect(parseArgs(["hi"]).token).toBe("env-token");
  });

  it("prefers --token over the environment", () => {
    process.env.A2A_AUTH_TOKEN = "env-token";
    expect(parseArgs(["--token", "flag-token", "hi"]).token).toBe("flag-token");
  });

  it("is undefined when no token is provided", () => {
    delete process.env.A2A_AUTH_TOKEN;
    expect(parseArgs(["hi"]).token).toBeUndefined();
  });
});

describe("isValidHttpUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isValidHttpUrl("http://localhost:4000")).toBe(true);
    expect(isValidHttpUrl("https://example.com/path")).toBe(true);
  });

  it("rejects non-http(s) and malformed URLs", () => {
    expect(isValidHttpUrl("ftp://example.com")).toBe(false);
    expect(isValidHttpUrl("not a url")).toBe(false);
    expect(isValidHttpUrl("")).toBe(false);
  });
});

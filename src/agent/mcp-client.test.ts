import { describe, it, expect } from "vitest";
import { childEnv, collectText } from "./mcp-client.js";

describe("collectText", () => {
  it("joins text blocks and ignores non-text content", () => {
    const content = [
      { type: "text", text: "first" },
      { type: "image", data: "..." },
      { type: "text", text: "second" },
    ];
    expect(collectText(content)).toBe("first\nsecond");
  });

  it("returns an empty string for non-array input", () => {
    expect(collectText(undefined)).toBe("");
    expect(collectText("nope")).toBe("");
    expect(collectText(null)).toBe("");
  });
});

describe("childEnv", () => {
  it("keeps only string-valued entries", () => {
    const out = childEnv({ PATH: "/bin", HOME: undefined, LOG_LEVEL: "debug" } as NodeJS.ProcessEnv, [
      "PATH",
      "HOME",
      "LOG_LEVEL",
    ]);
    expect(out).toEqual({ PATH: "/bin", LOG_LEVEL: "debug" });
  });

  it("does not forward the agent's credentials to the child process", () => {
    const out = childEnv({
      ANTHROPIC_API_KEY: "sk-secret",
      A2A_AUTH_TOKEN: "bearer-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      MCP_KB_PATH: "/data/kb.json",
      PATH: "/usr/bin",
    } as NodeJS.ProcessEnv);

    expect(out).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(out).not.toHaveProperty("A2A_AUTH_TOKEN");
    expect(out).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(Object.values(out)).not.toContain("sk-secret");
  });

  it("forwards what the knowledge-base server needs to run", () => {
    const out = childEnv({
      MCP_KB_PATH: "/data/kb.json",
      LOG_LEVEL: "debug",
      NODE_ENV: "production",
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-secret",
    } as NodeJS.ProcessEnv);

    expect(out).toEqual({
      MCP_KB_PATH: "/data/kb.json",
      LOG_LEVEL: "debug",
      NODE_ENV: "production",
      PATH: "/usr/bin",
    });
  });
});

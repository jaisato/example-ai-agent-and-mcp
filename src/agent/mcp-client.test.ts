import { describe, it, expect } from "vitest";
import { collectText, filterEnv } from "./mcp-client.js";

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

describe("filterEnv", () => {
  it("keeps only string-valued entries", () => {
    const out = filterEnv({ A: "1", B: undefined, C: "3" } as NodeJS.ProcessEnv);
    expect(out).toEqual({ A: "1", C: "3" });
  });
});

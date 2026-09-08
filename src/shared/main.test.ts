import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDirectRun } from "./main.js";

describe("isDirectRun", () => {
  const entry = resolve("/srv/agent/dist/agent/index.js");
  const url = pathToFileURL(entry).href;

  it("is true when argv[1] is the module's own file", () => {
    expect(isDirectRun(url, ["node", entry])).toBe(true);
  });

  it("resolves a relative argv[1] against the working directory", () => {
    const relative = "src/agent/index.ts";
    expect(isDirectRun(pathToFileURL(resolve(relative)).href, ["node", relative])).toBe(true);
  });

  it("is false for an import from another entrypoint, or from a test runner", () => {
    expect(isDirectRun(url, ["node", resolve("/srv/agent/dist/mcp-server/index.js")])).toBe(false);
    expect(isDirectRun(url, ["node", "/usr/lib/node_modules/vitest/vitest.mjs"])).toBe(false);
  });

  it("is false without a script argument or for a non-file module url", () => {
    expect(isDirectRun(url, ["node"])).toBe(false);
    expect(isDirectRun("https://example.test/index.js", ["node", entry])).toBe(false);
  });
});

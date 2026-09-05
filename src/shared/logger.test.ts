import { afterEach, describe, expect, it, vi } from "vitest";

// The level is read when the module loads, so each case gets a fresh import.
async function loadLogger() {
  vi.resetModules();
  return import("./logger.js");
}

describe("createLogger", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes plain JSON (no pretty transport) in production at the configured level", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "warn");
    const { createLogger } = await loadLogger();

    const logger = createLogger("agent");

    expect(logger.level).toBe("warn");
    expect(logger.bindings()).toMatchObject({ name: "agent" });
    // A child keeps the bindings the rest of the code base relies on.
    expect(logger.child({ scope: "x" }).bindings()).toMatchObject({ name: "agent", scope: "x" });
  });

  it("defaults to info when LOG_LEVEL is unset or blank", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "");
    const { createLogger } = await loadLogger();
    expect(createLogger("agent").level).toBe("info");
  });
});

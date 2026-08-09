import { describe, it, expect } from "vitest";
import { numberEnv } from "./env.js";

describe("numberEnv", () => {
  it("returns the parsed value when valid", () => {
    expect(numberEnv("4096", 1024)).toBe(4096);
    expect(numberEnv("60000", 30000)).toBe(60000);
  });

  it("falls back when unset or blank", () => {
    expect(numberEnv(undefined, 1024)).toBe(1024);
    expect(numberEnv("", 1024)).toBe(1024);
    expect(numberEnv("   ", 1024)).toBe(1024);
  });

  it("falls back on non-numeric input (no NaN leak)", () => {
    expect(numberEnv("abc", 1024)).toBe(1024);
    expect(numberEnv("NaN", 1024)).toBe(1024);
    expect(numberEnv("12px", 1024)).toBe(1024);
  });

  it("enforces the minimum (default 1)", () => {
    expect(numberEnv("0", 1024)).toBe(1024);
    expect(numberEnv("-5", 1024)).toBe(1024);
  });

  it("allows a custom minimum (e.g. 0 for a disabled sentinel)", () => {
    expect(numberEnv("0", 0, 0)).toBe(0);
    expect(numberEnv("5", 0, 0)).toBe(5);
    expect(numberEnv("-1", 0, 0)).toBe(0);
  });
});

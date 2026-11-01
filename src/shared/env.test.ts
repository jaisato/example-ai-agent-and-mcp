import { describe, it, expect } from "vitest";
import { durationEnv, MAX_TIMER_MS, numberEnv, portEnv, trustProxyEnv } from "./env.js";

describe("trustProxyEnv", () => {
  it("leaves the Express default alone when unset or blank", () => {
    expect(trustProxyEnv(undefined)).toBeUndefined();
    expect(trustProxyEnv("")).toBeUndefined();
    expect(trustProxyEnv("   ")).toBeUndefined();
  });

  it("parses booleans and hop counts", () => {
    expect(trustProxyEnv("true")).toBe(true);
    expect(trustProxyEnv("false")).toBe(false);
    expect(trustProxyEnv("1")).toBe(1);
    expect(trustProxyEnv(" 2 ")).toBe(2);
  });

  it("passes subnet lists and keywords through verbatim", () => {
    expect(trustProxyEnv("loopback")).toBe("loopback");
    expect(trustProxyEnv("loopback, 10.0.0.0/8")).toBe("loopback, 10.0.0.0/8");
  });
});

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

describe("durationEnv", () => {
  it("parses like numberEnv inside the timer range", () => {
    expect(durationEnv("60000", 30000)).toBe(60000);
    expect(durationEnv(undefined, 30000)).toBe(30000);
    expect(durationEnv("abc", 30000)).toBe(30000);
    expect(durationEnv("0", 30000, 0)).toBe(0);
  });

  it("clamps a delay a Node timer would turn into 1 ms", () => {
    expect(durationEnv("3000000000", 30000)).toBe(MAX_TIMER_MS);
    expect(durationEnv("1e12", 30000, 0)).toBe(MAX_TIMER_MS);
  });

  it("rounds to whole milliseconds", () => {
    expect(durationEnv("1500.6", 30000)).toBe(1501);
  });
});

describe("portEnv", () => {
  it("accepts a whole number in the TCP range", () => {
    expect(portEnv("8080", 4000)).toBe(8080);
    expect(portEnv("65535", 4000)).toBe(65535);
    expect(portEnv(undefined, 4000)).toBe(4000);
  });

  it("falls back on a port listen() would refuse", () => {
    expect(portEnv("4000.5", 4000)).toBe(4000);
    expect(portEnv("70000", 4000)).toBe(4000);
    expect(portEnv("0", 4000)).toBe(4000);
    expect(portEnv("-1", 4000)).toBe(4000);
  });
});

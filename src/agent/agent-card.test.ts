import { describe, it, expect } from "vitest";
import { buildAgentCard } from "./agent-card.js";

describe("buildAgentCard", () => {
  it("produces an A2A-shaped card advertising the public URL", () => {
    const card = buildAgentCard("https://agent.example.com");
    expect(card.name).toBe("Knowledge Agent");
    expect(card.url).toBe("https://agent.example.com");
    expect(card.protocolVersion).toBe("0.2.0");
    expect(card.preferredTransport).toBe("JSONRPC");
    expect(card.defaultInputModes).toEqual(["text"]);
    expect(card.defaultOutputModes).toEqual(["text"]);
    // message/stream is implemented; push notifications are not.
    expect(card.capabilities).toEqual({ streaming: true, pushNotifications: false });
  });

  it("names its provider and points at documentation", () => {
    const card = buildAgentCard("http://localhost:4000");
    expect(card.provider?.organization).toBeTruthy();
    expect(() => new URL(card.provider?.url ?? "")).not.toThrow();
    expect(() => new URL(card.documentationUrl ?? "")).not.toThrow();
  });

  it("declares the Q&A and curation skills", () => {
    const card = buildAgentCard("http://localhost:4000");
    expect(card.skills.map((s) => s.id).sort()).toEqual(["kb.curate", "kb.qa"]);
    for (const skill of card.skills) {
      expect(skill.name).toBeTruthy();
      expect(skill.description).toBeTruthy();
      expect(Array.isArray(skill.tags)).toBe(true);
    }
  });

  it("advertises no security scheme while the endpoint is open", () => {
    const card = buildAgentCard("http://localhost:4000");
    expect(card.securitySchemes).toBeUndefined();
    expect(card.security).toBeUndefined();
  });

  it("advertises the bearer scheme once a token is required", () => {
    // A client that reads the card should learn it must authenticate before
    // it is told so by a 401.
    const card = buildAgentCard("http://localhost:4000", { authRequired: true });
    expect(card.securitySchemes).toEqual({
      bearer: expect.objectContaining({ type: "http", scheme: "bearer" }),
    });
    expect(card.security).toEqual([{ bearer: [] }]);
  });
});

import { describe, it, expect } from "vitest";
import { buildAgentCard } from "./agent-card.js";

describe("buildAgentCard", () => {
  it("produces an A2A-shaped card advertising the public URL", () => {
    const card = buildAgentCard("https://agent.example.com");
    expect(card.name).toBe("Knowledge Agent");
    expect(card.url).toBe("https://agent.example.com");
    expect(card.protocolVersion).toBe("0.2.0");
    expect(card.defaultInputModes).toEqual(["text"]);
    expect(card.defaultOutputModes).toEqual(["text"]);
    expect(card.capabilities).toEqual({ streaming: false, pushNotifications: false });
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
});

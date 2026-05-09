import type { AgentCard } from "../shared/types.js";

export function buildAgentCard(publicUrl: string): AgentCard {
  return {
    name: "Knowledge Agent",
    description:
      "An example A2A agent backed by Claude that answers questions and curates notes against an MCP-hosted knowledge base.",
    url: publicUrl,
    version: "0.1.0",
    protocolVersion: "0.2.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
    },
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: [
      {
        id: "kb.qa",
        name: "Knowledge base Q&A",
        description:
          "Answer questions by searching the agent's MCP-hosted knowledge base and synthesising the result.",
        tags: ["qa", "knowledge-base", "mcp"],
        examples: [
          "What is the A2A protocol?",
          "How do A2A and MCP fit together?",
        ],
      },
      {
        id: "kb.curate",
        name: "Note curation",
        description: "Add new notes to the knowledge base based on user input.",
        tags: ["write", "knowledge-base"],
        examples: ["Save a note titled 'Deployment runbook' with body '...'."],
      },
    ],
  };
}

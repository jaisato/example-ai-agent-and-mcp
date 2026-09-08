import type { AgentCard } from "../shared/types.js";

const REPO_URL = "https://github.com/jaisato/example-ai-agent-and-mcp";

export interface AgentCardOptions {
  /**
   * Advertise that `POST /` requires a bearer token. Clients read
   * `securitySchemes`/`security` to know they must authenticate before they
   * get a 401 - the card is the contract, not the error.
   */
  authRequired?: boolean;
}

export function buildAgentCard(publicUrl: string, opts: AgentCardOptions = {}): AgentCard {
  const card: AgentCard = {
    name: "Knowledge Agent",
    description:
      "An example A2A agent backed by Claude that answers questions and curates notes against an MCP-hosted knowledge base.",
    url: publicUrl,
    version: "0.1.0",
    protocolVersion: "0.2.0",
    preferredTransport: "JSONRPC",
    provider: { organization: "example-ai-agent-a2a-mcp", url: REPO_URL },
    documentationUrl: `${REPO_URL}#readme`,
    capabilities: {
      // `message/stream` answers over SSE with status and artifact updates.
      streaming: true,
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
        examples: ["What is the A2A protocol?", "How do A2A and MCP fit together?"],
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

  if (opts.authRequired) {
    card.securitySchemes = {
      bearer: {
        type: "http",
        scheme: "bearer",
        description: "Static bearer token, configured on the agent with A2A_AUTH_TOKEN.",
      },
    };
    card.security = [{ bearer: [] }];
  }

  return card;
}

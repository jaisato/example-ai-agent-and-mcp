import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  MessageParam,
  Tool,
  ToolUseBlock,
} from "@anthropic-ai/sdk/resources/messages.mjs";
import type { Logger } from "../shared/logger.js";
import type { McpToolClient } from "./mcp-client.js";

const SYSTEM_PROMPT = `You are the Knowledge Agent, an A2A-compatible agent.
You help users find, summarise, and curate notes that live in an MCP-hosted
knowledge base.

Rules:
- Always check the knowledge base before answering factual questions about its
  contents. Use kb_search; only fall back to your own knowledge if the search
  returns nothing relevant.
- Cite the note titles you used in your final answer.
- When the user asks you to remember something, call kb_add.
- Keep replies concise and in the user's language.`;

const MAX_TOOL_TURNS = 6;

export interface ExecutorResult {
  text: string;
  toolCalls: { name: string; input: unknown; output: string }[];
}

export class AgentExecutor {
  private readonly anthropic: Anthropic;
  private readonly model: string;
  private readonly maxTokens: number;

  constructor(
    private readonly mcp: McpToolClient,
    private readonly logger: Logger,
    opts: {
      apiKey: string;
      model: string;
      maxTokens?: number;
      /** Inject a client (or test double); defaults to a real Anthropic client. */
      anthropic?: Anthropic;
    },
  ) {
    this.anthropic = opts.anthropic ?? new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model;
    this.maxTokens = opts.maxTokens ?? 1024;
  }

  async run(userText: string): Promise<ExecutorResult> {
    const tools = await this.buildTools();
    const messages: MessageParam[] = [{ role: "user", content: userText }];
    const toolCalls: ExecutorResult["toolCalls"] = [];

    for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
      const response = await this.anthropic.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });

      this.logger.debug(
        { stop_reason: response.stop_reason, turn },
        "Claude response",
      );

      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason !== "tool_use") {
        return { text: extractText(response.content), toolCalls };
      }

      const toolUses = response.content.filter(
        (b): b is ToolUseBlock => b.type === "tool_use",
      );
      const toolResults = [];
      for (const use of toolUses) {
        const args = (use.input as Record<string, unknown>) ?? {};
        this.logger.info({ tool: use.name, args }, "calling MCP tool");
        let output: string;
        let isError = false;
        try {
          output = await this.mcp.callTool(use.name, args);
        } catch (err) {
          output = (err as Error).message;
          isError = true;
        }
        toolCalls.push({ name: use.name, input: args, output });
        toolResults.push({
          type: "tool_result" as const,
          tool_use_id: use.id,
          content: output,
          is_error: isError,
        });
      }
      messages.push({ role: "user", content: toolResults });
    }

    // Tool budget exhausted. Rather than failing the task, make one more call
    // that keeps the tool definitions (the API requires them whenever the
    // message history contains tool_use/tool_result blocks) but disallows tool
    // use via tool_choice "none", so Claude must produce a final text answer.
    this.logger.warn(
      { turns: MAX_TOOL_TURNS },
      "tool-use budget exhausted; forcing a final answer",
    );
    const final = await this.anthropic.messages.create({
      model: this.model,
      max_tokens: this.maxTokens,
      system: SYSTEM_PROMPT,
      tools,
      tool_choice: { type: "none" },
      messages,
    });
    return { text: extractText(final.content) || "(no answer)", toolCalls };
  }

  private async buildTools(): Promise<Tool[]> {
    const descriptors = await this.mcp.listTools();
    return descriptors.map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.inputSchema as Tool["input_schema"],
    }));
  }
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

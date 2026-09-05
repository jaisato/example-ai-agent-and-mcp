import { describe, it, expect, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AgentExecutor } from "./executor.js";
import type { McpToolClient, McpToolDescriptor } from "./mcp-client.js";
import type { Logger } from "../shared/logger.js";

const noopLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

function fakeMcp(overrides: Partial<McpToolClient> = {}): McpToolClient {
  const tools: McpToolDescriptor[] = [
    { name: "kb_search", description: "search", inputSchema: { type: "object", properties: {} } },
  ];
  return {
    listTools: vi.fn().mockResolvedValue(tools),
    callTool: vi.fn().mockResolvedValue("tool output"),
    ...overrides,
  } as unknown as McpToolClient;
}

function fakeAnthropic(create: ReturnType<typeof vi.fn>): Anthropic {
  // Mirror a real-API invariant: a request whose messages carry tool_use or
  // tool_result blocks must also define `tools`, otherwise the API returns 400.
  const guarded = (params: { messages?: Array<{ content: unknown }>; tools?: unknown[] }) => {
    const hasToolHistory = (params.messages ?? []).some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((b: { type?: string }) => b.type === "tool_use" || b.type === "tool_result"),
    );
    if (hasToolHistory && (!params.tools || params.tools.length === 0)) {
      throw new Error("400: tool_use/tool_result present but no tools were provided");
    }
    return (create as unknown as (p: unknown) => unknown)(params);
  };
  return { messages: { create: guarded } } as unknown as Anthropic;
}

// The executor mutates the shared `messages` array by reference, so scan every
// message's content for the tool_result block rather than relying on position.
function findToolResult(messages: Array<{ content: unknown }>) {
  const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const found = blocks.find((b: { type?: string }) => b.type === "tool_result");
  if (!found) throw new Error("no tool_result block in the recorded messages");
  return found;
}

/** The request params recorded for the n-th `messages.create` call. */
function paramsOfCall(create: ReturnType<typeof vi.fn>, n: number) {
  const call = create.mock.calls[n];
  if (!call) throw new Error(`messages.create was not called ${n + 1} times`);
  return call[0];
}

function buildExecutor(create: ReturnType<typeof vi.fn>, mcp = fakeMcp()) {
  return new AgentExecutor(mcp, noopLogger, {
    apiKey: "test",
    model: "claude-test",
    anthropic: fakeAnthropic(create),
  });
}

describe("AgentExecutor.run", () => {
  it("returns the text answer when Claude stops without using tools", async () => {
    const create = vi.fn().mockResolvedValue({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Hello there" }],
    });
    const result = await buildExecutor(create).run("hi");
    expect(result.text).toBe("Hello there");
    expect(result.toolCalls).toEqual([]);
    expect(create).toHaveBeenCalledOnce();
  });

  it("executes a tool call and feeds the result back to Claude", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "let me look" },
          { type: "tool_use", id: "t1", name: "kb_search", input: { query: "a2a" } },
        ],
      })
      .mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "final answer" }],
      });
    const mcp = fakeMcp({
      callTool: vi.fn().mockResolvedValue("search hit"),
    });

    const result = await buildExecutor(create, mcp).run("what is a2a?");

    expect(result.text).toBe("final answer");
    expect(result.toolCalls).toEqual([
      { name: "kb_search", input: { query: "a2a" }, output: "search hit" },
    ]);
    // The second call must carry the tool_result back to the model.
    const toolResult = findToolResult(paramsOfCall(create, 1).messages);
    expect(toolResult.tool_use_id).toBe("t1");
    expect(toolResult.is_error).toBe(false);
  });

  it("captures tool errors as is_error results instead of throwing", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "t1", name: "kb_search", input: {} }],
      })
      .mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "recovered" }],
      });
    const mcp = fakeMcp({
      callTool: vi.fn().mockRejectedValue(new Error("boom")),
    });

    const result = await buildExecutor(create, mcp).run("q");

    expect(result.text).toBe("recovered");
    expect(result.toolCalls[0]?.output).toContain("boom");
    const toolResult = findToolResult(paramsOfCall(create, 1).messages);
    expect(toolResult.is_error).toBe(true);
  });

  it("forces a final answer (no tools) when the tool-use budget is exhausted", async () => {
    const toolUse = {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "t", name: "kb_search", input: {} }],
    };
    const create = vi.fn().mockResolvedValue(toolUse);
    // The very last (final-answer) call returns text instead.
    create.mockResolvedValueOnce(toolUse); // turn 1
    create.mockResolvedValueOnce(toolUse); // turn 2
    create.mockResolvedValueOnce(toolUse); // turn 3
    create.mockResolvedValueOnce(toolUse); // turn 4
    create.mockResolvedValueOnce(toolUse); // turn 5
    create.mockResolvedValueOnce(toolUse); // turn 6
    create.mockResolvedValueOnce({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "best effort answer" }],
    });

    const result = await buildExecutor(create).run("loop forever");

    expect(result.text).toBe("best effort answer");
    expect(result.toolCalls).toHaveLength(6); // MAX_TOOL_TURNS
    // 6 loop calls + 1 final call.
    expect(create).toHaveBeenCalledTimes(7);
    // The final call keeps the tool definitions (the API requires them while
    // tool-use history is present) but disallows tool use so Claude must answer.
    expect(paramsOfCall(create, 6).tools).toBeDefined();
    expect(paramsOfCall(create, 6).tool_choice).toEqual({ type: "none" });
  });
});

import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  Message as ModelMessage,
  MessageCreateParamsNonStreaming,
  MessageParam,
  StopReason,
  Tool,
  ToolResultBlockParam,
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

/** Tool-use round trips before the executor forces a final answer. */
export const DEFAULT_MAX_TOOL_TURNS = 6;

/**
 * Output cap per model call. It is a ceiling, not a target - only generated
 * tokens are billed - and a low ceiling cuts answers off mid-sentence, which
 * surfaces as `stop_reason: "max_tokens"`. 16k keeps a non-streaming call
 * comfortably inside the request timeout.
 */
export const DEFAULT_MAX_TOKENS = 16_000;

/** Per-attempt HTTP timeout for one model call, in ms. The SDK's own default is 10 minutes. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** Retries the SDK makes on 408/409/429/5xx and connection errors (its default). */
export const DEFAULT_MAX_RETRIES = 2;

/**
 * Wall-clock budget for a whole `run()`, tool calls included, in ms. Without
 * it a hung upstream holds a task in `working` for
 * timeout x (retries + 1) x (turns + 1) - hours - with the HTTP request open.
 */
export const DEFAULT_RUN_TIMEOUT_MS = 300_000;

const TRUNCATED_FALLBACK =
  "The answer was cut off before it could be completed (output-token limit reached).";
const REFUSAL_FALLBACK = "The agent declined to answer this request.";
const NO_ANSWER_FALLBACK = "(no answer)";

export interface ExecutorOptions {
  apiKey: string;
  model: string;
  /** Default DEFAULT_MAX_TOKENS. */
  maxTokens?: number;
  /** Default DEFAULT_MAX_TOOL_TURNS. */
  maxToolTurns?: number;
  /** Default DEFAULT_REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  /** Default DEFAULT_MAX_RETRIES. */
  maxRetries?: number;
  /** Default DEFAULT_RUN_TIMEOUT_MS; `0` disables the deadline. */
  runTimeoutMs?: number;
  /** Inject a client (or test double); defaults to a real Anthropic client. */
  anthropic?: Anthropic;
}

export interface ExecutorResult {
  text: string;
  toolCalls: { name: string; input: unknown; output: string }[];
  /** Why the model stopped on the call that produced `text`. */
  stopReason: StopReason | null;
  /** True when the model ran out of output tokens (or context), so `text` is partial. */
  truncated: boolean;
}

export type ExecutorAbortReason = "timeout" | "canceled";

/**
 * `run()` was cut short: by its own deadline (`timeout`) or by the caller's
 * signal (`canceled`). The distinction is what lets the server report a
 * timeout honestly and, once `tasks/cancel` exists, move a task to `canceled`.
 */
export class ExecutorAbortedError extends Error {
  constructor(
    readonly reason: ExecutorAbortReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ExecutorAbortedError";
  }
}

export class AgentExecutor {
  private readonly anthropic: Anthropic;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly maxToolTurns: number;
  private readonly runTimeoutMs: number;

  constructor(
    private readonly mcp: McpToolClient,
    private readonly logger: Logger,
    opts: ExecutorOptions,
  ) {
    this.anthropic =
      opts.anthropic ??
      new Anthropic({
        apiKey: opts.apiKey,
        timeout: opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        maxRetries: opts.maxRetries ?? DEFAULT_MAX_RETRIES,
      });
    this.model = opts.model;
    this.maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.maxToolTurns = opts.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS;
    this.runTimeoutMs = opts.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  }

  /**
   * Runs the tool-use loop for one user message.
   *
   * Every upstream call - model and MCP - carries one AbortSignal that combines
   * the run deadline with the caller's optional `signal`, so a hung call fails
   * the run instead of outliving it. Rejects with ExecutorAbortedError when
   * that signal fires.
   */
  async run(userText: string, opts: { signal?: AbortSignal } = {}): Promise<ExecutorResult> {
    const signal = this.deadline(opts.signal);
    try {
      return await this.loop(userText, signal);
    } catch (err) {
      if (signal.aborted) throw this.aborted(signal, err);
      throw err;
    }
  }

  private async loop(userText: string, signal: AbortSignal): Promise<ExecutorResult> {
    const tools = await this.buildTools(signal);
    const messages: MessageParam[] = [{ role: "user", content: userText }];
    const toolCalls: ExecutorResult["toolCalls"] = [];

    for (let turn = 0; turn < this.maxToolTurns; turn++) {
      signal.throwIfAborted();
      const response = await this.create({ tools, messages }, signal);
      this.logger.debug({ stop_reason: response.stop_reason, turn }, "Claude response");
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "pause_turn") {
        // The API paused a long-running turn. Re-sending the history as it
        // stands - assistant turn last, no new user message - resumes it.
        this.logger.debug({ turn }, "turn paused by the API; resuming");
        continue;
      }
      if (response.stop_reason !== "tool_use") return this.finish(response, toolCalls);

      const toolUses = response.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) {
        // Nothing to execute, and a user turn with empty content is rejected by
        // the API, so there is no valid way to continue. Whatever text came
        // with the response is the answer.
        this.logger.warn({ turn }, "tool_use stop without tool_use blocks; treating as the answer");
        return this.finish(response, toolCalls);
      }

      const toolResults: ToolResultBlockParam[] = [];
      for (const use of toolUses) {
        toolResults.push(await this.invoke(use, toolCalls, signal));
      }
      messages.push({ role: "user", content: toolResults });
    }

    // Tool budget exhausted. Rather than failing the task, make one more call
    // that keeps the tool definitions (the API requires them whenever the
    // message history contains tool_use/tool_result blocks) but disallows tool
    // use via tool_choice "none", so Claude must produce a final text answer.
    this.logger.warn(
      { turns: this.maxToolTurns },
      "tool-use budget exhausted; forcing a final answer",
    );
    const final = await this.create({ tools, messages, tool_choice: { type: "none" } }, signal);
    return this.finish(final, toolCalls);
  }

  private create(
    params: {
      tools: Tool[];
      messages: MessageParam[];
      tool_choice?: MessageCreateParamsNonStreaming["tool_choice"];
    },
    signal: AbortSignal,
  ): Promise<ModelMessage> {
    return this.anthropic.messages.create(
      {
        model: this.model,
        max_tokens: this.maxTokens,
        system: SYSTEM_PROMPT,
        ...params,
      },
      { signal },
    );
  }

  private async invoke(
    use: ToolUseBlock,
    toolCalls: ExecutorResult["toolCalls"],
    signal: AbortSignal,
  ): Promise<ToolResultBlockParam> {
    const args = asArgs(use.input);
    // Arguments can carry whatever the user typed, so they stay out of the
    // default log level.
    this.logger.info({ tool: use.name }, "calling MCP tool");
    this.logger.debug({ tool: use.name, args }, "MCP tool arguments");

    let output: string;
    let isError = false;
    try {
      output = await this.mcp.callTool(use.name, args, { signal });
    } catch (err) {
      // An aborted run is not a tool failure to report back to the model.
      if (signal.aborted) throw err;
      // The API rejects an empty tool_result; make sure the model sees something.
      output = errorMessage(err) || "tool call failed";
      isError = true;
    }
    toolCalls.push({ name: use.name, input: args, output });
    return { type: "tool_result", tool_use_id: use.id, content: output, is_error: isError };
  }

  /** Turns the final model response into the result, handling every stop reason. */
  private finish(response: ModelMessage, toolCalls: ExecutorResult["toolCalls"]): ExecutorResult {
    const text = extractText(response.content);
    const stopReason = response.stop_reason;
    switch (stopReason) {
      case "max_tokens":
      case "model_context_window_exceeded":
        this.logger.warn(
          { stop_reason: stopReason, max_tokens: this.maxTokens },
          "answer truncated",
        );
        return { text: text || TRUNCATED_FALLBACK, toolCalls, stopReason, truncated: true };
      case "refusal":
        this.logger.warn(
          { category: response.stop_details?.category ?? null },
          "model declined the request",
        );
        return { text: text || REFUSAL_FALLBACK, toolCalls, stopReason, truncated: false };
      default:
        // end_turn, stop_sequence, a pause_turn that outlived the budget, or
        // a tool_use stop with nothing to execute.
        return { text: text || NO_ANSWER_FALLBACK, toolCalls, stopReason, truncated: false };
    }
  }

  private async buildTools(signal: AbortSignal): Promise<Tool[]> {
    const descriptors = await this.mcp.listTools({ signal });
    return descriptors.map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.inputSchema as Tool["input_schema"],
    }));
  }

  /** One signal for the whole run: the caller's (if any) plus the deadline (if enabled). */
  private deadline(external?: AbortSignal): AbortSignal {
    const sources: AbortSignal[] = [];
    if (external) sources.push(external);
    if (this.runTimeoutMs > 0) sources.push(AbortSignal.timeout(this.runTimeoutMs));
    return AbortSignal.any(sources);
  }

  private aborted(signal: AbortSignal, cause: unknown): ExecutorAbortedError {
    const reason: unknown = signal.reason;
    const timedOut = reason instanceof Error && reason.name === "TimeoutError";
    return timedOut
      ? new ExecutorAbortedError(
          "timeout",
          `executor deadline of ${this.runTimeoutMs}ms exceeded`,
          {
            cause,
          },
        )
      : new ExecutorAbortedError("canceled", "executor run was canceled", { cause });
  }
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function asArgs(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "";
}

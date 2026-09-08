import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "../shared/logger.js";

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The MCP server is not connected: not started yet, exited, or stopped. */
export class McpUnavailableError extends Error {
  constructor(message = "MCP server is not connected") {
    super(message);
    this.name = "McpUnavailableError";
  }
}

/**
 * The tool ran and reported a failure of its own (`isError: true`), as opposed
 * to the protocol rejecting the call or the server being gone. Its own message
 * is the useful part - "note is too large", "knowledge base is full" - so it is
 * kept apart from transport failures rather than flattened into one Error.
 */
export class McpToolFailed extends Error {
  constructor(
    readonly tool: string,
    detail: string,
  ) {
    super(detail || "the tool reported an error");
    this.name = "McpToolFailed";
  }
}

export interface McpCallOptions {
  /** Cancels the request; the executor threads its run deadline through here. */
  signal?: AbortSignal;
}

/**
 * The tools an agent can call, and how it learns about them.
 *
 * The executor consumes this rather than a class, so one MCP server
 * (`McpToolClient`) and several (`McpToolPool`) are the same thing to it.
 * Everything the loop needs is here: what exists, how to call it, and whether
 * it is worth trying right now.
 */
export interface ToolProvider {
  /** Connects. Rejects when the tools cannot be reached at all. */
  start(): Promise<void>;
  /** Whether tool calls can be expected to work right now; drives `/readyz`. */
  isHealthy(): boolean;
  listTools(options?: McpCallOptions): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>, options?: McpCallOptions): Promise<string>;
  /** Releases everything held, child processes included. Idempotent. */
  stop(): Promise<void>;
}

export interface McpToolClientOptions {
  command: string;
  args: string[];
  logger: Logger;
  /**
   * Extra environment for the child, merged on top of CHILD_ENV_ALLOWLIST.
   * The allowlist stops the parent's secrets leaking by default; a variable
   * named here is an operator saying this child needs it, which is different.
   */
  env?: Record<string, string>;
  /**
   * Backoff for reconnecting after the child exits: the delay doubles from
   * `baseDelayMs` up to `maxDelayMs`. `maxAttempts: 0` (the default) retries
   * for ever - a tool server that is down is a degraded agent, not a dead one.
   */
  reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
  /** How long `stop()` waits for the child to exit before killing it. */
  stopTimeoutMs?: number;
  /** Seams for tests; they default to the real SDK classes and `process.kill`. */
  createTransport?: (params: StdioServerParameters) => StdioClientTransport;
  createClient?: () => Client;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

const DEFAULT_RECONNECT = { baseDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 0 };
const DEFAULT_STOP_TIMEOUT_MS = 5_000;

/**
 * Thin wrapper around the MCP SDK client that:
 *   - spawns the kb-mcp-server as a child process over stdio,
 *   - lists its tools at startup so the agent can pass them to Claude,
 *   - forwards `callTool` calls and normalises the textual response,
 *   - notices when the child dies and reconnects with backoff.
 *
 * The last point is what turns "the child crashed" from a silent failure -
 * every tool call failing with a transport error while /healthz still said ok
 * and the executor kept advertising tools it could not run - into a visible,
 * self-healing one: `isHealthy()` drives `/readyz`, calls made while
 * disconnected reject with McpUnavailableError, and the tool cache is dropped
 * because the next server may advertise a different set.
 */
export class McpToolClient implements ToolProvider {
  private connection?: { client: Client; transport: StdioClientTransport };
  private toolsCache?: McpToolDescriptor[];
  /**
   * Bumped whenever the tool list this client holds stops being the server's:
   * a list_changed notification, a connection closing, a stop. A listing in
   * flight carries the number it started on and caches only if it still
   * matches, so an invalidation that lands mid-listing is not undone by the
   * answer that was already on the wire.
   */
  private toolsGeneration = 0;
  private healthy = false;
  private stopped = false;
  /** The connect() attempt in flight, so stop() can wait for one to finish. */
  private connecting?: Promise<void>;
  /**
   * The transport of that attempt, held from the moment it exists so stop()
   * can reach the child of a handshake that never finishes.
   */
  private pendingTransport?: StdioClientTransport;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempts = 0;

  private readonly logger: Logger;
  private readonly reconnect: Required<NonNullable<McpToolClientOptions["reconnect"]>>;
  private readonly stopTimeoutMs: number;
  private readonly createTransport: NonNullable<McpToolClientOptions["createTransport"]>;
  private readonly createClient: NonNullable<McpToolClientOptions["createClient"]>;
  private readonly kill: NonNullable<McpToolClientOptions["kill"]>;

  constructor(private readonly opts: McpToolClientOptions) {
    this.logger = opts.logger;
    this.reconnect = { ...DEFAULT_RECONNECT, ...opts.reconnect };
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.createTransport = opts.createTransport ?? ((params) => new StdioClientTransport(params));
    this.createClient =
      opts.createClient ??
      (() => new Client({ name: "knowledge-agent", version: "0.1.0" }, { capabilities: {} }));
    this.kill = opts.kill ?? ((pid, signal) => process.kill(pid, signal));
  }

  /** Spawns the server and completes the MCP handshake. Rejects if the child cannot start. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  /** Whether a live connection to the server exists right now. `/readyz` reports this. */
  isHealthy(): boolean {
    return this.healthy;
  }

  /**
   * Every tool the server advertises, cached until the connection is replaced.
   *
   * `tools/list` is paginated, and a server with more tools than its page size
   * answers the first page with a `nextCursor`. Reading one page cached that
   * page as the whole set: the tools after it were never shown to the model and
   * could not be called for the life of the connection. The pages are followed
   * to the end, with a bound on how many: a server that keeps handing back a
   * cursor - a bug, or a cursor that does not advance - must not spin here.
   * A list that bound cut short is not cached, because caching it would make
   * the prefix this connection's whole tool list for good.
   */
  async listTools(options: McpCallOptions = {}): Promise<McpToolDescriptor[]> {
    if (this.toolsCache) return this.toolsCache;
    const client = this.expectConnected();
    const generation = this.toolsGeneration;
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    let complete = false;

    let chars = 0;
    let overBudget = false;

    for (let page = 0; page < MAX_TOOL_PAGES && !overBudget; page++) {
      const answer = await client.listTools(cursor ? { cursor } : undefined, {
        signal: options.signal,
      });
      for (const t of answer.tools) {
        const tool: McpToolDescriptor = {
          name: t.name,
          description: t.description ?? "",
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        };
        chars += JSON.stringify(tool).length;

        if (tools.length >= MAX_TOOLS || chars > MAX_TOOL_LIST_CHARS) {
          overBudget = true;
          break;
        }

        tools.push(tool);
      }

      if (overBudget) break;

      const next = answer.nextCursor;
      if (!next || next === cursor) {
        complete = true;
        break;
      }
      cursor = next;
    }

    // A list the page guard cut short is not this server's tool list, and
    // caching it made that prefix the tool list for the life of the
    // connection - the same permanence the pagination fix was about, arrived
    // at from the other side. Returned but not kept, so the next turn asks
    // again and a server that comes back under the bound is read whole.
    if (!complete) {
      this.logger.warn(
        { pages: MAX_TOOL_PAGES, tools: tools.length, chars, overBudget },
        overBudget
          ? "MCP server advertises more tools than we will hold; the list is incomplete and will not be cached"
          : "MCP server has more tool pages than we read; the list is incomplete and will not be cached",
      );

      return tools;
    }

    // The list has to still be the one this client is holding out for. A
    // list_changed notification arriving while the pages were being read
    // cleared a cache that was already empty, and this line then wrote the
    // pre-change list back into it - so the invalidation was undone by the
    // answer it was meant to invalidate, and the stale list stood for the life
    // of the connection. Same for a connection that closed and came back
    // underneath: those tools are another server's.
    if (this.toolsGeneration !== generation || this.connection?.client !== client) {
      this.logger.info("the MCP tool list changed while it was being read; it will be read again");

      return tools;
    }

    this.toolsCache = tools;
    return this.toolsCache;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpCallOptions = {},
  ): Promise<string> {
    const result = await this.expectConnected().callTool({ name, arguments: args }, undefined, {
      signal: options.signal,
    });
    const described = withinResultBudget(describeResult(result));
    if (result.isError) throw new McpToolFailed(name, described);
    return described || "(empty tool response)";
  }

  /**
   * Closes the connection and waits for the child to exit, killing it if it
   * does not within `stopTimeoutMs`. Safe to call more than once, and it stops
   * any reconnect that was pending.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    // A reconnect whose timer fired just before this is sitting inside the
    // handshake, and a handshake in progress has published no connection yet -
    // so there was nothing here to close and stop() returned at once. The
    // guard that closes such an attempt runs at the end of it, which by then
    // could be after the process had gone: the child it spawned outlived the
    // agent. Waiting for the attempt is what makes this the end of both.
    //
    // For as long as the child gets to shut down cleanly, and no longer. An
    // unbounded wait was the same failure from the other side: the SDK waits
    // on `initialize`, a server that is spawned and then says nothing never
    // sends one, and shutdown hung on a handshake that was never going to
    // finish until the supervisor gave up on the agent - leaving that child
    // running with nobody left to close it.
    if (this.connecting) {
      const settled = await withTimeout(
        this.connecting.then(
          () => true,
          () => true,
        ),
        this.stopTimeoutMs,
      );

      if (!settled) await this.abandonHandshake();
    }

    const conn = this.connection;
    this.connection = undefined;
    this.healthy = false;
    this.forgetTools();
    if (!conn) return;

    const pid = conn.transport.pid;
    const exited = await withTimeout(
      conn.client.close().then(
        () => true,
        (err: unknown) => {
          this.logger.warn({ err }, "closing the MCP connection failed");
          return false;
        },
      ),
      this.stopTimeoutMs,
    );
    if (!exited) {
      this.logger.warn({ pid }, "MCP server did not exit in time; killing it");
      if (pid !== null) {
        try {
          this.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }

  /**
   * Lets go of a handshake that is not going to finish, and of its child.
   *
   * The attempt itself is left running - there is no cancelling a promise -
   * but it holds nothing that matters afterwards: it publishes no connection
   * once `stopped` is set, and the process it spawned is gone by the time it
   * notices. Killing before closing because close() would be one more thing to
   * wait for from a server that has already stopped answering.
   */
  private async abandonHandshake(): Promise<void> {
    const transport = this.pendingTransport;
    this.pendingTransport = undefined;
    if (!transport) return;

    const pid = transport.pid;
    this.logger.warn({ pid }, "the MCP handshake did not finish in time; abandoning it");

    if (pid !== null) {
      try {
        this.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }

    await withTimeout(transport.close(), this.stopTimeoutMs);
  }

  /**
   * One attempt at the server, tracked while it runs so stop() can wait for it.
   */
  private connect(): Promise<void> {
    const attempt = this.openConnection().finally(() => {
      if (this.connecting === attempt) this.connecting = undefined;
    });
    this.connecting = attempt;

    return attempt;
  }

  private async openConnection(): Promise<void> {
    const transport = this.createTransport({
      command: this.opts.command,
      args: this.opts.args,
      env: { ...childEnv(process.env), ...this.opts.env },
      stderr: "pipe",
    });
    // Published before the handshake starts, because that is when stop() may
    // need it: everything below can hang, and the child is spawned by the
    // first line of it.
    this.pendingTransport = transport;

    try {
      await this.handshake(transport);
    } finally {
      // Unless a later attempt has taken the field over in the meantime.
      if (this.pendingTransport === transport) this.pendingTransport = undefined;
    }
  }

  private async handshake(transport: StdioClientTransport): Promise<void> {
    // The stream exists before the child does, so nothing it prints at startup
    // is lost. Anything a tool server writes to stderr is a problem report; it
    // goes out at warn, one line at a time, so log tooling can index it.
    const stderr = transport.stderr;
    if (stderr) forwardLines(stderr, (line) => this.logger.warn({ src: "mcp-server" }, line));

    const client = this.createClient();
    client.onerror = (err) => this.logger.warn({ err }, "MCP connection error");
    client.onclose = () => this.onConnectionClosed(client);
    // A server may add or remove tools while connected - that is what the
    // notification is for - and the cache was only ever dropped when the
    // connection was. Every turn after such a change offered the model the
    // tools of a server that no longer has them: a call to one it dropped
    // comes back an error, and one it added could not be reached for the life
    // of the connection. Dropped rather than re-read, so the cost lands on the
    // next turn that actually needs the list.
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (this.connection?.client !== client) return;
      this.forgetTools();
      this.logger.info("MCP server changed its tool list; it will be read again");
    });
    try {
      await client.connect(transport);
    } catch (err) {
      // The transport spawns the child before the handshake starts, so a
      // rejection here - an unsupported initialize answer, a server that dies
      // mid-negotiation - leaves a running child nobody is holding: start()
      // propagates, the pool only stops the clients whose start() fulfilled,
      // and the entrypoint exits with the SDK's own cleanup still in flight.
      // Closed here, before the caller ever hears about it.
      await Promise.allSettled([client.close(), transport.close()]);

      throw err;
    }

    // stop() only closes what it can see. A reconnect timer that fired just
    // before shutdown is still awaiting this connect, and publishing it now
    // would mark the pool healthy again and leave the child it just spawned
    // running after the agent is gone.
    if (this.stopped) {
      await client.close().catch(() => undefined);

      return;
    }

    this.connection = { client, transport };
    this.healthy = true;
    this.reconnectAttempts = 0;
    this.logger.info({ pid: transport.pid }, "MCP client connected");
  }

  /**
   * Drops the cached tool list and marks every listing in flight as reading a
   * list that is no longer this client's.
   */
  private forgetTools(): void {
    this.toolsCache = undefined;
    this.toolsGeneration++;
  }

  private onConnectionClosed(client: Client): void {
    // A connection we already replaced, or closed ourselves in stop().
    if (this.connection?.client !== client) return;
    this.connection = undefined;
    this.healthy = false;
    this.forgetTools();
    if (this.stopped) return;
    this.logger.error("MCP server connection closed unexpectedly");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    // A connect that fails while stop() is waiting for it must not arm a new
    // timer behind the one stop() just cleared.
    if (this.stopped) return;

    const { baseDelayMs, maxDelayMs, maxAttempts } = this.reconnect;
    if (maxAttempts > 0 && this.reconnectAttempts >= maxAttempts) {
      this.logger.error(
        { attempts: this.reconnectAttempts },
        "MCP reconnect attempts exhausted; tools stay unavailable",
      );
      return;
    }
    const attempt = this.reconnectAttempts++;
    const delayMs = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
    this.logger.warn({ attempt: attempt + 1, delayMs }, "reconnecting to the MCP server");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      this.connect().catch((err: unknown) => {
        this.logger.warn({ err }, "MCP reconnect failed");
        this.scheduleReconnect();
      });
    }, delayMs);
    // A pending reconnect must not keep a shutting-down process alive.
    this.reconnectTimer.unref();
  }

  private expectConnected(): Client {
    if (!this.connection || !this.healthy) throw new McpUnavailableError();
    return this.connection.client;
  }
}

/** Pages of `tools/list` this follows before giving up on a server's cursor. */
const MAX_TOOL_PAGES = 50;

/**
 * How much of a server's catalogue this will hold, and hand to the model.
 *
 * The page bound alone bounded nothing: fifty individually acceptable frames
 * still add up, every descriptor and input schema was appended without a total,
 * and the executor puts the whole catalogue in every model request - so a
 * server with a large but valid catalogue could take the memory of the process
 * and then the room in the request, leaving that configuration unable to answer
 * at all. These are bounds, not recommendations: a server anywhere near them is
 * one to look at.
 */
const MAX_TOOLS = 200;
const MAX_TOOL_LIST_CHARS = 200_000;

/**
 * How much of one tool result travels on, for the same reason as the list.
 *
 * A single valid answer can approach the stdio transport's multi-megabyte
 * frame, and this one goes into the next model request *and* stays in the
 * task's artifact for as long as the task is kept: one such result overruns
 * the model's context and fails the run, and a handful of them cost tens of
 * megabytes of retained memory each. Cut rather than refused, because most of
 * a large answer is usually the answer - and cut with a marker, so the model
 * reads a truncated document as truncated instead of taking half a JSON object
 * for the whole of one. MCP_SERVERS points at arbitrary external children, so
 * this is not a bound the servers can be trusted to keep themselves.
 */
const MAX_TOOL_RESULT_CHARS = 100_000;

function withinResultBudget(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;

  return (
    text.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n[truncated: the tool returned ${text.length} characters and the first ${MAX_TOOL_RESULT_CHARS} are shown]`
  );
}

/**
 * A tool result as the model should read it.
 *
 * Text blocks are the common case and stay exactly as they were. What the old
 * `collectText` alone could not see is everything else a tool may legitimately
 * answer with: `structuredContent` (with, per the spec, an empty `content` for
 * a server that does not duplicate it), an embedded resource, an image. Each of
 * those came back as "(empty tool response)", so the model lost the answer it
 * had asked for and either invented one or called the tool again - which for a
 * tool with side effects is the worse half of the two.
 */
export function describeResult(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const { content, structuredContent } = result as {
    content?: unknown;
    structuredContent?: unknown;
  };

  const text = collectText(content);
  const parts = [text, describeBlocks(content)].filter(Boolean);

  // Only text suppresses the structured payload, because only text can be that
  // payload written out again - which is what the spec expects of a server
  // serving clients that read text alone, and reading it twice is the thing to
  // avoid. A marker names a block, it does not carry its fields: a result
  // pairing an image with structuredContent reached the model as
  // "[image (image/png)]" and nothing else, which is the whole answer missing
  // behind a description of its envelope.
  if (text === "" && structuredContent !== undefined) {
    parts.push(safeJson(structuredContent));
  }

  return parts.join("\n");
}

/**
 * The non-text blocks, named rather than rendered: an image or a 200 KB PDF
 * belongs in the model's context as "there is one, here is what it is", not as
 * its base64. An embedded resource carries its text when it has any, which is
 * the one case where the payload is what the caller asked for.
 */
function describeBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const lines: string[] = [];

  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const { type } = block as { type?: string };
    if (type === undefined || type === "text") continue;

    if (type === "resource") {
      const resource = (block as { resource?: { uri?: string; text?: string; mimeType?: string } })
        .resource;
      const uri = resource?.uri ?? "(no uri)";
      lines.push(
        resource?.text !== undefined
          ? `[resource ${uri}]\n${resource.text}`
          : `[resource ${uri}${resource?.mimeType ? ` (${resource.mimeType})` : ""}]`,
      );
      continue;
    }

    // A resource link is a pointer, and the pointer is the whole content of
    // the block: its uri and name are both required by the protocol. Rendered
    // as a bare "[resource_link]" the model was told a resource exists and not
    // which one, so it could neither name it to the user nor read it with the
    // tool that takes a uri - the one thing a link is for.
    if (type === "resource_link") {
      const link = block as {
        uri?: string;
        name?: string;
        description?: string;
        mimeType?: string;
      };
      const head = `[resource_link ${link.name ?? "(unnamed)"} -> ${link.uri ?? "(no uri)"}${
        link.mimeType ? ` (${link.mimeType})` : ""
      }]`;
      lines.push(link.description ? `${head}\n${link.description}` : head);
      continue;
    }

    const mime = (block as { mimeType?: string }).mimeType;
    lines.push(`[${type}${mime ? ` (${mime})` : ""}]`);
  }

  return lines.join("\n");
}

/** JSON the model can read, or a note that the value would not serialise. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "(structured content that could not be serialised)";
  }
}

export function collectText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } =>
      Boolean(c && typeof c === "object" && (c as { type?: string }).type === "text"),
    )
    .map((c) => c.text)
    .join("\n");
}

/**
 * How much of one line is held before it is emitted anyway.
 *
 * A child that writes without ever sending a newline - a JSON blob on the wrong
 * descriptor, a progress bar made of carriage returns, a stack trace built one
 * write at a time - had every byte of it accumulate here, and the agent's
 * memory grew with a stream it does not control. Cut instead, and nothing is
 * lost: the line arrives in pieces, which costs exactly what the same bytes
 * would have cost had the child put newlines in them.
 */
const MAX_LINE_LENGTH = 8 * 1024;

/** Re-emits a byte stream as complete, non-empty lines (the last partial line on end). */
export function forwardLines(stream: NodeJS.EventEmitter, onLine: (line: string) => void): void {
  let pending = "";
  stream.on("data", (chunk: Buffer | string) => {
    pending += chunk.toString();
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).trimEnd();
      pending = pending.slice(newline + 1);
      if (line) onLine(line);
      newline = pending.indexOf("\n");
    }
    while (pending.length >= MAX_LINE_LENGTH) {
      const line = pending.slice(0, MAX_LINE_LENGTH).trimEnd();
      pending = pending.slice(MAX_LINE_LENGTH);
      if (line) onLine(line);
    }
  });
  stream.on("end", () => {
    const line = pending.trimEnd();
    pending = "";
    if (line) onLine(line);
  });
}

/** Resolves to `false` if `promise` has not settled within `ms`; the timer never outlives the race. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | false> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

/**
 * Variables the knowledge-base server actually reads, plus the ones the OS
 * needs to start a Node process at all.
 *
 * `MCP_KB_PATH` selects the note store and `MCP_KB_MAX_*` cap it; `LOG_LEVEL`
 * and `NODE_ENV` configure the shared logger. The rest is what
 * `process.execPath` needs to resolve modules and a home directory
 * (`SystemRoot` and `COMSPEC` are the Windows equivalents; child processes
 * fail to spawn there without them).
 */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "MCP_KB_PATH",
  "MCP_KB_MAX_NOTES",
  "MCP_KB_MAX_NOTE_CHARS",
  "LOG_LEVEL",
  "NODE_ENV",
  "NODE_PATH",
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "SystemRoot",
  "COMSPEC",
];

/**
 * Builds the environment for the spawned MCP server.
 *
 * This used to forward the agent's entire environment, which handed the child
 * every secret the parent holds - `ANTHROPIC_API_KEY` and `A2A_AUTH_TOKEN`
 * among them - even though the knowledge-base server reads neither. That is
 * worth avoiding on its own (a bug or a malicious dependency in the child can
 * read `process.env` and exfiltrate the model credentials over the network it
 * already has), and more so because this file is the template a reader copies
 * when pointing the agent at a third-party MCP server, where the child is not
 * code they wrote at all.
 *
 * An allowlist rather than a denylist of secret-looking names: a denylist has
 * to be updated every time a new credential is introduced, and the failure mode
 * of forgetting is silent leakage. Here, forgetting a variable makes the child
 * visibly misbehave instead.
 */
export function childEnv(
  env: NodeJS.ProcessEnv,
  allowlist: readonly string[] = CHILD_ENV_ALLOWLIST,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of allowlist) {
    const value = env[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

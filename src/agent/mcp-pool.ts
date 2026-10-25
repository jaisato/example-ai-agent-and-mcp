import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Logger } from "../shared/logger.js";
import {
  McpToolClient,
  McpUnavailableError,
  type McpCallOptions,
  type McpToolClientOptions,
  type McpToolDescriptor,
  type ToolProvider,
} from "./mcp-client.js";

/** Separates the server from the tool in a namespaced name: `server__tool`. */
export const NAMESPACE_SEPARATOR = "__";

/** Most MCP servers one agent will manage; each one is a child process. */
export const MAX_SERVERS = 10;

/**
 * How much of the combined catalogue reaches the model, across every server.
 *
 * Per-client bounds do not compose: each is a bound on one answer, and this is
 * the bound on the sum, which is what actually travels in a request.
 */
export const MAX_POOL_TOOLS = 256;
export const MAX_POOL_TOOL_CHARS = 300_000;

/**
 * What Claude accepts as a tool name: `^[a-zA-Z0-9_-]{1,128}$`.
 *
 * A qualified name has to satisfy it, and an MCP server's own names need not:
 * the MCP spec puts no such restriction on them, so a perfectly valid
 * `files.read` - or a name long enough that the server prefix pushes it past
 * 128 - produced a `messages.create` the API rejects outright. That is one
 * unusable server taking the whole agent's answer with it, before the model is
 * even asked.
 */
const CLAUDE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * A server name has to survive being half of a tool name, so it may not contain
 * the separator, and it has to be legible to the model, so it is kept to the
 * characters a tool name allows anyway.
 */
const serverName = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "must be alphanumeric with - or _")
  .refine((name) => !name.includes(NAMESPACE_SEPARATOR), {
    message: `must not contain "${NAMESPACE_SEPARATOR}"`,
  });

const serverConfig = z.object({
  name: serverName,
  command: z.string().min(1),
  args: z.array(z.string()).max(64).default([]),
  /**
   * Extra environment for this child, on top of the allowlist in
   * `mcp-client.ts`. An operator naming a variable here is saying the child
   * should have it; the allowlist exists to stop everything else leaking by
   * default, not to overrule that.
   */
  env: z.record(z.string(), z.string()).optional(),
});

const serversConfig = z
  .array(serverConfig)
  .min(1)
  .max(MAX_SERVERS)
  .refine((servers) => new Set(servers.map((s) => s.name)).size === servers.length, {
    message: "server names must be unique",
  });

export type McpServerConfig = z.infer<typeof serverConfig>;

/** Thrown for a malformed `MCP_SERVERS`; the entrypoint prints it and exits. */
export class McpServersConfigError extends Error {}

/**
 * Parses `MCP_SERVERS`, a JSON array of `{name, command, args, env?}`.
 *
 * Returns undefined when it is unset or blank, which means "use the bundled
 * knowledge server" - the whole point of the example running with no config.
 * Anything present but unusable throws: a typo in a server list should stop
 * the agent at boot, not quietly leave it with fewer tools than the operator
 * thinks it has.
 */
export function parseMcpServers(raw: string | undefined): McpServerConfig[] | undefined {
  const text = raw?.trim();
  if (!text) return undefined;

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new McpServersConfigError(
      `MCP_SERVERS is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = serversConfig.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new McpServersConfigError(`MCP_SERVERS is invalid: ${detail}`);
  }
  return parsed.data;
}

export interface McpToolPoolOptions {
  servers: McpServerConfig[];
  logger: Logger;
  /** Passed to every client: reconnect policy, stop timeout, test seams. */
  clientOptions?: Omit<McpToolClientOptions, "command" | "args" | "logger" | "env">;
  /** Builds one client; defaults to a real `McpToolClient`. Replaced in tests. */
  createClient?: (config: McpServerConfig, logger: Logger) => ToolProvider;
}

/** What `/readyz` reports about one managed server. */
export interface ServerHealth {
  name: string;
  healthy: boolean;
}

/**
 * Several MCP servers behind one ToolProvider.
 *
 * A useful agent outgrows one tool server: knowledge here, a ticket system
 * there, something internal beside them. Running one `McpToolClient` per server
 * is the easy half; the hard half is that two servers may both call a tool
 * `search`, and that the model must be able to say which one it means. So every
 * tool is advertised as `server__tool`, and `callTool` routes on that prefix.
 * The prefix is unconditional - a one-server pool namespaces too - because a
 * name that changes shape when a second server is configured is a name nobody
 * can reason about.
 *
 * Each server keeps its own connection, cache, health flag and reconnect
 * backoff, because they fail independently: one child crashing must not take
 * the other's tools away. `listTools` therefore returns what is reachable
 * *now*, and the executor rebuilds the tool list on every run.
 *
 * Startup is the exception to that independence: `start()` rejects if any
 * server fails to connect, after stopping the ones that did. A server named in
 * MCP_SERVERS that cannot start is a configuration error, and an agent that
 * boots green while silently missing half its tools is worse than one that
 * refuses to boot.
 */
export class McpToolPool implements ToolProvider {
  private readonly clients = new Map<string, ToolProvider>();
  private readonly logger: Logger;

  constructor(opts: McpToolPoolOptions) {
    this.logger = opts.logger;
    const create = opts.createClient ?? defaultClient(opts.clientOptions);
    for (const config of opts.servers) {
      this.clients.set(config.name, create(config, opts.logger.child({ mcpServer: config.name })));
    }
  }

  async start(): Promise<void> {
    // allSettled, not all. `all` rejects the moment one start fails, while the
    // others are still connecting: a child that comes up after that rejection
    // used to add itself to a list the cleanup had already walked, so the one
    // child left running was precisely the one the cleanup exists to kill.
    // Waiting for every start to settle means the list is complete when it is
    // read.
    const results = await Promise.allSettled(
      [...this.clients].map(async ([name, client]) => {
        await client.start();
        this.logger.debug({ mcpServer: name }, "MCP server started");
        return client;
      }),
    );

    const failed = results.find((result) => result.status === "rejected");
    if (!failed) return;

    // Leave no child behind when the pool as a whole could not come up.
    const started = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    await Promise.all(started.map((client) => client.stop().catch(() => undefined)));

    throw failed.reason;
  }

  /** Ready only when every server is: a missing server is missing tools. */
  isHealthy(): boolean {
    return this.health().every((server) => server.healthy);
  }

  /** Per-server health, for `/readyz` to report which one is down. */
  health(): ServerHealth[] {
    return [...this.clients].map(([name, client]) => ({ name, healthy: client.isHealthy() }));
  }

  /** The names of the servers being managed, in configuration order. */
  get servers(): string[] {
    return [...this.clients.keys()];
  }

  /**
   * Every tool of every reachable server, namespaced.
   *
   * A server that is down contributes nothing rather than failing the call: the
   * model can still use what is up, and the executor asks again next run. A
   * server that fails for another reason is logged and skipped for the same
   * reason - one broken tool server must not make the agent answerless.
   */
  async listTools(options: McpCallOptions = {}): Promise<McpToolDescriptor[]> {
    const perServer = await Promise.all(
      [...this.clients].map(async ([name, client]) => {
        try {
          const tools = await client.listTools(options);
          return tools.flatMap((tool) => {
            const qualified = qualify(name, tool.name);
            if (!CLAUDE_TOOL_NAME.test(qualified)) {
              // Dropped rather than advertised: a name the API refuses fails
              // the whole request, so one such tool would cost every answer.
              // The rest of the server's tools keep working.
              this.logger.warn(
                { mcpServer: name, tool: tool.name, qualified },
                "tool not advertised: the namespaced name is not one Claude accepts",
              );
              return [];
            }
            return [{ ...tool, name: qualified }];
          });
        } catch (err) {
          if (!(err instanceof McpUnavailableError)) {
            this.logger.warn({ err, mcpServer: name }, "listing tools failed");
          }
          return [];
        }
      }),
    );
    return this.withinBudget(perServer.flat());
  }

  /**
   * The catalogue as it will be sent, cut to what one request can carry.
   *
   * Each client bounds its own answer, and MAX_SERVERS of them still add up:
   * ten catalogues at those bounds is two thousand tools and two million
   * characters of schema in every model request, which is a valid
   * configuration that can answer nothing. The pool is where that total exists,
   * so it is where it is bounded - in configuration order, so which tools
   * survive is the operator's ordering rather than whichever server answered
   * first.
   */
  private withinBudget(tools: McpToolDescriptor[]): McpToolDescriptor[] {
    const kept: McpToolDescriptor[] = [];
    let chars = 0;

    for (const tool of tools) {
      chars += JSON.stringify(tool).length;

      if (kept.length >= MAX_POOL_TOOLS || chars > MAX_POOL_TOOL_CHARS) {
        this.logger.warn(
          { advertised: kept.length, offered: tools.length, chars },
          "more tools than one request will carry; the catalogue is cut to what fits",
        );

        return kept;
      }

      kept.push(tool);
    }

    return kept;
  }

  /** Routes `server__tool` to that server, calling it by its own name. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpCallOptions = {},
  ): Promise<string> {
    const route = this.route(name);
    return route.client.callTool(route.tool, args, options);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.clients.values()].map((client) => client.stop()));
  }

  private route(name: string): { client: ToolProvider; tool: string } {
    const separator = name.indexOf(NAMESPACE_SEPARATOR);
    const server = namespaceOf(name);
    const tool = name.slice(separator + NAMESPACE_SEPARATOR.length);
    const client = this.clients.get(server);
    // MethodNotFound rather than a bare Error: `tool-error.ts` turns it into
    // `invalid_arguments`, which tells the model to fix the name it invented
    // rather than to retry the same one.
    if (!client || !tool) {
      throw new McpError(ErrorCode.MethodNotFound, `unknown tool '${name}'`);
    }
    return { client, tool };
  }
}

export function qualify(server: string, tool: string): string {
  return `${server}${NAMESPACE_SEPARATOR}${tool}`;
}

/**
 * Which server a qualified tool name belongs to, or `""` for a bare name.
 *
 * Routing needs it, and so does a failure: a server that goes down takes only
 * its own tools with it, and the model is told which prefix to stop calling.
 * Both read the prefix the same way, from here, so a name the pool routes one
 * way cannot be reported as belonging to another.
 */
export function namespaceOf(name: string): string {
  const separator = name.indexOf(NAMESPACE_SEPARATOR);
  return separator === -1 ? "" : name.slice(0, separator);
}

function defaultClient(
  clientOptions: McpToolPoolOptions["clientOptions"],
): (config: McpServerConfig, logger: Logger) => ToolProvider {
  return (config, logger) =>
    new McpToolClient({
      ...clientOptions,
      command: config.command,
      args: config.args,
      env: config.env,
      logger,
    });
}

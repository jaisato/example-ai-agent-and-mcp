import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Logger } from "../shared/logger.js";

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Thin wrapper around the MCP SDK client that:
 *   - spawns the kb-mcp-server as a child process over stdio,
 *   - lists its tools at startup so the agent can pass them to Claude,
 *   - forwards `callTool` calls and normalises the textual response.
 */
export class McpToolClient {
  private client?: Client;
  private transport?: StdioClientTransport;
  private toolsCache?: McpToolDescriptor[];

  constructor(
    private readonly opts: { command: string; args: string[]; logger: Logger },
  ) {}

  async start(): Promise<void> {
    this.transport = new StdioClientTransport({
      command: this.opts.command,
      args: this.opts.args,
      env: childEnv(process.env),
      stderr: "pipe",
    });
    this.client = new Client(
      { name: "knowledge-agent", version: "0.1.0" },
      { capabilities: {} },
    );
    await this.client.connect(this.transport);
    this.opts.logger.info("MCP client connected");

    // Drain stderr from the child server into our logger so problems surface.
    const stderr = this.transport.stderr;
    if (stderr) {
      stderr.on("data", (chunk: Buffer) => {
        const line = chunk.toString().trimEnd();
        if (line) this.opts.logger.debug({ src: "mcp-server" }, line);
      });
    }
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    if (this.toolsCache) return this.toolsCache;
    const c = this.expect();
    const { tools } = await c.listTools();
    this.toolsCache = tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
        type: "object",
        properties: {},
      },
    }));
    return this.toolsCache;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const c = this.expect();
    const result = await c.callTool({ name, arguments: args });
    if (result.isError) {
      const text = collectText(result.content);
      throw new Error(`MCP tool '${name}' failed: ${text || "unknown error"}`);
    }
    return collectText(result.content) || "(empty tool response)";
  }

  async stop(): Promise<void> {
    await this.client?.close();
    this.client = undefined;
    this.transport = undefined;
  }

  private expect(): Client {
    if (!this.client) throw new Error("MCP client not started");
    return this.client;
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
 * Variables the knowledge-base server actually reads, plus the ones the OS
 * needs to start a Node process at all.
 *
 * `MCP_KB_PATH` selects the note store, `LOG_LEVEL` and `NODE_ENV` configure
 * the shared logger. The rest is what `process.execPath` needs to resolve
 * modules and a home directory (`SystemRoot` and `COMSPEC` are the Windows
 * equivalents; child processes fail to spawn there without them).
 */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "MCP_KB_PATH",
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

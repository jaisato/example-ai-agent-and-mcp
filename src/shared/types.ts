/**
 * Minimal A2A (Agent-to-Agent) protocol types.
 *
 * This is a focused subset of https://a2aproject.github.io/A2A/ — enough to
 * make the example self-contained without pulling the full spec. The agent
 * implements `message/send` and `tasks/get` over JSON-RPC 2.0.
 */

export type TextPart = { kind: "text"; text: string };
export type DataPart = { kind: "data"; data: Record<string, unknown> };
export type Part = TextPart | DataPart;

export type Role = "user" | "agent";

export interface Message {
  messageId: string;
  role: Role;
  parts: Part[];
  /** Set on agent replies; ties the message to a task. */
  taskId?: string;
  /** Conversation/session id; agents echo it back to keep turns grouped. */
  contextId?: string;
}

export type TaskState =
  "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled";

export interface TaskStatus {
  state: TaskState;
  /** ISO-8601 timestamp. */
  timestamp: string;
  /** Optional message describing the current status (e.g. an error). */
  message?: Message;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  parts: Part[];
}

export interface Task {
  kind: "task";
  id: string;
  contextId: string;
  status: TaskStatus;
  history: Message[];
  artifacts: Artifact[];
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
}

export interface AgentProvider {
  organization: string;
  url: string;
}

/** The subset of A2A security schemes this agent can advertise (OpenAPI-shaped). */
export interface HttpSecurityScheme {
  type: "http";
  scheme: string;
  bearerFormat?: string;
  description?: string;
}

export type SecurityScheme = HttpSecurityScheme;

export interface AgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  /** Transport the `url` speaks; this agent only offers JSON-RPC over HTTP. */
  preferredTransport?: string;
  provider?: AgentProvider;
  documentationUrl?: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  /** Declared only when the endpoint actually requires authentication. */
  securitySchemes?: Record<string, SecurityScheme>;
  /** Which of the schemes a request must satisfy (any entry suffices). */
  security?: Record<string, string[]>[];
}

// JSON-RPC 2.0 envelopes -----------------------------------------------------

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: P;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result: R;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcError;

// Method-specific shapes -----------------------------------------------------

export interface MessageSendParams {
  message: Message;
}

export interface TasksGetParams {
  id: string;
}

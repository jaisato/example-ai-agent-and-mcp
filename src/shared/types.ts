/**
 * Minimal A2A (Agent-to-Agent) protocol types.
 *
 * This is a focused subset of https://a2aproject.github.io/A2A/ — enough to
 * make the example self-contained without pulling the full spec. The agent
 * implements `message/send`, `message/stream`, `tasks/get` and `tasks/cancel`
 * over JSON-RPC 2.0.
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
  /** Free-form annotations, e.g. the model usage that produced the artifact. */
  metadata?: Record<string, unknown>;
}

export interface Task {
  kind: "task";
  id: string;
  contextId: string;
  status: TaskStatus;
  history: Message[];
  artifacts: Artifact[];
  /** Free-form annotations, e.g. the request id the task was created under. */
  metadata?: Record<string, unknown>;
}

// Streaming events (`message/stream`) -----------------------------------------

/** A status change of a task; `final: true` marks the last event of a stream. */
export interface TaskStatusUpdateEvent {
  kind: "status-update";
  taskId: string;
  contextId: string;
  status: TaskStatus;
  final: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * A new or updated artifact. With `append: true` the parts extend the artifact
 * previously sent under the same `artifactId`; otherwise they replace it.
 * `lastChunk: true` marks the artifact complete.
 */
export interface TaskArtifactUpdateEvent {
  kind: "artifact-update";
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

/** What a `message/stream` SSE `data:` line carries in its `result`. */
export type StreamResult = Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent;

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

export interface TasksCancelParams {
  id: string;
}

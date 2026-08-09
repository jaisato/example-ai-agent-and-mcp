import { z } from "zod";

/**
 * Runtime validation for the JSON-RPC params.
 *
 * The handlers used to cast `body.params` straight to their TypeScript shape,
 * which is a compile-time promise about data that arrives over the network. A
 * request with `params.message.parts` missing reached `.filter(...)` and threw
 * a TypeError, and `tasks/get` without an `id` looked up `undefined`. Parsing
 * with zod turns both into a proper -32602 "Invalid params".
 */

const textPart = z.object({
  kind: z.literal("text"),
  text: z.string(),
});

const dataPart = z.object({
  kind: z.literal("data"),
  data: z.record(z.unknown()),
});

const part = z.discriminatedUnion("kind", [textPart, dataPart]);

const message = z.object({
  messageId: z.string().min(1),
  role: z.enum(["user", "agent"]),
  parts: z.array(part).min(1),
  taskId: z.string().min(1).optional(),
  contextId: z.string().min(1).optional(),
});

export const messageSendParamsSchema = z.object({
  message: message.refine((m) => m.role === "user", {
    message: "params.message must be a user message",
  }),
});

export const tasksGetParamsSchema = z.object({
  id: z.string().min(1),
});

export type MessageSendParamsInput = z.infer<typeof messageSendParamsSchema>;
export type TasksGetParamsInput = z.infer<typeof tasksGetParamsSchema>;

/** Flattens a ZodError into a single line suitable for an RPC error message. */
export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

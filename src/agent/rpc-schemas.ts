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
  data: z.record(z.string(), z.unknown()),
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
  message: message
    .refine((m) => m.role === "user", {
      message: "params.message must be a user message",
    })
    // handleMessageSend() joins the text parts and rejects an empty result. A
    // message carrying only data parts, or text that is blank, satisfies the
    // shape but not that precondition, so it used to pass validation and then
    // throw inside the handler - reported as -32603 "Internal error" and logged
    // as a server fault, when the request was simply unusable.
    .refine((m) => m.parts.some((part) => part.kind === "text" && part.text.trim() !== ""), {
      message: "params.message.parts must contain at least one non-empty text part",
    }),
});

export const tasksGetParamsSchema = z.object({
  // Trimmed, not just non-empty: an id of "   " is never a key the store holds,
  // so it belongs with the invalid params rather than with the 404-alikes.
  id: z.string().refine((id) => id.trim() !== "", {
    message: "params.id must be a non-empty string",
  }),
});

/** `tasks/cancel` names a task the same way `tasks/get` does. */
export const tasksCancelParamsSchema = tasksGetParamsSchema;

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

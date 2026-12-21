import { z } from "zod";
import { MESSAGE_TEXT_LIMIT, nameSchema, uuidSchema } from "./index.js";
import { CONTEXT_READ_MAX_BYTES, sessionListEntrySchema, sessionReadResultSchema } from "./worker-ws.js";

export interface ConsoleAssistantDraft {
  id: string;
  text: string;
}

export const CONSOLE_HEARTBEAT_MS = 15_000;

export const catalogSessionAppendSchema = z.strictObject({
  workerId: nameSchema,
  pluginId: nameSchema,
  workspace: z.string().min(1).max(4096),
  requestId: uuidSchema,
  text: z.string().max(MESSAGE_TEXT_LIMIT).refine(text => Boolean(text.trim())),
});
export type CatalogSessionAppend = z.infer<typeof catalogSessionAppendSchema>;

/** Per-message attachment cap and per-file upload cap. */
export const MESSAGE_ATTACHMENT_LIMIT = 8;
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/**
 * One file the user attached to a console message. It lives in the main
 * agent's workspace (`path` is workspace-relative), so the main agent reads it
 * with its own tools and the web workbench previews it as `sa-file://center/<path>`.
 */
export interface MessageAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  /** Hex sha256 of the bytes; workers verify deliveries against it. */
  sha256: string;
}

export const messageAttachmentSchema = z.object({
  id: uuidSchema, name: z.string(), mime: z.string(), size: z.number().int().nonnegative(), path: z.string(),
  sha256: z.string(),
});

export const consoleMessageSchema = z.strictObject({
  requestId: uuidSchema,
  // Text may be empty only when the message carries attachments.
  text: z.string().max(MESSAGE_TEXT_LIMIT),
  taskId: uuidSchema.optional(),
  questionId: z.string().min(1).max(160).optional(),
  source: z.string().min(1).max(64).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  newTask: z.literal(true).optional(),
  /** Upload ids from POST /console/uploads; the center resolves them. */
  attachments: z.array(uuidSchema).min(1).max(MESSAGE_ATTACHMENT_LIMIT).optional(),
}).refine(value => (!value.questionId || !!value.taskId) && (!value.newTask || !value.taskId),
  "questionId requires taskId; newTask is used alone")
  .refine(value => value.text.trim().length > 0 || !!value.attachments?.length, "message needs text or attachments")
  .refine(value => !value.attachments || new Set(value.attachments).size === value.attachments.length, "duplicate attachment");

const cursor = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.number().int().max(Number.MAX_SAFE_INTEGER));
export const consoleHistoryQuerySchema = z.strictObject({
  before: cursor.optional(),
  after: cursor.optional(),
  limit: cursor.pipe(z.number().int().min(1).max(100)).default(50),
  taskId: uuidSchema.optional(),
}).refine(query => query.before === undefined || query.after === undefined, "choose before or after");

export type ConsoleMessage = z.infer<typeof consoleMessageSchema>;
/** A console message after the center resolved its upload ids. */
export type ResolvedConsoleMessage = Omit<ConsoleMessage, "attachments"> & { attachments?: MessageAttachment[] };
export type ConsoleHistoryQuery = z.infer<typeof consoleHistoryQuerySchema>;

export interface DialogueEntry {
  id: string;
  role: "user" | "assistant";
  kind: "message" | "answer" | "question";
  text: string;
  createdAt: string;
  source?: string;
  requestId?: string;
  questionId?: string;
  bindingId?: string;
  attachments?: MessageAttachment[];
}

export interface ConsoleHistoryMessage extends DialogueEntry {
  sequence: number;
  /** null on the global main-conversation stream; the task id on a task flow. */
  taskId: string | null;
}

const instant = z.iso.datetime();

export const consoleHistoryMessageSchema = z.object({
  id: z.string(), sequence: z.number().int().positive(), taskId: uuidSchema.nullable(),
  role: z.enum(["user", "assistant"]), kind: z.enum(["message", "answer", "question"]),
  text: z.string(), createdAt: instant,
  source: z.string().optional(), requestId: uuidSchema.optional(),
  questionId: z.string().optional(), bindingId: uuidSchema.optional(),
  attachments: z.array(messageAttachmentSchema).optional(),
});

export const consoleHistoryPageSchema = z.object({
  messages: z.array(consoleHistoryMessageSchema), hasMore: z.boolean(), nextBefore: z.number().int().positive().nullable(),
});

export const questionOptionSchema = z.object({
  label: z.string().min(1).max(512),
  description: z.string().min(1).max(1024).optional(),
});
export type QuestionOption = z.infer<typeof questionOptionSchema>;

export const consoleOverviewSchema = z.object({
  agent: z.object({
    ready: z.boolean(), busy: z.boolean().optional(),
    sessionId: z.string().nullable(), unavailableReason: z.string().nullable(),
  }),
  workers: z.array(z.object({
    workerId: z.string(), hostname: z.string(), online: z.boolean(),
    plugins: z.array(z.object({ id: z.string(), capabilities: z.array(z.string()) })),
    protocolVersion: z.number(), registeredAt: instant, lastSeenAt: instant,
    journalEpoch: z.string().nullable().optional(),
  })),
  tasks: z.array(z.object({
    taskId: uuidSchema, text: z.string(), status: z.string(), summary: z.string().nullable(),
    createdAt: instant, updatedAt: instant, pendingQuestionCount: z.number().int().nonnegative(),
    archived: z.boolean(),
    watcher: z.object({
      state: z.enum(["active", "rebuilt", "failed"]),
      busy: z.boolean().optional(),
      lastReport: z.object({ type: z.string(), text: z.string() }).optional(),
    }).optional(),
    sessions: z.array(z.object({
      bindingId: uuidSchema, bindingIds: z.array(uuidSchema).min(1).optional(),
      workerId: z.string(), pluginId: z.string(), hostname: z.string(),
      harnessSessionRef: z.string(), status: z.string(),
    })),
  })),
  counts: z.object({
    onlineWorkers: z.number().int().nonnegative(), runningTasks: z.number().int().nonnegative(),
    pendingQuestions: z.number().int().nonnegative(),
  }),
  questions: z.array(z.object({
    id: z.string(), taskId: uuidSchema, text: z.string(), bindingId: uuidSchema.optional(),
    options: z.array(questionOptionSchema).max(16).optional(),
    multiSelect: z.boolean().optional(),
    replyPending: z.boolean(),
  })),
});

export type ConsoleOverview = z.infer<typeof consoleOverviewSchema>;
export type ConsoleHistoryPage = z.infer<typeof consoleHistoryPageSchema>;

export const supplementSchema = z.strictObject({
  requestId: uuidSchema,
  text: z.string().min(1).max(MESSAGE_TEXT_LIMIT).refine(value => value.trim().length > 0),
});

export const taskListQuerySchema = z.strictObject({
  status: z.string().min(1).max(256).optional(),
  archived: z.enum(["true", "false"]).optional(),
  q: z.string().min(1).max(256).optional(),
});

export const catalogSessionsResponseSchema = z.object({
  workerId: z.string(),
  workspace: z.string(),
  fetchedAt: instant,
  cached: z.boolean(),
  sessions: z.array(sessionListEntrySchema),
});

export const catalogSessionReadResponseSchema = sessionReadResultSchema;

const queryText = z.string().min(1).max(1024);
const workspaceQuery = z.string().min(1).max(4096);
const byteCount = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number);
export const catalogSessionsQuerySchema = z.strictObject({
  workerId: queryText,
  workspace: workspaceQuery,
  refresh: z.enum(["0", "1"]).optional(),
});
export const catalogSessionGoalQuerySchema = z.strictObject({
  workerId: queryText,
  workspace: workspaceQuery,
  pluginId: nameSchema.optional(),
});
export const catalogQuotaQuerySchema = z.strictObject({
  workerId: queryText,
  pluginId: nameSchema,
});
export const catalogSessionReadQuerySchema = catalogSessionGoalQuerySchema.extend({
  offset: byteCount.pipe(z.number().int().min(0).max(512 * 1024 * 1024)).optional(),
  limit: byteCount.pipe(z.number().int().min(1).max(CONTEXT_READ_MAX_BYTES)).optional(),
  tail: z.enum(["0", "1"]).optional(),
});

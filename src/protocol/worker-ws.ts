import { z } from "zod";
import { FS_LIST_MAX_ENTRIES, FS_QUERY_MAX_CHARS } from "../shared/fs-list.js";
import {
  PLUGIN_REGISTRY_CHOICES, dispatchSchema, nameSchema, nativeSessionIdSchema, pluginSourceSchema, receiptSchema, registerSchema, reportSchema, resultSchema, startedSchema, uuidSchema,
} from "./index.js";

export const WORKER_SOCKET_PATH = "/worker/ws";
/** HTTP download of the release a worker_update names (worker token auth, like the socket). */
export const WORKER_RELEASE_PATH = "/worker/release";
/** Dev-build-only npm-compatible registry served by the center (omitted in production builds). */
export const DEV_PLUGIN_REGISTRY_PATH = "/dev/plugins-registry";
export const WORKER_SOCKET_ID_HEADER = "x-superagent-worker-id";
export const WORKER_SOCKET_MAX_PAYLOAD = 1024 * 1024;
export const FILE_TRANSFER_MAX_BYTES = 50 * 1024 * 1024;
export const WS_STREAM_CHUNK_BYTES = 192 * 1024;

const eventId = uuidSchema;

// Request/response context queries. The socket protocol is otherwise
// event-style without correlation, so these two messages carry an explicit
// requestId. The center sends context_query; the Worker answers with exactly
// one context_result echoing that requestId. Responses are capped well below
// WORKER_SOCKET_MAX_PAYLOAD: read_session serves at most 64 KiB of text.
export const CONTEXT_READ_MAX_BYTES = 64 * 1024;

// Same 4096 cap as the registration-side pluginContextSchema workspace path:
// a query for a workspace the catalog can declare must fit the schema.
const workspacePath = z.string().min(1).max(4096);
// Which of the Worker's plugins owns the session. Optional: a Worker routes
// a query without one to whichever of its plugins knows the session.
const pluginIdField = nameSchema.optional();
export const contextQuerySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list_sessions"), workspace: workspacePath, pluginIds: z.array(nameSchema).max(32).optional() }),
  z.strictObject({
    kind: z.literal("search_sessions"), workspace: workspacePath, pluginId: nameSchema,
    keyword: z.string().trim().min(1).max(120),
    candidates: z.array(z.strictObject({
      sessionId: nativeSessionIdSchema, updatedAt: z.string().min(1).max(64), sizeBytes: z.number().int().nonnegative(),
    })).min(1).max(12),
  }),
  z.strictObject({
    kind: z.literal("read_session"),
    workspace: workspacePath,
    sessionId: nativeSessionIdSchema,
    pluginId: pluginIdField,
    offsetBytes: z.number().int().min(0).max(512 * 1024 * 1024).optional(),
    limitBytes: z.number().int().min(1).max(CONTEXT_READ_MAX_BYTES).optional(),
    tail: z.boolean().optional(),
  }),
  // Device index material (INDEX_READ_CAPABILITY workers only): a compact
  // outline of one session, and the project's description files.
  z.strictObject({ kind: z.literal("session_outline"), workspace: workspacePath, sessionId: nativeSessionIdSchema, pluginId: pluginIdField }),
  z.strictObject({ kind: z.literal("project_docs"), workspace: workspacePath }),
  // Live usage limits for a plugin that declares QUOTA_CAPABILITY.
  z.strictObject({ kind: z.literal("read_quota"), pluginId: nameSchema }),
]);

/**
 * A plugin declares this when its sessions answer `session_outline` and
 * `project_docs`; the center sends those queries only to such plugins.
 */
export const INDEX_READ_CAPABILITY = "index_read";
export const SESSION_SEARCH_CAPABILITY = "session_search";
/** A plugin declares this when it can resume a session to append a user message. */
export const SESSION_APPEND_CAPABILITY = "session_append";
/** A plugin declares this when its outlines include a native session goal. */
export const SESSION_GOAL_CAPABILITY = "session_goal";
/** A plugin declares this when it answers `read_quota`. */
export const QUOTA_CAPABILITY = "quota";
export const RUN_ACTIVITY_CAPABILITY = "run_activity";
export const LEASE_SUPERVISION_CAPABILITY = "lease_supervision";
// Three watcher checks (5, 10, 15 min) fit inside one lease, with two minutes
// for the center's start receipt and the watcher's own turn latency.
export const DEFAULT_LEASE_MS = 17 * 60 * 1000;
export const DEFAULT_WATCHER_CHECK_MS = 5 * 60 * 1000;

// The heartbeat is a snapshot of open invocations, never a result receipt.
// Only classifications, tool names, and counters cross the wire, no raw logs.
const runActivitySchema = z.strictObject({
  dispatchId: uuidSchema,
  lastEvent: z.enum(["starting", "started", "tool", "message", "event", "result"]),
  lastEventAt: z.iso.datetime(),
  eventCount: z.number().int().nonnegative(),
  activeTool: z.string().min(1).max(128).optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
  leaseRemainingMs: z.number().int().nonnegative().optional(),
});
export type RunActivity = z.infer<typeof runActivitySchema>;

export const runProgressEntrySchema = z.strictObject({
  kind: z.enum(["commentary", "tools", "status"]),
  text: z.string().min(1).max(2048),
  count: z.number().int().positive().optional(),
  at: z.iso.datetime(),
});
export type RunProgressEntry = z.infer<typeof runProgressEntrySchema>;

export const runProgressBodySchema = z.strictObject({
  dispatchId: uuidSchema,
  // One epoch per execution attempt: seq restarts at 0 when the Worker
  // re-attaches after a restart, so the center orders batches per epoch.
  epoch: uuidSchema,
  seq: z.number().int().nonnegative(),
  entries: z.array(runProgressEntrySchema).min(1).max(20),
  activeTool: z.string().min(1).max(128).optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
  leaseRemainingMs: z.number().int().nonnegative().optional(),
});
export type RunProgressBody = z.infer<typeof runProgressBodySchema>;

// A question the native agent asks mid-turn. The Worker re-sends it after a
// reconnect until answered; questionId makes that idempotent.
export const runQuestionBodySchema = z.strictObject({
  dispatchId: uuidSchema,
  questionId: uuidSchema,
  kind: z.enum(["question", "plan_approval"]),
  text: z.string().min(1).max(32_768),
  options: z.array(z.string().min(1).max(512)).max(16).optional(),
});
export type RunQuestionBody = z.infer<typeof runQuestionBodySchema>;

export const sessionListEntrySchema = z.strictObject({
  sessionId: nativeSessionIdSchema,
  updatedAt: z.string().min(1).max(64),
  sizeBytes: z.number().int().min(0),
  title: z.string().max(256).nullable(),
  resumable: z.boolean(),
  /** The plugin whose harness holds the session. */
  pluginId: nameSchema,
});

export const sessionListResultSchema = z.strictObject({
  sessions: z.array(sessionListEntrySchema).max(1024),
});

/**
 * Known built-in source formats retained for compatibility. `sourceFormat`
 * accepts any valid plugin-declared name; `offsetUnit` explicitly reports
 * whether `offsetBytes`, `totalBytes` and `nextOffsetBytes` count bytes or items.
 */
export const SESSION_SOURCE_FORMATS = ["claude-code-jsonl", "codex-thread-items"] as const;
export const sessionReadResultSchema = z.strictObject({
  sessionId: nativeSessionIdSchema,
  workspace: workspacePath,
  excerpt: z.string().max(CONTEXT_READ_MAX_BYTES + 1024),
  truncated: z.boolean(),
  totalBytes: z.number().int().min(0),
  servedBytes: z.number().int().min(0),
  offsetBytes: z.number().int().min(0),
  nextOffsetBytes: z.number().int().min(0),
  sourceFormat: nameSchema,
  offsetUnit: z.enum(["bytes", "items"]).optional(),
  fetchedAt: z.string().min(1).max(64),
});

export const pluginQuotaWindowSchema = z.strictObject({
  usedPercent: z.number().min(0).max(100),
  remainingPercent: z.number().min(0).max(100).optional(),
  windowMinutes: z.number().int().positive().nullable(),
  resetsAt: z.string().min(1).max(64).nullable(),
});
export type PluginQuotaWindow = z.infer<typeof pluginQuotaWindowSchema>;

export const pluginQuotaEntrySchema = z.strictObject({
  limitId: z.string().max(128).nullable(),
  label: z.string().max(128).nullable().optional(),
  accountId: z.string().max(128).nullable().optional(),
  planType: z.string().max(128).nullable().optional(),
  primary: pluginQuotaWindowSchema.nullable(),
  secondary: pluginQuotaWindowSchema.nullable(),
  usageAllowed: z.boolean().nullable().optional(),
  limitReached: z.string().max(128).nullable().optional(),
  fetchedAt: z.string().min(1).max(64),
});
export type PluginQuotaEntry = z.infer<typeof pluginQuotaEntrySchema>;

export const pluginQuotaResultSchema = z.strictObject({
  quotas: z.array(pluginQuotaEntrySchema).max(32),
});
export type PluginQuotaResult = z.infer<typeof pluginQuotaResultSchema>;

// Periodic session sync: the worker re-discovers its projects and reports one
// digest per workspace (default every 15 minutes and right after registering).
// The list of workspaces is the worker's current declaration: new projects
// appear here first. The center fetches the full session list only for
// workspaces whose digest changed. A center `sync_sessions` asks for one
// digest right away; the answer echoes its requestId.
//
// The center sends `session_sync_config` after registering (and when the user
// flips the device's auto-sync switch); the worker reports periodically only
// while it is enabled.
export const SESSION_DIGEST_MAX_WORKSPACES = 64;
export const sessionDigestSchema = z.strictObject({
  requestId: uuidSchema.optional(),
  workspaces: z.array(z.strictObject({
    workspace: workspacePath,
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    count: z.number().int().min(0).max(1024),
  })).max(SESSION_DIGEST_MAX_WORKSPACES),
  /** Each plugin's current project list. */
  plugins: z.array(z.strictObject({
    id: nameSchema,
    workspaces: z.array(workspacePath).max(SESSION_DIGEST_MAX_WORKSPACES),
  })).max(32),
});
export type SessionDigest = z.infer<typeof sessionDigestSchema>;

export const sessionOutlineSchema = z.strictObject({
  sessionId: nativeSessionIdSchema,
  updatedAt: z.string().min(1).max(64),
  sizeBytes: z.number().int().min(0),
  aiTitle: z.string().max(256).nullable(),
  firstPrompt: z.string().max(1200).nullable(),
  recentPrompts: z.array(z.string().max(1200)).max(10),
  compactSummary: z.string().max(12_000).nullable(),
  userTurns: z.number().int().min(0),
  fromCenter: z.boolean(),
  // Harness-specific facts, passed through for the index AI. Optional so
  // harnesses without them need not send anything. Strict on purpose: the
  // payload stays bounded, at the cost of a protocol change per new fact.
  /** The harness's own goal for the session (Codex `/goal`). */
  goal: z.strictObject({ objective: z.string().max(1200), status: z.string().max(64) }).nullable().optional(),
  /** The session this one was forked from; read it for the earlier history. */
  forkedFromId: nativeSessionIdSchema.nullable().optional(),
});
export const PROJECT_DOCS_MAX_TEXT = 64 * 1024;
export const projectDocsSchema = z.strictObject({
  workspace: workspacePath,
  files: z.array(z.strictObject({
    path: z.string().min(1).max(1024),
    bytes: z.number().int().min(0),
    truncated: z.boolean(),
    text: z.string().max(PROJECT_DOCS_MAX_TEXT),
  })).max(64),
  subdirs: z.array(z.string().max(255)).max(64),
});

export const contextResultBodySchema = z.union([
  sessionListResultSchema,
  z.strictObject({
    matches: z.array(z.strictObject({ sessionId: nativeSessionIdSchema, field: z.enum(["goal", "prompt", "summary", "transcript"]) })).max(12),
    incomplete: z.array(nativeSessionIdSchema).max(12),
  }),
  sessionReadResultSchema,
  z.strictObject({ outline: sessionOutlineSchema }),
  z.strictObject({ docs: projectDocsSchema }),
  pluginQuotaResultSchema,
  z.strictObject({ error: z.string().max(2048) }),
]);

const headerPair = z.tuple([z.string().max(512), z.string().max(16_384)]);
const base64Chunk = z.string().max(350_000);

const fsListingSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  entries: z.array(z.strictObject({
    name: z.string().min(1).max(1024),
    path: z.string().min(1).max(4096),
    kind: z.enum(["dir", "file"]),
    size: z.number().int().min(0).optional(),
    mtimeMs: z.number().int().optional(),
  })).max(FS_LIST_MAX_ENTRIES),
  truncated: z.boolean(),
});

// Plugin management (center -> worker, one plugin_result each). The Worker
// downloads from npm itself and re-checks everything: the center only relays
// what the user asked for in the console.
const npmPackageName = z.string().min(1).max(214);
const exactVersion = z.string().min(1).max(64);
export const pluginHeldBackSchema = z.strictObject({
  latestVersion: exactVersion,
  minWorkerVersion: exactVersion.optional(),
  apiVersion: z.number().int().min(1).max(1000).optional(),
});
export type PluginHeldBack = z.infer<typeof pluginHeldBackSchema>;
export const pluginResultBodySchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    pluginId: nameSchema.optional(),
    source: pluginSourceSchema.optional(),
    unchanged: z.boolean().optional(),
    heldBack: pluginHeldBackSchema.optional(),
    registry: z.enum(PLUGIN_REGISTRY_CHOICES).optional(),
  }),
  z.strictObject({ ok: z.literal(false), error: z.string().max(2048) }),
]);
export type PluginResultBody = z.infer<typeof pluginResultBodySchema>;
// Worker self-update (center -> worker, one worker_update_result). The Worker
// downloads the center's release over HTTP with its own token, checks the size
// and SHA-256 named here, replaces its program file and restarts.
export const workerReleaseSchema = z.strictObject({
  version: z.string().min(1).max(64),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(1).max(64 * 1024 * 1024),
});
export type WorkerRelease = z.infer<typeof workerReleaseSchema>;
export const workerUpdateResultBodySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), error: z.string().max(2048) }),
]);
export type WorkerUpdateResultBody = z.infer<typeof workerUpdateResultBodySchema>;

export type PluginCommand =
  | { action: "provider_set"; providerId: string; agentId?: string; enabled: boolean }
  | { action: "install"; package: string; version?: string }
  | { action: "uninstall"; pluginId: string }
  | { action: "set_registry"; source: (typeof PLUGIN_REGISTRY_CHOICES)[number] };

export const workerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("register"), body: registerSchema }),
  z.strictObject({ type: z.literal("heartbeat"), runs: z.array(runActivitySchema).max(1024).optional() }),
  z.strictObject({ type: z.literal("run_progress"), body: runProgressBodySchema }),
  z.strictObject({ type: z.literal("run_question"), body: runQuestionBodySchema }),
  z.strictObject({ type: z.literal("plugin_result"), requestId: uuidSchema, body: pluginResultBodySchema }),
  z.strictObject({ type: z.literal("worker_update_result"), requestId: uuidSchema, body: workerUpdateResultBodySchema }),
  z.strictObject({ type: z.literal("ack"), body: z.strictObject({ dispatchId: uuidSchema }) }),
  z.strictObject({ type: z.literal("started"), body: startedSchema }),
  z.strictObject({ type: z.literal("result"), body: resultSchema }),
  z.strictObject({ type: z.literal("uncertain"), body: z.strictObject({ dispatchId: uuidSchema }) }),
  z.strictObject({ type: z.literal("report"), eventId, body: reportSchema }),
  z.strictObject({ type: z.literal("context_result"), requestId: uuidSchema, body: contextResultBodySchema }),
  z.strictObject({ type: z.literal("session_digest"), body: sessionDigestSchema }),
  z.strictObject({
    type: z.literal("file_head"), requestId: uuidSchema,
    size: z.number().int().min(0), name: z.string().min(1).max(512), mime: z.string().min(1).max(128),
  }),
  z.strictObject({ type: z.literal("file_chunk"), requestId: uuidSchema, seq: z.number().int().min(0), data: base64Chunk }),
  z.strictObject({ type: z.literal("file_end"), requestId: uuidSchema }),
  z.strictObject({
    type: z.literal("file_error"), requestId: uuidSchema,
    status: z.number().int().min(400).max(599), message: z.string().max(2048),
  }),
  // Pull one attachment of a dispatch this worker owns (center -> worker file delivery).
  z.strictObject({ type: z.literal("attachment_read"), requestId: uuidSchema, dispatchId: uuidSchema, attachmentId: uuidSchema }),
  z.strictObject({ type: z.literal("attachment_abort"), requestId: uuidSchema }),
  z.strictObject({ type: z.literal("fs_result"), requestId: uuidSchema, listing: fsListingSchema }),
  z.strictObject({
    type: z.literal("fs_error"), requestId: uuidSchema,
    status: z.number().int().min(400).max(599), message: z.string().max(2048),
  }),
  z.strictObject({
    type: z.literal("proxy_res_head"), requestId: uuidSchema,
    status: z.number().int().min(100).max(599), headers: z.array(headerPair).max(128),
  }),
  z.strictObject({ type: z.literal("proxy_res_chunk"), requestId: uuidSchema, seq: z.number().int().min(0), data: base64Chunk }),
  z.strictObject({ type: z.literal("proxy_res_end"), requestId: uuidSchema }),
  z.strictObject({
    type: z.literal("proxy_res_error"), requestId: uuidSchema,
    status: z.number().int().min(400).max(599), message: z.string().max(2048),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_opened"), requestId: uuidSchema,
    protocol: z.string().max(128).optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_msg"), requestId: uuidSchema,
    binary: z.boolean(), data: base64Chunk, fin: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_close"), requestId: uuidSchema,
    code: z.number().int().min(1000).max(4999).optional(), reason: z.string().max(123).refine(s => Buffer.byteLength(s, "utf8") <= 123).optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_error"), requestId: uuidSchema,
    status: z.number().int().min(400).max(599), message: z.string().max(2048),
  }),
]);

export const centerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("registered"),
    runActivity: z.literal(true).optional(),
    leaseSupervision: z.literal(true).optional(),
  }),
  // Replay-only deliveries require an existing record in the Worker journal.
  z.strictObject({ type: z.literal("dispatch"), body: dispatchSchema, replay: z.boolean() }),
  z.strictObject({ type: z.literal("settled"), dispatchId: uuidSchema }),
  z.strictObject({ type: z.literal("report_receipt"), eventId, body: receiptSchema }),
  z.strictObject({ type: z.literal("error"), message: z.string().max(1024), eventId: eventId.optional() }),
  z.strictObject({ type: z.literal("context_query"), requestId: uuidSchema, query: contextQuerySchema }),
  z.strictObject({ type: z.literal("sync_sessions"), requestId: uuidSchema }),
  z.strictObject({ type: z.literal("session_sync_config"), enabled: z.boolean() }),
  z.strictObject({
    type: z.literal("plugin_install"), requestId: uuidSchema,
    package: npmPackageName, version: exactVersion.optional(),
  }),
  z.strictObject({ type: z.literal("provider_set"), requestId: uuidSchema, providerId: nameSchema, agentId: nameSchema.optional(), enabled: z.boolean() }),
  z.strictObject({ type: z.literal("plugin_uninstall"), requestId: uuidSchema, pluginId: nameSchema }),
  z.strictObject({ type: z.literal("plugin_registry_set"), requestId: uuidSchema, source: z.enum(PLUGIN_REGISTRY_CHOICES) }),
  z.strictObject({ type: z.literal("worker_update"), requestId: uuidSchema, release: workerReleaseSchema }),
  // Best-effort cancellation. The worker answers through the ordinary
  // result/uncertain channels: a stopped execution lands as a failed result
  // whose summary is the shared cancellation marker.
  z.strictObject({ type: z.literal("cancel"), dispatchId: uuidSchema }),
  z.strictObject({
    type: z.literal("lease_renew"),
    dispatchId: uuidSchema,
    // Absent: the Worker renews for its own configured lease.
    leaseMs: z.number().int().min(1000).max(24 * 60 * 60 * 1000).optional(),
  }),
  z.strictObject({
    type: z.literal("question_answer"),
    dispatchId: uuidSchema,
    questionId: uuidSchema,
    text: z.string().max(32_768),
    approved: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("steer"),
    dispatchId: uuidSchema,
    steerId: uuidSchema,
    message: z.string().min(1).max(16_384),
    leaseMs: z.number().int().min(1000).max(24 * 60 * 60 * 1000).optional(),
  }),
  // maxBytes bounds the returned prefix. file_head.size is the original file size.
  z.strictObject({
    type: z.literal("file_read"), requestId: uuidSchema,
    path: z.string().min(1).max(4096), maxBytes: z.number().int().min(1).max(FILE_TRANSFER_MAX_BYTES).optional(),
  }),
  z.strictObject({ type: z.literal("file_abort"), requestId: uuidSchema }),
  z.strictObject({ type: z.literal("attachment_head"), requestId: uuidSchema, size: z.number().int().min(0) }),
  z.strictObject({ type: z.literal("attachment_chunk"), requestId: uuidSchema, seq: z.number().int().min(0), data: base64Chunk }),
  z.strictObject({ type: z.literal("attachment_end"), requestId: uuidSchema }),
  z.strictObject({
    type: z.literal("attachment_error"), requestId: uuidSchema,
    status: z.number().int().min(400).max(599), message: z.string().max(2048),
  }),
  // Directory listing for the preview pane's file tree; with `query`, a
  // bounded search below `path`. Same policy as file_read.
  z.strictObject({
    type: z.literal("fs_list"), requestId: uuidSchema,
    path: z.string().min(1).max(4096), query: z.string().max(FS_QUERY_MAX_CHARS).optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_req"), requestId: uuidSchema,
    port: z.number().int().min(1).max(65535), method: z.string().min(1).max(16),
    path: z.string().min(1).max(8192), headers: z.array(headerPair).max(128), hasBody: z.boolean(),
  }),
  z.strictObject({ type: z.literal("proxy_req_chunk"), requestId: uuidSchema, seq: z.number().int().min(0), data: base64Chunk }),
  z.strictObject({ type: z.literal("proxy_req_end"), requestId: uuidSchema }),
  z.strictObject({ type: z.literal("proxy_abort"), requestId: uuidSchema }),
  z.strictObject({
    type: z.literal("proxy_ws_open"), requestId: uuidSchema,
    port: z.number().int().min(1).max(65535), path: z.string().min(1).max(8192),
    headers: z.array(headerPair).max(128), protocols: z.array(z.string().max(128)).max(16).optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_msg"), requestId: uuidSchema,
    binary: z.boolean(), data: base64Chunk, fin: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("proxy_ws_close"), requestId: uuidSchema,
    code: z.number().int().min(1000).max(4999).optional(), reason: z.string().max(123).refine(s => Buffer.byteLength(s, "utf8") <= 123).optional(),
  }),
]);

export type WorkerMessage = z.infer<typeof workerMessageSchema>;
export type CenterMessage = z.infer<typeof centerMessageSchema>;
export type ContextQuery = z.infer<typeof contextQuerySchema>;
export type ContextResultBody = z.infer<typeof contextResultBodySchema>;
export type SessionListResult = z.infer<typeof sessionListResultSchema>;
export type SessionOutline = z.infer<typeof sessionOutlineSchema>;
export type ProjectDocs = z.infer<typeof projectDocsSchema>;

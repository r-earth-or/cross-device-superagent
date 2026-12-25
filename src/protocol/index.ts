import { z } from "zod";

export const uuidSchema = z.uuid();
// External agent identifiers are opaque path segments, unlike internal task/binding UUIDs.
export const nativeSessionIdSchema = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$/);
export const nameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const MESSAGE_TEXT_LIMIT = 32_768;
export const WORK_BRIEF_TEXT_LIMIT = 4096;
export const WORK_OPERATIONS = ["execute", "review", "test", "reply"] as const;
const nonBlankText = (limit: number) => z.string().refine(
  value => value.trim().length > 0 && (value.length <= limit || [...value].length <= limit),
  `Expected non-blank text of at most ${limit} characters`,
);
const text = z.string().min(1).max(MESSAGE_TEXT_LIMIT).refine(value => value.trim().length > 0);
const pluginId = nameSchema;

// Harness identity and workspace context declarations. Optional, so a
// registration with only plugin IDs and capabilities still validates.
export const harnessInfoSchema = z.strictObject({
  name: nameSchema,
  label: z.string().min(1).max(64).optional(),
  version: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
});

export const pluginContextSchema = z.strictObject({
  kind: z.literal("workspace"),
  path: z.string().min(1).max(4096),
  readable: z.boolean(),
  resumable: z.boolean(),
  // Whether dispatches may modify the workspace; the catalog shows it in the
  // capability matrix.
  writable: z.boolean(),
});

/**
 * How the console tells harnesses apart: an accent color and a small icon.
 * The icon is an image data URI (SVG or PNG); the console renders it through
 * <img>, where SVG scripts never run.
 */
export const PLUGIN_ICON_MAX_CHARS = 8192;
export const pluginAppearanceSchema = z.strictObject({
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  icon: z.string().max(PLUGIN_ICON_MAX_CHARS)
    .regex(/^data:image\/(?:svg\+xml|png|webp);base64,[A-Za-z0-9+/]+=*$/).optional(),
});
export type PluginAppearance = z.infer<typeof pluginAppearanceSchema>;

/**
 * Where a Worker got a plugin's code, so the console can tell the user what
 * runs on the device. `official`: a whitelisted package whose npm provenance
 * names the expected GitHub repository. `third-party`: any other npm package
 * the user installed from the console; `repository` is set only when the
 * package carries npm provenance. `local`: a development checkout loaded
 * through SUPERAGENT_PLUGIN_PATHS.
 */
export const PLUGIN_SOURCE_KINDS = ["official", "third-party", "local", "dev"] as const;
export const pluginSourceSchema = z.strictObject({
  kind: z.enum(PLUGIN_SOURCE_KINDS),
  package: z.string().min(1).max(214).optional(),
  version: z.string().min(1).max(64).optional(),
  repository: z.string().min(1).max(256).optional(),
});
export type PluginSource = z.infer<typeof pluginSourceSchema>;

export const PLUGIN_REGISTRY_SOURCES = ["center", "npm", "npmmirror", "custom"] as const;
export type PluginRegistrySource = (typeof PLUGIN_REGISTRY_SOURCES)[number];
export const PLUGIN_REGISTRY_CHOICES = ["center", "npm", "npmmirror"] as const;
export type PluginRegistryChoice = (typeof PLUGIN_REGISTRY_CHOICES)[number];

/**
 * The Worker program itself. A bundled Worker (the single file the center
 * serves) reports the SHA-256 of that file as `build`; the center compares it
 * with its own release to offer an update. A Worker run from a source
 * checkout has no build and cannot update itself.
 */
export const workerRuntimeSchema = z.strictObject({
  version: z.string().min(1).max(64),
  build: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  node: z.string().min(1).max(32),
  platform: z.string().min(1).max(32),
  arch: z.string().min(1).max(32),
  updatable: z.boolean(),
  /** Why `updatable` is false. */
  reason: z.string().max(256).optional(),
  /** True only in dev-built Workers (allows switching to the center dev plugin registry). */
  devBuild: z.boolean().optional(),
  /** Active plugin distribution source on this Worker. */
  pluginRegistry: z.enum(PLUGIN_REGISTRY_SOURCES).optional(),
  providers: z.array(z.strictObject({
    id: nameSchema, source: pluginSourceSchema, disabled: z.boolean().optional(), appearance: pluginAppearanceSchema.optional(),
    agents: z.array(z.strictObject({
      id: nameSchema, label: z.string().min(1).max(64), enabled: z.boolean(),
      dedicated: z.boolean(), appearance: pluginAppearanceSchema.optional(), error: z.string().max(512).optional(),
    })).max(128),
  })).max(32).optional(),
});
export type WorkerRuntime = z.infer<typeof workerRuntimeSchema>;

export const registerSchema = z.strictObject({
  protocolVersion: z.literal(1),
  workerId: nameSchema,
  instanceId: uuidSchema.optional(),
  journalEpoch: uuidSchema.optional(),
  hostname: z.string().min(1).max(255),
  runtime: workerRuntimeSchema,
  /** Worker-level transport/runtime capabilities (decoupled from per-plugin business capabilities). */
  workerCapabilities: z.array(nameSchema).max(32).optional(),
  // A Worker may register with no plugin: the user then installs one from the console.
  plugins: z.array(z.strictObject({
    id: pluginId,
    providerId: nameSchema.optional(),
    capabilities: z.array(nameSchema).max(48),
    harness: harnessInfoSchema.optional(),
    contexts: z.array(pluginContextSchema).max(64).optional(),
    appearance: pluginAppearanceSchema.optional(),
    source: pluginSourceSchema,
  })).max(32).refine(plugins => new Set(plugins.map(plugin => plugin.id)).size === plugins.length, "duplicate plugin id"),
});

export const submitSchema = z.strictObject({ text });
export const taskReplySchema = z.strictObject({
  requestId: uuidSchema, questionId: z.string().min(1).max(160).optional(), text,
});

export const workBriefSchema = z.strictObject({
  operation: z.enum(WORK_OPERATIONS),
  scope: nonBlankText(WORK_BRIEF_TEXT_LIMIT),
  completion: nonBlankText(WORK_BRIEF_TEXT_LIMIT),
  evidence: nonBlankText(WORK_BRIEF_TEXT_LIMIT),
  workspace: z.string().min(1).max(4096).optional(),
  /** Plan first, then execute only after the center approves the plan (plugins declaring "plan_first"). */
  planFirst: z.literal(true).optional(),
});

/**
 * A user attachment the watcher delivers with one dispatch. The worker pulls
 * the bytes over its socket (attachment_read) before running the harness and
 * verifies them against size and sha256.
 */
export const DISPATCH_ATTACHMENT_LIMIT = 8;
export const dispatchAttachmentSchema = z.strictObject({
  id: uuidSchema,
  name: z.string().min(1).max(180).regex(/^[^/\\\x00-\x1f\x7f]+$/).refine(name => name !== "." && name !== "..", "dot path segments are not allowed"),
  mime: z.string().min(1).max(128),
  size: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const dispatchSchema = z.strictObject({
  dispatchId: uuidSchema,
  taskId: uuidSchema,
  pluginId,
  goal: nonBlankText(MESSAGE_TEXT_LIMIT),
  brief: workBriefSchema.optional(),
  resumeBindingId: uuidSchema.optional(),
  nativeSessionId: nativeSessionIdSchema.optional(),
  // Absent unless the step delivers files.
  attachments: z.array(dispatchAttachmentSchema).min(1).max(DISPATCH_ATTACHMENT_LIMIT).optional(),
}).refine(dispatch => !dispatch.nativeSessionId || !dispatch.resumeBindingId,
  "an existing native session cannot be combined with resumeBindingId");

export const startedSchema = z.strictObject({
  dispatchId: uuidSchema,
  bindingId: uuidSchema,
  harnessSessionRef: nativeSessionIdSchema,
});

export const resultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    dispatchId: uuidSchema,
    status: z.enum(["completed", "failed", "cancelled"]),
    summary: text,
  }),
  z.strictObject({
    dispatchId: uuidSchema,
    status: z.literal("waiting"),
    summary: text,
    reportId: uuidSchema,
  }),
]);

// session_brief: the user kept talking to a task-bound native session
// directly; the harness sends a short summary so the task's watcher stays in
// sync. Like progress it never wakes the watcher on its own.
export const reportKindSchema = z.enum(["user_change", "question", "blocked", "result", "progress", "session_brief"]);

/** Report kinds recorded as context for the watcher's next turn instead of waking it. */
export const QUIET_REPORT_KINDS: readonly string[] = ["progress", "session_brief"];

export const reportBodySchema = z.strictObject({
  text,
  workDone: text.optional(),
  refs: z.array(z.string().min(1).max(1024)).max(32).optional(),
}).refine(body => Buffer.byteLength(JSON.stringify(body)) <= 32_768, "Report body exceeds 32 KiB");

export const reportSchema = z.strictObject({
  bindingId: uuidSchema,
  harnessSessionRef: nativeSessionIdSchema,
  reportId: uuidSchema,
  kind: reportKindSchema,
  body: reportBodySchema,
});

export const receiptSchema = z.strictObject({
  status: z.literal("saved"),
  reportId: uuidSchema,
  receivedAt: z.iso.datetime(),
  duplicate: z.boolean(),
});

export type Register = z.infer<typeof registerSchema>;
export type Submit = z.infer<typeof submitSchema>;
export type WorkBrief = z.infer<typeof workBriefSchema>;
export type Dispatch = z.infer<typeof dispatchSchema>;
export type DispatchAttachment = z.infer<typeof dispatchAttachmentSchema>;
export type Started = z.infer<typeof startedSchema>;
export type Result = z.infer<typeof resultSchema>;
export type Report = z.infer<typeof reportSchema>;
export type Receipt = z.infer<typeof receiptSchema>;

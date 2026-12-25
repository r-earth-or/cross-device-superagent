/* API payload types for the browser workbench. These mirror the zod schemas
   in src/protocol/console.ts and the JSON shapes emitted by src/center/index.ts
   (they are hand-written because the browser bundle cannot share runtime code
   with the Node center). Keep them in sync with the server when routes change. */

export type Role = "user" | "assistant";
export type MessageKind = "message" | "answer" | "question";

/** One entry of a console history stream. taskId is null on the global main
    conversation; a task flow carries the task id. */
export interface ConsoleAssistantDraft {
  id: string;
  text: string;
}

export interface HistoryMessage {
  id: string;
  sequence: number;
  taskId: string | null;
  role: Role;
  kind: MessageKind;
  text: string;
  createdAt: string;
  source?: string;
  requestId?: string;
  questionId?: string;
  bindingId?: string;
  attachments?: MessageAttachment[];
}

/** A file the user attached to a message; `path` is relative to the center workspace. */
export interface MessageAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
}

export interface HistoryPage {
  messages: HistoryMessage[];
  hasMore: boolean;
  nextBefore: number | null;
}

/** Watcher state as exposed on overview tasks and the task detail. */
export interface WatcherInfo {
  state: "active" | "rebuilt" | "failed";
  busy?: boolean;
  lastReport?: { type: string; text: string };
}

/** One running harness session bound to a root task (device → harness → session tree leaf). */
export interface OverviewSession {
  bindingId: string;
  bindingIds?: string[];
  workerId: string;
  pluginId: string;
  hostname: string;
  harnessSessionRef: string;
  status: string;
}

export interface OverviewTask {
  taskId: string;
  text: string;
  status: string;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  pendingQuestionCount: number;
  archived: boolean;
  watcher?: WatcherInfo;
  sessions: OverviewSession[];
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  id: string;
  taskId: string;
  text: string;
  bindingId?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
  replyPending: boolean;
}

export interface OverviewWorker {
  workerId: string;
  hostname: string;
  displayName?: string;
  online: boolean;
  plugins: { id: string; capabilities: string[] }[];
  protocolVersion: number;
  registeredAt: string;
  lastSeenAt: string;
  journalEpoch?: string | null;
}

export interface Overview {
  agent: { ready: boolean; busy?: boolean; sessionId: string | null; unavailableReason: string | null };
  workers: OverviewWorker[];
  tasks: OverviewTask[];
  counts: { onlineWorkers: number; runningTasks: number; pendingQuestions: number };
  questions: Question[];
}

export interface TaskListEntry {
  taskId: string;
  text: string;
  status: string;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

export interface TaskListResponse {
  tasks: TaskListEntry[];
}

/** POST /console/messages body. taskId is only a target hint for the router;
    with questionId it is a structured answer straight to the task's watcher. */
export interface MessageBody {
  requestId: string;
  text: string;
  source: string;
  taskId?: string;
  questionId?: string;
  newTask?: true;
  /** Upload ids from POST /console/uploads. */
  attachments?: string[];
}

/** 202 receipt for POST /console/messages. taskId echoes the task hint, if
    any; routing is always decided by the main router. */
export interface MessageReceipt {
  taskId?: string;
  requestId: string;
  duplicate: boolean;
}

/* ---------- task detail (GET /console/tasks/:id) ---------- */

export interface DispatchProgressEntry {
  kind: "commentary" | "tools" | "status";
  text: string;
  count?: number;
  at: string;
  seq: number;
  receivedAt: string;
}

export interface DispatchRow {
  dispatchId: string;
  taskId: string;
  workerId: string | null;
  claimedBy: string | null;
  pluginId: string;
  status: string;
  createdAt: string;
  claimedAt: string | null;
  acknowledgedAt: string | null;
  workerOnline?: boolean;
  activity?: {
    lastEvent: "starting" | "started" | "tool" | "message" | "event" | "result";
    eventCount: number;
    lastEventAt: string;
    observedAt: string;
    activeTool?: string;
    elapsedMs?: number;
    leaseRemainingMs?: number;
  };
  progress?: DispatchProgressEntry[];
  startedAt: string | null;
  finishedAt: string | null;
  resultStatus: string | null;
  resultSummary: string | null;
  waitingReportId: string | null;
  uncertaintyConfirmedAt: string | null;
}

export interface BindingRow {
  taskId: string;
  bindingId: string;
  dispatchId: string;
  workerId?: string;
  pluginId?: string;
  harnessSessionRef: string;
  createdAt: string;
}

export interface ReportRow {
  taskId: string;
  dispatchId: string | null;
  reportId: string;
  bindingId: string | null;
  harnessSessionRef: string;
  kind: string;
  body: unknown;
  receivedAt: string;
  deliveryState: string | null;
  deliveredAt: string | null;
  processedAt: string | null;
  deliveryError: string | null;
}

export interface TaskDetail {
  taskId: string;
  text: string;
  status: string;
  summary: string | null;
  result: string | null;
  createdAt: string;
  updatedAt: string;
  dispatches: DispatchRow[];
  bindings: BindingRow[];
  reports: ReportRow[];
  coordination: unknown;
  conversation: HistoryMessage[];
  questions: Omit<Question, "taskId">[];
  watcher: WatcherInfo | null;
}

/* ---------- catalog (GET /console/catalog, session browsing) ---------- */

export interface PluginContext {
  kind: "workspace";
  path: string;
  displayName?: string;
  readable: boolean;
  resumable: boolean;
  writable: boolean;
  /** This project's routing summary. */
  summary?: ProjectSummary;
  /** When the latest synced session of this project was updated. */
  lastSessionAt?: string;
  /** Provider workspaces may be available for dispatch without any sessions. */
  hasSessions?: boolean;
}

/** Accent color and icon (an image data URI) the worker declares for a harness. */
export interface PluginAppearance {
  color?: string;
  icon?: string;
}

export interface CatalogPlugin {
  providerId?: string;
  id: string;
  capabilities: string[];
  harness?: { name: string; label?: string; version?: string; model?: string };
  contexts?: PluginContext[];
  appearance?: PluginAppearance;
  disabled: boolean;
  statusNote?: string;
  /** Where the device got the plugin's code (Workers with plugin management only). */
  source: PluginSource;
}

export interface PluginSource {
  kind: "official" | "third-party" | "local" | "dev";
  package?: string;
  version?: string;
  /** GitHub repository named by the package's npm provenance. */
  repository?: string;
}

export type PluginRegistrySource = "center" | "npm" | "npmmirror" | "custom";
export type PluginRegistryChoice = "center" | "npm" | "npmmirror";

export interface DeviceOptions {
  autoPlugins: boolean;
  allowProfile: boolean;
  allowBrief: boolean;
}

export interface ProjectSummary {
  state: "pending" | "ready" | "failed";
  text?: string;
  /** Why the latest build failed. */
  error?: string;
  updatedAt: string;
}

export interface CatalogDevice {
  workerId: string;
  hostname: string;
  displayName?: string;
  online: boolean;
  lastSeenAt: string;
  registeredAt: string;
  plugins: CatalogPlugin[];
  options?: DeviceOptions;
  sessionSync?: DeviceSessionSync;
  update?: DeviceWorkerUpdate;
  /** User-written note; the assistant reads it when routing. */
  note?: string;
  /** False for workers configured statically via center env vars. */
  removable?: boolean;
}

export interface EnrollResponse {
  workerId: string;
  deviceName: string;
  options: DeviceOptions;
  expiresAt: string;
  command: string;
  windowsCommand?: string;
  /** Same install, phrased as a request to hand to a coding agent. */
  agentPrompt: string;
  /** The Worker the install downloads; null when the center has no release built. */
  release: { version: string } | null;
}

export interface Catalog {
  generatedAt: string;
  devices: CatalogDevice[];
}

export interface SessionEntry {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  title: string | null;
  resumable: boolean;
  /** The harness the session belongs to. */
  pluginId: string;
}

/** The device's Worker build compared with the release the center ships. */
export interface DeviceWorkerUpdate {
  autoCheck: boolean;
  current: {
    version: string; build: string | null; node: string; platform: string; arch: string;
    updatable: boolean; reason?: string;
    devBuild?: boolean; pluginRegistry?: PluginRegistrySource;
    providers?: Array<{
      id: string; source: PluginSource; disabled?: boolean; appearance?: PluginAppearance;
      agents: Array<{ id: string; label: string; enabled: boolean; dedicated: boolean; appearance?: PluginAppearance; error?: string }>;
    }>;
  } | null;
  latest: { version: string; sha256: string } | null;
  /** null: not checked (auto check off and no fresh manual check, or unknown build). */
  available: boolean | null;
  checkedAt: string | null;
}

/** Per-device session sync settings and the last sync. */
export interface DeviceSessionSync {
  /** Act on the device's 15-minute session digests. */
  autoSync: boolean;
  /** After a sync, add projects the device index does not cover (only with autoSync). */
  indexNewProjects: boolean;
  lastSyncAt?: string;
  trigger?: "auto" | "manual";
}

export interface DeviceSyncResult {
  workerId: string;
  syncedAt: string;
  trigger: "auto" | "manual";
  workspaces: Array<{ workspace: string; ok: boolean; error?: string; added: number; removed: number; count: number }>;
  newProjects: string[];
  indexing: string[];
}

export interface SessionListResult {
  workerId: string;
  workspace: string;
  fetchedAt: string;
  cached: boolean;
  sessions: SessionEntry[];
}

export interface SessionReadResult {
  sessionId: string;
  workspace: string;
  excerpt: string;
  truncated: boolean;
  totalBytes: number;
  servedBytes: number;
  offsetBytes: number;
  nextOffsetBytes: number;
  sourceFormat: string;
  offsetUnit?: "bytes" | "items";
  fetchedAt: string;
}

export interface SessionGoal {
  objective: string;
  status: string;
}

/* ---------- /web/* auth endpoints ---------- */

export interface OutputItem {
  id: string;
  kind: "web" | "file";
  title: string;
  subtitle: string;
  workerId?: string;
  port?: number;
  path?: string;
  url?: string;
  fileKind?: "image" | "pdf" | "docx" | "markdown" | "text" | "binary";
  createdAt: string;
  source: "chat" | "task" | "workspace" | "proxy" | "published";
}

export interface OutputsResponse {
  outputs: OutputItem[];
}

export interface ProxyOpenResponse {
  slotId: string;
  workerId: string;
  port: number;
  mode: "port" | "subdomain";
  allocatedPort?: number;
  origin: string;
  url: string;
  createdAt: string;
  lastActiveAt: string;
}

/* ---------- file tree (preview pane) ---------- */

export interface FsEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size?: number;
  mtimeMs?: number;
}

export interface FsListing {
  path: string;
  entries: FsEntry[];
  truncated: boolean;
}

export interface FsRootsResponse {
  workerId: string;
  roots: Array<{ path: string; label?: string }>;
}

export interface FsListResponse {
  workerId: string;
  query?: string;
  listing: FsListing;
}

/* ---------- dream memory consolidation ---------- */

export interface DreamSettings {
  enabled: boolean;
  minIntervalHours: number;
  startTime: string | null;
  minIdleMinutes: number;
  minNewSessions: number;
  scheduleUpdatedAt?: string;
  devices: Record<string, { allowDream?: boolean }>;
}

export interface DreamRunRecord {
  runId: string;
  trigger: "auto" | "manual";
  status: "running" | "completed" | "failed" | "rolled_back";
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
  rolledBackAt: string | null;
  canRollback: boolean;
}

export interface DreamStatusResponse {
  settings: DreamSettings;
  nextScheduledAt: string | null;
  running: boolean;
  currentRun: DreamRunRecord | null;
  pendingSignals: { newSessions: number; newDialogue: number; newTasks: number };
  runs: DreamRunRecord[];
  memoryPreview: string | null;
  topics: string[];
  diaryPreview: string | null;
}

/* ---------- model access ---------- */

export type ModelProtocol = "chat_completions" | "responses" | "messages";

export interface ModelContextWindow {
  modelId: string;
  tokens: number;
}

export interface PublicModelProvider {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  models: string[];
  defaultModel: string;
  detectedContextWindows: ModelContextWindow[];
  contextWindowOverrides: ModelContextWindow[];
  createdAt: string;
  updatedAt: string;
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export interface ModelRoutingConfig {
  primary: ModelRef | null;
  fallback: ModelRef | null;
}

export interface ModelsOverviewResponse {
  providers: PublicModelProvider[];
  routing: ModelRoutingConfig;
  protocols: ModelProtocol[];
  compactionThresholdPercent: number | null;
  defaultContextWindow: number;
}

export interface FetchModelsResponse {
  ok: boolean;
  models: string[];
  contextWindows: ModelContextWindow[];
  endpoint: string;
  error?: string;
}

export interface TestModelResponse {
  ok: boolean;
  latencyMs: number;
  status?: number;
  reply?: string;
  endpoint: string;
  model: string;
  protocol: ModelProtocol;
  error?: string;
}

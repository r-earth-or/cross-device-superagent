/* Pure helpers for the web workbench. No DOM or network access here, so the
   compiled module can be imported and unit-tested directly under Node. */

import type {
  CatalogPlugin, HistoryMessage, MessageBody, OverviewTask, Question, SessionEntry,
  TaskDetail, TaskListEntry, WatcherInfo,
} from "./types.js";

/**
 * The product's name in user-facing copy. Placeholder until the final name is
 * chosen: change it here and every [data-product-name] node in the shell
 * picks it up at boot.
 */
// Keep in step with src/shared/product.ts (server-side prompts).
export const PRODUCT_NAME = "本系统";

export type SendShortcut = "enter" | "ctrl-enter";

export function isSendShortcut(
  event: Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
  shortcut: SendShortcut,
): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return false;
  return shortcut === "enter" ? !(event.ctrlKey || event.metaKey) : event.ctrlKey || event.metaKey;
}

/** Friendly sender label for a main-stream message. */
export function senderLabel(role: string, source: string | null | undefined): string {
  if (role !== "user") return "助手";
  if (source === "system") return "系统";
  if (source === "cli" || source === "cli-submit") return "你 · 终端";
  if (source === "native") return "你 · 原生会话";
  return "你";
}

/** Remaining time as m:ss (never negative). */
export function countdown(untilIso: string, now = Date.now()): string {
  const left = Math.max(0, Math.round((Date.parse(untilIso) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

export const STATUS_LABELS: Record<string, string> = {
  pending: "待规划",
  planning_failed: "规划失败",
  dispatched: "已派发",
  claimed: "已接收",
  started: "运行中",
  running: "运行中",
  waiting: "待答复",
  held: "已挂起",
  coordination_stalled: "协调停滞",
  execution_unknown: "执行未知",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

/** Statuses that are still in flight; these tasks are pinned to the top. */
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["pending", "dispatched", "running", "waiting", "held"]);

/** Status filter presets offered in the task list. Values are passed verbatim as ?status=. */
export const STATUS_FILTERS: readonly { value: string; label: string }[] = [
  { value: "", label: "全部状态" },
  { value: "pending,dispatched,running,waiting,held", label: "进行中" },
  { value: "waiting", label: "待答复" },
  { value: "completed", label: "已完成" },
  { value: "failed,planning_failed,coordination_stalled,execution_unknown", label: "失败/异常" },
  { value: "cancelled", label: "已取消" },
];

export function statusLabel(status: string | null | undefined): string {
  return (status && STATUS_LABELS[status]) ?? String(status ?? "未知");
}

/**
 * Session-tree chip for one bound harness session. The backend reports
 * dispatch statuses (not task statuses): claimed/started mean actively
 * running; waiting means the live session is paused on a question;
 * pending/execution_unknown mean the center cannot confirm execution (per
 * PRD the chip says 执行状态未知); everything finished is a 历史会话.
 */
export function sessionChip(status: string): { label: string; tone: string } {
  if (status === "claimed" || status === "started") return { label: "运行中", tone: "tone-active" };
  if (status === "waiting") return { label: "待答复", tone: "tone-warn" };
  if (status === "pending" || status === "execution_unknown") return { label: "执行状态未知", tone: "tone-warn" };
  return { label: `历史会话 · ${statusLabel(status)}`, tone: "tone-muted" };
}

/** Broad tone class for a status badge. */
export function statusTone(status: string | null | undefined): string {
  if (status === "completed") return "ok";
  if (status === "waiting" || status === "held") return "warn";
  if (status != null && ACTIVE_STATUSES.has(status)) return "active";
  if (status === "cancelled") return "muted";
  return "bad";
}

/**
 * Merge history pages into the current message list. Messages are keyed by
 * their server sequence, so a page fetched twice (reconnect, overlapping
 * after= cursor, older page) never duplicates an entry. Result is ascending.
 */
export function mergeHistory(existing: HistoryMessage[], incoming: HistoryMessage[]): HistoryMessage[] {
  const bySequence = new Map<number, HistoryMessage>();
  for (const message of existing) bySequence.set(message.sequence, message);
  for (const message of incoming) {
    if (!message || !Number.isSafeInteger(message.sequence)) continue;
    bySequence.set(message.sequence, message);
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

/** Highest sequence seen so far, or 0 when nothing is loaded. */
export function lastSequence(messages: HistoryMessage[]): number {
  let max = 0;
  for (const message of messages) if (message.sequence > max) max = message.sequence;
  return max;
}

/** Query string for GET /console/tasks. Empty values are omitted (the API rejects empty strings). */
export function taskListQuery({ status = "", archived = "", q = "" }: { status?: string; archived?: string; q?: string } = {}): string {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (archived === "true" || archived === "false") params.set("archived", archived);
  const trimmed = q.trim();
  if (trimmed) params.set("q", trimmed.slice(0, 256));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** A list row joined with the overview's root-task extras. */
export type ArrangedTask = TaskListEntry & {
  pendingQuestionCount: number;
  watcher?: WatcherInfo;
  sessions: OverviewTask["sessions"];
};

/** True when a task should be pinned: in flight or with unanswered questions. */
export function isPinned(task: { status: string; pendingQuestionCount?: number }): boolean {
  return ACTIVE_STATUSES.has(task.status) || (task.pendingQuestionCount ?? 0) > 0;
}

/** Questions that still await a user answer (hiding submitted/replyPending ones). */
export function visibleQuestions(
  questions: readonly Question[],
  dismissedIds?: ReadonlySet<string>,
): Question[] {
  return questions.filter(question => !question.replyPending && !dismissedIds?.has(question.id));
}

/**
 * Join the filtered task list with the overview's root-task details
 * (pending question count, watcher state, sessions), then order: pinned
 * first, each group newest update first.
 */
export function arrangeTasks(listTasks: TaskListEntry[], overviewTasks: OverviewTask[] = []): ArrangedTask[] {
  const overview = new Map(overviewTasks.map(task => [task.taskId, task]));
  const merged: ArrangedTask[] = listTasks.map(task => {
    const extra = overview.get(task.taskId);
    return {
      ...task,
      pendingQuestionCount: extra?.pendingQuestionCount ?? 0,
      watcher: extra?.watcher,
      sessions: extra?.sessions ?? [],
    };
  });
  return merged.sort((left, right) => {
    const pinned = Number(isPinned(right)) - Number(isPinned(left));
    if (pinned) return pinned;
    return String(right.updatedAt).localeCompare(String(left.updatedAt));
  });
}

export function watcherLabel(watcher: WatcherInfo | null | undefined): string | null {
  if (!watcher) return null;
  if (watcher.state === "failed") return "watcher 失败";
  if (watcher.state === "rebuilt") return "watcher 已重建";
  return "watcher 跟进中";
}

/** Exponential reconnect backoff with a ceiling, in milliseconds. */
export function backoffDelay(attempt: number, { base = 500, max = 30_000 } = {}): number {
  const step = Math.min(Math.max(0, attempt), 16);
  return Math.min(max, base * 2 ** step);
}

export function formatTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay ? time : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

/**
 * Consumed source bytes after one excerpt read, for the "x / total" progress
 * label. servedBytes counts redacted output text (smaller than the source —
 * redaction shrinks), so progress must come from the scanner position:
 * nextOffsetBytes when the server provides it, else offset + scanned upper
 * bound. Clamped to totalBytes because a growing transcript can make the
 * offsets of an earlier read exceed the total of a later one.
 */
export function excerptProgress(result: {
  offsetBytes: number; servedBytes: number; nextOffsetBytes?: number | null; totalBytes: number;
}): number {
  const consumed = Number.isSafeInteger(result.nextOffsetBytes) && (result.nextOffsetBytes ?? 0) > 0
    ? result.nextOffsetBytes as number
    : result.offsetBytes + result.servedBytes;
  return Math.min(consumed, result.totalBytes);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function shortId(id: string | null | undefined): string {
  return String(id ?? "").slice(0, 8);
}

/** Human message for a failed API call. 409 is a conflict on task state, not an outage. */
export function describeError(status: number, payload: { error?: string } | null): string {
  const detail = payload && typeof payload.error === "string" ? payload.error : "";
  if (status === 0) return "网络错误，无法连接中心" + (detail ? `：${detail}` : "");
  if (status === 409) return "操作与任务当前状态冲突" + (detail ? `：${detail}` : "");
  if (status === 404) return "未找到" + (detail ? `：${detail}` : "");
  if (status === 502 || status === 503 || status === 504) {
    return `设备暂不可用（${status}）` + (detail ? `：${detail}` : "");
  }
  return `请求失败（${status}）` + (detail ? `：${detail}` : "");
}

export interface TimelineEvent {
  at: string;
  kind: string;
  title: string;
  body: string;
  taskId: string | null;
}

type TimelineSource = Partial<Pick<TaskDetail, "dispatches" | "bindings" | "reports" | "conversation">> | null;

/**
 * Flatten a task detail payload into one chronological timeline of
 * dispatches, bindings and reports. Each entry: {at, kind, title, body, taskId}.
 */
export function buildTimeline(detail: TimelineSource): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  for (const dispatch of detail?.dispatches ?? []) {
    const disconnected = dispatch.workerOnline === false && ["started", "claimed"].includes(dispatch.status);
    events.push({
      at: dispatch.createdAt, kind: "dispatch", taskId: dispatch.taskId,
      title: `派发 ${dispatch.pluginId ?? ""} @ ${dispatch.workerId ?? "?"} · ${disconnected ? "设备离线，等待重连" : statusLabel(dispatch.status)}`,
      body: dispatch.resultSummary ?? "",
    });
    const activity = dispatch.activity;
    for (const entry of dispatch.progress ?? []) {
      const titles = { commentary: "过程进展", tools: "工具活动", status: "状态变更" };
      events.push({
        at: entry.receivedAt, kind: entry.kind === "commentary" ? "progress" : "activity", taskId: dispatch.taskId,
        title: `${dispatch.pluginId || "执行端"} · ${titles[entry.kind]}`,
        body: entry.text,
      });
    }
    if (activity && !disconnected && !dispatch.finishedAt) {
      const labels = { starting: "正在启动", started: "会话已启动", tool: "工具活动", message: "助手消息", event: "会话事件", result: "正在收尾" };
      const details = [`Worker 最近心跳 ${formatTime(activity.observedAt)}`];
      if (activity.activeTool) details.push(`当前工具：${activity.activeTool}`);
      if (typeof activity.leaseRemainingMs === "number") {
        const mins = Math.max(0, Math.ceil(activity.leaseRemainingMs / 60_000));
        details.push(`租约剩余约 ${mins} 分钟`);
      }
      events.push({
        at: activity.observedAt, kind: "activity", taskId: dispatch.taskId,
        title: `${dispatch.pluginId} · ${labels[activity.lastEvent]} · ${activity.eventCount} 个事件`,
        body: details.join(" · "),
      });
    }
    if (dispatch.finishedAt) {
      events.push({
        at: dispatch.finishedAt, kind: "result", taskId: dispatch.taskId,
        title: `结束 ${shortId(dispatch.dispatchId)} · ${statusLabel(dispatch.status)}`,
        body: dispatch.resultSummary ?? "",
      });
    }
  }
  for (const binding of detail?.bindings ?? []) {
    events.push({
      at: binding.createdAt, kind: "binding", taskId: binding.taskId,
      title: `绑定会话 ${shortId(binding.harnessSessionRef)}` +
        (binding.pluginId ? ` · ${binding.pluginId} @ ${binding.workerId ?? "?"}` : ""),
      body: "",
    });
  }
  for (const report of detail?.reports ?? []) {
    const raw = report.body;
    const body = raw && typeof raw === "object"
      ? (typeof (raw as { text?: unknown }).text === "string" ? (raw as { text: string }).text : JSON.stringify(raw))
      : String(raw ?? "");
    events.push({
      at: report.receivedAt, kind: "report", taskId: report.taskId,
      title: (report.kind === "session_brief" ? "会话简报 · 你直接在助手里继续了对话" : `报告 ${report.kind}`) +
        (report.deliveryState && report.kind !== "session_brief" ? ` · ${report.deliveryState}` : ""),
      body: report.deliveryError ? `${body}\n投递错误：${report.deliveryError}` : body,
    });
  }
  for (const message of detail?.conversation ?? []) {
    // Session briefs already appear as their report entry above.
    if (message.source === "session_brief") continue;
    events.push({
      at: message.createdAt, kind: "message", taskId: message.taskId,
      title: `${message.role === "user" ? "用户" : "Agent"}${message.kind !== "message" ? ` · ${message.kind}` : ""}` +
        (message.source ? ` · ${message.source}` : ""),
      body: message.text ?? "",
    });
  }
  return events.filter(event => event.at).sort((left, right) => String(left.at).localeCompare(String(right.at)));
}

/** Body for POST /console/messages. target: "" (default routing), "new", or a
    taskId hint. With questionId the answer goes straight to the task's watcher. */
export function messageBody({ requestId, text, target = "", questionId, attachments }: {
  requestId: string; text: string; target?: string; questionId?: string; attachments?: string[];
}): MessageBody {
  const body: MessageBody = { requestId, text, source: "web" };
  if (attachments?.length) body.attachments = attachments;
  if (questionId) {
    body.taskId = target;
    body.questionId = questionId;
  } else if (target === "new") {
    body.newTask = true;
  } else if (target) {
    body.taskId = target;
  }
  return body;
}

export type FileKind = "image" | "pdf" | "docx" | "markdown" | "text" | "binary";

export type PreviewTarget =
  | { kind: "file"; workerId: string; path: string; fileKind: FileKind; title?: string }
  | { kind: "web"; workerId: string; port: number; path: string; title?: string }
  | { kind: "mermaid"; code: string; title?: string };

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"]);
const TEXT_EXTS = new Set([
  ".txt", ".log", ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".xml", ".html", ".htm", ".yaml", ".yml",
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".py", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd",
  ".css", ".scss", ".less", ".sass", ".sql", ".toml", ".ini", ".cfg", ".conf", ".properties", ".env",
  ".rs", ".go", ".java", ".kt", ".kts", ".scala", ".rb", ".php", ".swift", ".lua", ".r", ".zig", ".dart",
  ".ex", ".exs", ".erl", ".hs", ".ml", ".clj", ".nix", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cs",
  ".m", ".mm", ".svelte", ".vue", ".astro", ".graphql", ".gql", ".proto", ".tf", ".hcl", ".mk", ".cmake",
  ".gradle", ".diff", ".patch", ".tex", ".rst", ".adoc",
]);
const TEXT_FILENAMES = new Set([
  "makefile", "dockerfile", "containerfile", "jenkinsfile", "procfile", "license", "readme", "changelog",
  ".gitignore", ".dockerignore", ".editorconfig", ".npmrc", ".env", ".bashrc", ".zshrc",
]);

function pathExt(filePath: string): string {
  const clean = filePath.split(/[?#]/, 1)[0] ?? "";
  const slash = clean.lastIndexOf("/");
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function fileBaseName(filePath: string): string {
  const clean = filePath.split(/[?#]/, 1)[0] ?? "";
  const slash = clean.lastIndexOf("/");
  return slash >= 0 ? clean.slice(slash + 1) || clean : clean;
}

export function classifyFilePath(filePath: string): FileKind {
  const ext = pathExt(filePath);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (TEXT_EXTS.has(ext) || TEXT_FILENAMES.has(fileBaseName(filePath).toLowerCase())) return "text";
  return "binary";
}

export function fileServeUrl(
  workerId: string,
  filePath: string,
  opts: { download?: boolean; previewDocx?: boolean } = {},
): string {
  const params = new URLSearchParams({ path: filePath });
  if (opts.download) params.set("download", "1");
  if (opts.previewDocx) params.set("preview", "docx");
  return `/console/files/${encodeURIComponent(workerId)}?${params.toString()}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parse custom Superagent resource links (`sa-file://`, `sa-port://`) or
 * direct `/console/files/` and `/console/proxy/` URLs into a typed preview target.
 */
export function parseResourceUrl(raw: string): PreviewTarget | null {
  const trimmed = raw.trim();
  const fileMatch = /^sa-file:\/\/([a-zA-Z0-9._-]+)\/(.+)$/.exec(trimmed);
  if (fileMatch) {
    const workerId = safeDecode(fileMatch[1] ?? "");
    let filePath = safeDecode(fileMatch[2] ?? "");
    if (!workerId || !filePath) return null;
    if (workerId !== "center" && !filePath.startsWith("/") && !filePath.startsWith("~/") && !/^[a-zA-Z]:[\\/]/.test(filePath)) {
      filePath = `/${filePath}`;
    }
    return { kind: "file", workerId, path: filePath, fileKind: classifyFilePath(filePath) };
  }

  const portMatch = /^sa-port:\/\/([a-zA-Z0-9._-]+):(\d{1,5})(\/.*)?$/.exec(trimmed);
  if (portMatch) {
    const workerId = safeDecode(portMatch[1] ?? "");
    const port = Number(portMatch[2]);
    if (!workerId || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const subPath = portMatch[3] || "/";
    return { kind: "web", workerId, port, path: subPath };
  }

  if (trimmed.startsWith("/console/files/")) {
    try {
      const parsed = new URL(trimmed, "http://localhost");
      const rest = parsed.pathname.slice("/console/files/".length);
      const slash = rest.indexOf("/");
      const rawWorker = slash >= 0 ? rest.slice(0, slash) : rest;
      const workerId = safeDecode(rawWorker);
      const paramPath = parsed.searchParams.get("path");
      const filePath = paramPath ?? (slash >= 0 ? safeDecode(rest.slice(slash)) : "");
      if (!workerId || !filePath) return null;
      return { kind: "file", workerId, path: filePath, fileKind: classifyFilePath(filePath) };
    } catch {
      return null;
    }
  }

  const proxyMatch = /^\/console\/proxy\/([^/?#]+)\/(\d{1,5})(\/.*)?$/.exec(trimmed);
  if (proxyMatch) {
    const workerId = safeDecode(proxyMatch[1] ?? "");
    const port = Number(proxyMatch[2]);
    if (!workerId || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { kind: "web", workerId, port, path: proxyMatch[3] || "/" };
  }

  return null;
}

/** Dedicated plugins declare projects themselves. Providers inherit all authorized paths. */
export function showProjectHarness(plugin: CatalogPlugin, workspace: string, live?: SessionEntry[]): boolean {
  if (!plugin.providerId) return true;
  if (live) return live.some(session => session.pluginId === plugin.id);
  return !!plugin.contexts?.some(context => context.path === workspace && context.hasSessions);
}

export function friendlyPluginName(pluginId: string, label?: string): string {
  if (label?.trim()) return label.trim();
  if (pluginId === "claude-code") return "Claude Code";
  if (pluginId === "codex") return "Codex";
  if (pluginId === "agy") return "Antigravity CLI";
  return pluginId;
}

export function folderBaseName(workspacePath: string): string {
  const clean = workspacePath.replace(/[/\\]+$/, "");
  if (!clean) return workspacePath || "/";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? (clean.slice(idx + 1) || clean) : clean;
}

const INTERNAL_TAG_BLOCKS = /<(?:system-reminder|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args|contents)|ide_(?:opened_file|selection)|user-prompt-submit-hook|task-notification|antigravity-[^>\s]+)\b[^>]*>[\s\S]*?<\/(?:system-reminder|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args|contents)|ide_(?:opened_file|selection)|user-prompt-submit-hook|task-notification|antigravity-[^>\s]+)>/gi;
const TRAILING_UNCLOSED_TAG = /<(?:system-reminder|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args|contents)|ide_(?:opened_file|selection)|user-prompt-submit-hook|task-notification)\b[\s\S]*$/i;

function stripInternalTags(text: string): string {
  return text
    .replace(INTERNAL_TAG_BLOCKS, "")
    .replace(TRAILING_UNCLOSED_TAG, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function cleanSessionTitle(raw: string | null | undefined): string {
  if (!raw) return "";
  return stripInternalTags(raw).replace(/\s+/g, " ").trim();
}

export interface SessionTurn {
  role: "user" | "assistant";
  text: string;
}

/**
 * Parse a session transcript excerpt (`[user] ...`, `[assistant] ...`, `[tool: ...]`,
 * `[tool_result ...]`) into clean user/assistant turns, dropping internal harness
 * XML tags and tool-execution noise so users only read the real conversation.
 */
/** Codex thread items that are tool activity, not conversation (codex-worker-context `summarizeItem`). */
const CODEX_NOISE = /^\[(?:assistant:(?:commentary|analysis|reasoning|thinking)|command|file_change|web_search)\](?: |$)|^\[(?:context compacted|review started|review finished)\]$/;

export function parseSessionTurns(excerpt: string, options?: { sourceFormat?: string; truncated?: boolean }): SessionTurn[] {
  const legacyClaude = options?.sourceFormat === "claude-code-jsonl";
  const rawTurns: Array<{ kind: "user" | "assistant" | "provisional" | "tool" | "noise"; lines: string[] }> = [];
  for (const line of excerpt.replace(/\r\n/g, "\n").split("\n")) {
    const assistant = /^\[(?:assistant(?::final_answer)?|plan|review)\] /.exec(line);
    if (/^\[tool:\s[^\]]*\]$/.test(line) || /^(?:\[user\]\s+)?\[tool_result(?:\sx\d+)?\]$/.test(line)) {
      rawTurns.push({ kind: "tool", lines: [] });
    } else if (CODEX_NOISE.test(line)) {
      rawTurns.push({ kind: "noise", lines: [] });
    } else if (line.startsWith("[user] ")) {
      rawTurns.push({ kind: "user", lines: [line.slice("[user] ".length)] });
    } else if (assistant) {
      rawTurns.push({ kind: legacyClaude && assistant[0] === "[assistant] " ? "provisional" : "assistant", lines: [line.slice(assistant[0].length)] });
    } else if (rawTurns.length > 0) {
      rawTurns[rawTurns.length - 1]!.lines.push(line);
    } else if (line.trim()) {
      rawTurns.push({ kind: "assistant", lines: [line] });
    }
  }
  const merged: SessionTurn[] = [];
  function add(role: SessionTurn["role"], text: string): void {
    const previous = merged[merged.length - 1];
    if (previous?.role === role) previous.text += `\n\n${text}`;
    else merged.push({ role, text });
  }
  // Older Claude workers emit the same marker for text that precedes a tool
  // and for replies. A tool marker discards the preceding unclassified text.
  const pending: string[] = [];
  function flushPending(): void {
    if (pending.length) add("assistant", pending.join("\n\n"));
    pending.length = 0;
  }
  for (const item of rawTurns) {
    if (item.kind === "tool") {
      pending.length = 0;
      continue;
    }
    if (item.kind === "noise") continue;
    const clean = stripInternalTags(item.lines.join("\n"));
    if (!clean) continue;
    if (item.kind === "provisional") {
      pending.push(clean);
      continue;
    }
    flushPending();
    add(item.kind, clean);
  }
  if (!options?.truncated) flushPending();
  return merged;
}

/** Combine selected choice labels with optional free-text notes for a question reply. */
export function formatQuestionAnswer(selectedLabels: readonly string[], customText: string): string {
  const cleaned = selectedLabels.map(label => label.trim()).filter(Boolean);
  const note = customText.trim();
  if (!cleaned.length) return note;
  const chosen = cleaned.join(", ");
  return note ? `${chosen}\n${note}` : chosen;
}

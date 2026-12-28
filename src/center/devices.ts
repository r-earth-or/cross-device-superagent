/**
 * Device onboarding, project summaries, notes and the routing index.
 *
 * Enrollment: the workbench asks for a one-time install code bound to a new
 * worker ID, a display name and three consent options. The code is shown once
 * inside an install command; only its SHA-256 is stored. Redeeming it (the
 * install script does that exactly once) consumes the code and mints the
 * worker's bearer token, again stored only as a hash.
 *
 * Project summaries: when a deployed device allowed it, the center writes a
 * routing summary per project (workspace). An isolated Pi session explores
 * files and native sessions through the worker (see project-summary.ts).
 * No task is dispatched.
 *
 * Notes: the user can write a short note per device ("work laptop, only
 * project A"). It is the only device-level text routing reads.
 *
 * Routing reads devices progressively: the payloads carry a compact index
 * (name, online, harnesses, short project summaries, note), `inspectDevice` returns
 * the project summaries and workspace declarations on demand, and individual
 * sessions are read through the context query or a review step.
 */
import { createHash, randomBytes } from "node:crypto";
import { matchesSecret } from "../shared/auth.js";
import { nameSchema } from "../protocol/index.js";
import type { CenterStore, StoredProjectSummary } from "./store.js";

export const ENROLL_TTL_MS = 15 * 60 * 1000;
export const PROFILE_PENDING_TTL_MS = 15 * 60 * 1000;
export const NOTE_MAX_CHARS = 500;
export const SUMMARY_SOFT_CHARS = 500;
export const SUMMARY_MAX_CHARS = 1000;
/** Length of a project summary excerpt in the compact routing index. */
const SUMMARY_CHARS = 60;
/** Projects with a summary listed per device in the compact routing index. */
const LEVEL_ONE_PROJECTS = 8;

/** Shared by the project explorer and Dream. The first line doubles as the routing excerpt. */
export const SUMMARY_SPEC = [
  `用中文纯文本写，通常在 ${SUMMARY_SOFT_CHARS} 字以内。复杂项目可以展开，最多 ${SUMMARY_MAX_CHARS} 字。信息少就简写，不凑字数。`,
  `首行用不超过 ${SUMMARY_CHARS} 字的一句话说明项目用途和主要技术栈，方便单独用于任务分派。`,
  "其余内容按以下顺序分行写，保留方括号内的小标题，缺少依据的整行省略。",
  "【模块分工】说明核心功能、主要模块或子仓库各自负责什么，以及它们如何配合。",
  "【近期进展】说明用户最近在推进什么，区分已完成、进行中和待解决的问题。",
  "【工作约定】记录明确约定或反复出现的开发、测试、部署习惯和限制。",
  "只写有依据的事实，不写文件路径，不复述密钥、令牌、密码、内网地址等敏感信息。",
].join("\n");

/** Keep the same Unicode character limit for agent replies and Dream updates. */
function summaryText(text: string): string {
  return Array.from(text.trim()).slice(0, SUMMARY_MAX_CHARS).join("");
}

export interface DeviceOptions {
  /** Worker may discover installed harnesses and install their integration (hooks, project discovery). */
  autoPlugins: boolean;
  /** After deployment the center may read session titles/content to write project summaries. */
  allowProfile: boolean;
  /**
   * For tasks this system dispatched: when the user later keeps talking to
   * the harness session directly, the harness may send briefs back so the
   * task's watcher stays in sync (prompt-driven, via the report helper).
   */
  allowBrief: boolean;
}

export interface Enrollment {
  workerId: string;
  deviceName: string;
  options: DeviceOptions;
  createdAt: string;
  expiresAt: string;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const enrollKey = (code: string) => `enroll.${hash(code)}`;
const tokenKey = (workerId: string) => `worker.token.${workerId}`;
const optionsKey = (workerId: string) => `worker.options.${workerId}`;

/** One project's routing summary and the state of its latest build. */
export type ProjectSummary = StoredProjectSummary;

function slug(name: string): string {
  const ascii = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return ascii.slice(0, 24) || "device";
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Install codes are 32 hex chars; anything else is rejected before a lookup. */
export function validInstallCode(code: string): boolean {
  return /^[a-f0-9]{32}$/.test(code);
}

export class DeviceRegistry {
  constructor(private readonly store: CenterStore) {}

  createEnrollment(input: { deviceName: string; options: DeviceOptions }): Enrollment & { code: string } {
    const deviceName = input.deviceName.trim().slice(0, 80);
    if (!deviceName) throw new Error("device name is required");
    const known = new Set(this.store.listWorkers().map(worker => worker.workerId));
    let workerId = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = `${slug(deviceName)}-${randomBytes(4).toString("hex")}`;
      if (!known.has(candidate) && !this.store.getMeta(tokenKey(candidate)) && nameSchema.safeParse(candidate).success) {
        workerId = candidate;
        break;
      }
    }
    if (!workerId) throw new Error("could not allocate a device id");
    const code = randomBytes(16).toString("hex");
    const created = Date.now();
    const enrollment: Enrollment = {
      workerId, deviceName, options: { ...input.options },
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + ENROLL_TTL_MS).toISOString(),
    };
    this.pruneExpired();
    this.store.setMeta(enrollKey(code), JSON.stringify(enrollment));
    return { ...enrollment, code };
  }

  /** A still-valid enrollment for the code, without consuming it. */
  peekEnrollment(code: string): Enrollment | null {
    if (!validInstallCode(code)) return null;
    const enrollment = parseJson<Enrollment>(this.store.getMeta(enrollKey(code)));
    if (!enrollment) return null;
    if (Date.parse(enrollment.expiresAt) <= Date.now()) {
      this.store.deleteMeta(enrollKey(code));
      return null;
    }
    return enrollment;
  }

  /**
   * Consume the code exactly once and mint the worker token. The device name
   * and consent options are persisted against the new worker ID here.
   */
  redeem(code: string): (Enrollment & { token: string }) | null {
    return this.store.transaction(() => {
      const enrollment = this.peekEnrollment(code);
      if (!enrollment) return null;
      this.store.deleteMeta(enrollKey(code));
      const token = randomBytes(32).toString("hex");
      this.store.setMeta(tokenKey(enrollment.workerId), hash(token));
      this.store.setMeta(optionsKey(enrollment.workerId), JSON.stringify(enrollment.options));
      this.store.setDeviceName(enrollment.workerId, enrollment.deviceName);
      return { ...enrollment, token };
    });
  }

  /** True when the worker was enrolled through an install code and the token matches. */
  verifyToken(workerId: string, token: string): boolean {
    const stored = this.store.getMeta(tokenKey(workerId));
    return !!stored && matchesSecret(hash(token), stored);
  }

  options(workerId: string): DeviceOptions | null {
    return parseJson<DeviceOptions>(this.store.getMeta(optionsKey(workerId)));
  }

  private pruneExpired(): void {
    const rows = this.store.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'enroll.%'").all();
    const nowMs = Date.now();
    for (const row of rows) {
      const enrollment = parseJson<Enrollment>(String(row.value));
      if (!enrollment || Date.parse(enrollment.expiresAt) <= nowMs) this.store.deleteMeta(String(row.key));
    }
  }

  /** Summary builds lost to a center restart. */
  failInterruptedBuilds(): void {
    this.store.failInterruptedProjectSummaries();
  }

  /* ---------- project summaries ---------- */

  private expireStalePending(workerId: string, workspace: string, current: ProjectSummary | null): ProjectSummary | null {
    if (!current || current.state !== "pending") return current;
    const updatedMs = Date.parse(current.updatedAt);
    if (current.buildId && Number.isFinite(updatedMs) && updatedMs + PROFILE_PENDING_TTL_MS > Date.now()) return current;
    return this.settleSummary(workerId, workspace, current, { state: "failed", error: "the summary build was interrupted" });
  }

  projectSummary(workerId: string, workspace: string): ProjectSummary | null {
    return this.expireStalePending(workerId, workspace, this.store.getProjectSummary(workerId, workspace));
  }

  /** Every project of the device that has a summary record, by workspace. */
  projectSummaries(workerId: string): Map<string, ProjectSummary> {
    const raw = this.store.listProjectSummaries(workerId);
    const out = new Map<string, ProjectSummary>();
    for (const [workspace, summary] of raw) {
      const settled = this.expireStalePending(workerId, workspace, summary);
      if (settled) out.set(workspace, settled);
    }
    return out;
  }

  /** A build was queued or started; the previous text stays readable meanwhile. */
  startSummary(workerId: string, workspace: string, buildId: string): void {
    const previous = this.store.getProjectSummary(workerId, workspace);
    this.store.upsertProjectSummary(workerId, workspace, {
      state: "pending", buildId, updatedAt: new Date().toISOString(),
      ...(previous?.text && { text: previous.text }),
    });
  }

  finishSummary(workerId: string, workspace: string, buildId: string, text: string): void {
    const current = this.store.getProjectSummary(workerId, workspace);
    if (current?.state === "pending" && current.buildId === buildId) {
      this.settleSummary(workerId, workspace, current, { state: "ready", text: summaryText(text) });
    }
  }

  failSummary(workerId: string, workspace: string, buildId: string, error: string): void {
    const current = this.store.getProjectSummary(workerId, workspace);
    if (current?.state === "pending" && current.buildId === buildId) {
      this.settleSummary(workerId, workspace, current, { state: "failed", error });
    }
  }

  private settleSummary(
    workerId: string,
    workspace: string,
    current: ProjectSummary,
    outcome: { state: "ready" | "failed"; text?: string; error?: string },
  ): ProjectSummary {
    const text = outcome.text ?? current.text;
    const next: ProjectSummary = {
      state: outcome.state, updatedAt: new Date().toISOString(),
      ...(text && { text }),
      ...(outcome.error && { error: outcome.error }),
    };
    this.store.upsertProjectSummary(workerId, workspace, next);
    return next;
  }

  /** The first registration of a consenting device summarizes its projects once. */
  wantsInitialSummaries(workerId: string): boolean {
    return !!this.options(workerId)?.allowProfile && this.projectSummaries(workerId).size === 0;
  }

  /**
   * Apply a dream-consolidated per-project routing summary without touching
   * user device notes. Returns the previous summary snapshot for rollback.
   */
  applyDreamProjectSummary(workerId: string, workspace: string, text: string): ProjectSummary | null {
    return this.store.transaction(() => {
      const previous = this.store.getProjectSummary(workerId, workspace);
      const next: ProjectSummary = {
        state: "ready",
        text: summaryText(text),
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertProjectSummary(workerId, workspace, next);
      return previous;
    });
  }

  /** Restore a project's summary from a dream rollback snapshot. */
  restoreProjectSummarySnapshot(workerId: string, workspace: string, previous: ProjectSummary | null): void {
    this.store.transaction(() => {
      if (previous) this.store.upsertProjectSummary(workerId, workspace, previous);
      else this.store.deleteProjectSummary(workerId, workspace);
    });
  }

  /* ---------- user notes ---------- */

  note(workerId: string): string | null {
    return this.store.getDeviceNote(workerId);
  }

  /** Save (or with an empty string, clear) the user's note for a device. */
  setNote(workerId: string, note: string): string | null {
    const text = note.replace(/\r\n?/g, "\n").trim().slice(0, NOTE_MAX_CHARS);
    this.store.setDeviceNote(workerId, text || null);
    return text || null;
  }
}

function excerpt(text: string, max: number): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " ");
  const chars = Array.from(firstLine);
  if (chars.length <= max) return firstLine;
  // Older summaries are a single paragraph. Prefer a complete sentence when possible.
  const sentence = chars.slice(0, max).join("").match(/^(.{20,}?[。！？.!?；;])/u)?.[1];
  return sentence ?? `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Level one of progressive routing: the compact device index both routing
 * prompts (main router and task watchers) always carry. Enabled plugins are
 * listed by id and capability only; the profile is cut to a one-line
 * summary. The user's note is kept whole: it is short and it is the user's
 * own routing instruction. Everything else comes from inspectDevice.
 */
export function routingDevices(store: CenterStore, devices: DeviceRegistry): Array<Record<string, unknown>> {
  return store.catalog().devices.map(({ workerId, hostname, displayName, online, plugins }) => {
    const note = devices.note(workerId);
    const enabled = plugins.filter(plugin => !plugin.disabled);
    const workspaces = [...new Set(enabled.flatMap(plugin => (plugin.contexts ?? []).map(context => context.path)))];
    const summaries = devices.projectSummaries(workerId);
    const projects = workspaces.flatMap(path => {
      const text = summaries.get(path)?.text;
      return text ? [{ path, summary: excerpt(text, SUMMARY_CHARS) }] : [];
    }).slice(0, LEVEL_ONE_PROJECTS);
    return {
      workerId, hostname, ...(displayName && { displayName }), online,
      plugins: enabled.map(plugin => ({ id: plugin.id, capabilities: plugin.capabilities })),
      ...(workspaces.length && { workspaceCount: workspaces.length }),
      ...(projects.length && { projects }),
      ...(note && { note }),
    };
  });
}

/**
 * Level two: everything routing may want to know about one device — the full
 * profile, the note and the enabled plugin declarations with their workspaces.
 * Session content is level three (context query or a review step).
 */
export function inspectDevice(
  store: CenterStore, devices: DeviceRegistry, workerId: string,
  sessions?: { workspaceDigest(workerId: string): unknown[] },
): Record<string, unknown> | null {
  const device = store.catalog().devices.find(entry => entry.workerId === workerId);
  if (!device) return null;
  const summaries = devices.projectSummaries(workerId);
  return {
    workerId, hostname: device.hostname, ...(device.displayName && { displayName: device.displayName }),
    online: device.online, lastSeenAt: device.lastSeenAt,
    plugins: device.plugins.filter(plugin => !plugin.disabled)
      .map(({ disabled: _disabled, statusNote: _note, appearance: _appearance, ...plugin }) => plugin),
    // One routing summary per project; the device itself has only the user's note.
    projectSummaries: Object.fromEntries([...summaries].flatMap(([path, summary]) => summary.text ? [[path, summary.text]] : [])),
    note: devices.note(workerId),
    // Synced session counts with the latest titles per workspace; session
    // content is read at level three.
    ...(sessions && { workspaces: sessions.workspaceDigest(workerId) }),
  };
}

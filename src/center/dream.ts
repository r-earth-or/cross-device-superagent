import { randomUUID } from "node:crypto";
import path from "node:path";
import { errorMessage, logError } from "../shared/diagnostics.js";
import type { FsListing } from "../shared/fs-list.js";
import type { ContextQuery, ContextResultBody } from "../protocol/worker-ws.js";
import type { CenterStore } from "./store.js";
import type { DeviceRegistry } from "./devices.js";
import type { SessionIndex } from "./sessions.js";
import type { PiBridge } from "./pi.js";
import type { SessionLike } from "./watcher.js";
import { DreamMemoryStore } from "./dream/memory-store.js";
import { buildDreamKickoffPrompt, DREAM_SYSTEM_PROMPT, localClock, type DreamWatermark } from "./dream/prompt.js";
import {
  buildDreamTools,
  type DreamRunStats,
  type DreamSettings,
  type DreamSnapshot,
  type DreamToolContext,
} from "./dream/tools.js";

const SETTINGS_KEY = "dream.settings";
const WATERMARK_KEY = "dream.watermark";
const DEFAULT_RUN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CHECK_INTERVAL_MS = 60_000;
const AUTO_DIALOGUE_FALLBACK_COUNT = 6;

export interface DreamRunRecord {
  runId: string;
  trigger: "auto" | "manual";
  status: "running" | "completed" | "failed" | "rolled_back";
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  stats: DreamRunStats | null;
  error: string | null;
  rolledBackAt: string | null;
  canRollback: boolean;
}

export interface DreamDeps {
  store: CenterStore;
  devices: DeviceRegistry;
  sessionIndex: SessionIndex;
  pi: PiBridge;
  workspaceDir: string;
  stateDir: string;
  queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody>;
  listFiles?(workerId: string, dirPath: string, query?: string): Promise<FsListing>;
  readFile?(workerId: string, filePath: string, maxBytes: number): Promise<{ text: string; size: number; truncated: boolean }>;
  summaryBusy?(workerId: string, workspace: string): boolean;
  workerOnline(workerId: string): boolean;
  /** Test hooks for deterministic timing. */
  now?: () => number;
  checkIntervalMs?: number;
  runTimeoutMs?: number;
  autoLoop?: boolean;
}

const DEFAULT_SETTINGS: DreamSettings = {
  enabled: true,
  minIntervalHours: 24,
  startTime: "03:00",
  minIdleMinutes: 15,
  minNewSessions: 2,
  devices: {},
};

const START_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeStartTime(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!START_TIME_RE.test(trimmed)) {
    throw new Error(`invalid startTime "${value}": expected HH:MM (00:00-23:59) or empty`);
  }
  return trimmed;
}

const EMPTY_WATERMARK: DreamWatermark = {
  lastCompletedAt: null,
  lastDialogueSeq: 0,
  seenSessions: {},
  seenTaskUpdatedAt: {},
  seenReportAt: null,
};

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class DreamManager {
  readonly memoryStore: DreamMemoryStore;
  private readonly dreamSessionDir: string;
  private readonly nowFn: () => number;
  private readonly startedAtMs: number;
  private readonly runTimeoutMs: number;
  private activeRun: Promise<DreamRunRecord> | null = null;
  private activeRunId: string | null = null;
  private activeSession: SessionLike | null = null;
  private lastActivityMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly deps: DreamDeps) {
    this.memoryStore = new DreamMemoryStore(deps.workspaceDir);
    this.dreamSessionDir = path.join(deps.stateDir, "pi-sessions", "dream");
    this.nowFn = deps.now ?? (() => Date.now());
    this.startedAtMs = this.nowFn();
    this.runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.lastActivityMs = this.restoreLastActivity();
    this.failInterruptedRuns();

    const envEnabled = process.env.SUPERAGENT_DREAM_ENABLED !== "0";
    if ((deps.autoLoop ?? true) && envEnabled) {
      const interval = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
      this.timer = setInterval(() => {
        void this.maybeAutoDream().catch(err => logError("auto dream tick", err));
      }, interval);
      this.timer.unref();
    }
  }

  private get db() { return this.deps.store.db; }

  private restoreLastActivity(): number {
    // Continue the idle interval across a restart using durable user and task activity.
    const row = this.db.prepare(`
      SELECT MAX(at) AS latest FROM (
        SELECT MAX(created_at) AS at FROM router_events WHERE kind = 'user_message'
        UNION ALL
        SELECT MAX(json_extract(entry, '$.createdAt')) FROM console_dialogue
          WHERE task_id = '' AND json_extract(entry, '$.role') = 'user'
        UNION ALL
        SELECT MAX(received_at) FROM reports
        UNION ALL
        SELECT MAX(finished_at) FROM dispatches
      )
    `).get();
    const latest = typeof row?.latest === "string" ? Date.parse(row.latest) : NaN;
    return Number.isFinite(latest) ? Math.min(latest, this.startedAtMs) : this.startedAtMs;
  }

  private failInterruptedRuns(): void {
    const nowIso = new Date(this.nowFn()).toISOString();
    this.db.prepare(`
      UPDATE dream_runs SET status = 'failed', finished_at = ?, error = 'interrupted by center restart'
      WHERE status = 'running'
    `).run(nowIso);
  }

  recordActivity(): void {
    this.lastActivityMs = this.nowFn();
  }

  settings(): DreamSettings {
    const stored = parseJson<Partial<DreamSettings>>(this.deps.store.getMeta(SETTINGS_KEY));
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      startTime: stored && "startTime" in stored ? (stored.startTime ?? null) : DEFAULT_SETTINGS.startTime,
      devices: { ...DEFAULT_SETTINGS.devices, ...stored?.devices },
    };
  }

  updateSettings(patch: Partial<DreamSettings>): DreamSettings {
    const current = this.settings();
    if ("minIntervalHours" in patch && (typeof patch.minIntervalHours !== "number" || !Number.isFinite(patch.minIntervalHours) || patch.minIntervalHours < 1 || patch.minIntervalHours > 720)) {
      throw new Error("minIntervalHours must be between 1 and 720");
    }
    if ("minIdleMinutes" in patch && (typeof patch.minIdleMinutes !== "number" || !Number.isFinite(patch.minIdleMinutes) || patch.minIdleMinutes < 0 || patch.minIdleMinutes > 1440)) {
      throw new Error("minIdleMinutes must be between 0 and 1440");
    }
    if ("minNewSessions" in patch && (typeof patch.minNewSessions !== "number" || !Number.isInteger(patch.minNewSessions) || patch.minNewSessions < 1 || patch.minNewSessions > 500)) {
      throw new Error("minNewSessions must be an integer between 1 and 500");
    }
    const nextStart = "startTime" in patch ? normalizeStartTime(patch.startTime) : current.startTime;
    const nextInterval = "minIntervalHours" in patch ? Math.round(patch.minIntervalHours!) : current.minIntervalHours;
    const scheduleChanged = nextInterval !== current.minIntervalHours || nextStart !== current.startTime;
    const next: DreamSettings = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      minIntervalHours: nextInterval,
      startTime: nextStart,
      minIdleMinutes: "minIdleMinutes" in patch ? patch.minIdleMinutes! : current.minIdleMinutes,
      minNewSessions: "minNewSessions" in patch ? patch.minNewSessions! : current.minNewSessions,
      scheduleUpdatedAt: scheduleChanged
        ? new Date(this.nowFn()).toISOString()
        : (current.scheduleUpdatedAt ?? new Date(this.startedAtMs).toISOString()),
      devices: patch.devices ? { ...current.devices, ...patch.devices } : current.devices,
    };
    this.deps.store.setMeta(SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  nextScheduledAt(): string | null {
    const settings = this.settings();
    if (!settings.enabled) return null;
    const wm = this.watermark();
    const lastMs = wm.lastCompletedAt ? Date.parse(wm.lastCompletedAt) : NaN;
    const updatedMs = settings.scheduleUpdatedAt ? Date.parse(settings.scheduleUpdatedAt) : this.startedAtMs;
    const scheduleUpdatedMs = Number.isFinite(updatedMs) ? updatedMs : this.startedAtMs;
    const intervalMs = Math.max(1, settings.minIntervalHours) * 3600_000;

    if (!settings.startTime) {
      return new Date(Number.isFinite(lastMs) ? lastMs + intervalMs : scheduleUpdatedMs).toISOString();
    }

    const match = START_TIME_RE.exec(settings.startTime);
    if (!match) return null;
    const anchor = new Date(scheduleUpdatedMs);
    anchor.setHours(Number(match[1]), Number(match[2]), 0, 0);
    const anchorMs = anchor.getTime();
    const hasRunAfterSchedule = Number.isFinite(lastMs) && lastMs >= scheduleUpdatedMs;
    const minBarrier = hasRunAfterSchedule
      ? lastMs + Math.max(intervalMs * 0.5, 60_000)
      : scheduleUpdatedMs;
    const k = Math.ceil((minBarrier - anchorMs) / intervalMs);
    return new Date(anchorMs + k * intervalMs).toISOString();
  }

  isDeviceAllowed(workerId: string): boolean {
    const override = this.settings().devices[workerId]?.allowDream;
    if (override !== undefined) return override;
    const opts = this.deps.devices.options(workerId);
    if (opts && opts.allowProfile === false) return false;
    return true;
  }

  watermark(): DreamWatermark {
    const stored = parseJson<Partial<DreamWatermark>>(this.deps.store.getMeta(WATERMARK_KEY));
    return {
      ...EMPTY_WATERMARK,
      ...stored,
      seenSessions: { ...stored?.seenSessions },
      seenTaskUpdatedAt: { ...stored?.seenTaskUpdatedAt },
    };
  }

  private saveWatermark(wm: DreamWatermark): void {
    this.deps.store.setMeta(WATERMARK_KEY, JSON.stringify(wm));
  }

  isRunning(): boolean {
    return this.activeRun !== null;
  }

  currentRun(): DreamRunRecord | null {
    return this.activeRunId ? this.getRun(this.activeRunId) : null;
  }

  waitForActive(): Promise<DreamRunRecord | null> {
    return this.activeRun ?? Promise.resolve(null);
  }

  listRuns(limit = 20): DreamRunRecord[] {
    const rows = this.db.prepare("SELECT * FROM dream_runs ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map(row => this.rowToRecord(row));
  }

  getRun(runId: string): DreamRunRecord | null {
    const row = this.db.prepare("SELECT * FROM dream_runs WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  private rowToRecord(row: Record<string, unknown>): DreamRunRecord {
    const status = String(row.status) as DreamRunRecord["status"];
    return {
      runId: String(row.run_id),
      trigger: String(row.trigger) as "auto" | "manual",
      status,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at == null ? null : String(row.finished_at),
      summary: row.summary == null ? null : String(row.summary),
      stats: parseJson<DreamRunStats>(row.stats == null ? null : String(row.stats)),
      error: row.error == null ? null : String(row.error),
      rolledBackAt: row.rolled_back_at == null ? null : String(row.rolled_back_at),
      canRollback: status === "completed" && row.before_snapshot != null,
    };
  }

  readMemoryForPrompt(): string | null {
    return this.memoryStore.readMemoryForPrompt();
  }

  /** Count new/updated edge sessions and main dialogue items since watermark. */
  pendingSignals(): { newSessions: number; newDialogue: number; newTasks: number } {
    const wm = this.watermark();
    const devices = this.deps.store.catalog().devices;
    let newSessions = 0;
    for (const dev of devices) {
      if (!this.isDeviceAllowed(dev.workerId)) continue;
      for (const state of this.deps.sessionIndex.syncStates(dev.workerId)) {
        for (const entry of this.deps.sessionIndex.list(dev.workerId, state.workspace)) {
          const key = `${dev.workerId}::${state.workspace}::${entry.sessionId}`;
          if (wm.seenSessions[key] !== entry.updatedAt) newSessions++;
        }
      }
    }
    const latestSeqRow = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM console_dialogue WHERE task_id = '' AND sequence > ?",
    ).get(wm.lastDialogueSeq) as { cnt: number };
    let newTasks = 0;
    for (const task of this.deps.store.listRootTasks()) {
      if (wm.seenTaskUpdatedAt[task.taskId] !== task.updatedAt) newTasks++;
    }
    return { newSessions, newDialogue: Number(latestSeqRow.cnt ?? 0), newTasks };
  }

  async maybeAutoDream(): Promise<DreamRunRecord | null> {
    if (this.disposed || this.activeRun || this.deps.pi.busy) return null;
    const settings = this.settings();
    if (!settings.enabled) return null;
    const nowMs = this.nowFn();
    if (nowMs - this.lastActivityMs < settings.minIdleMinutes * 60_000) return null;
    const nextAt = this.nextScheduledAt();
    if (!nextAt) return null;
    const nextMs = Date.parse(nextAt);
    if (Number.isFinite(nextMs) && nowMs < nextMs) return null;
    const signals = this.pendingSignals();
    const enoughSessions = signals.newSessions >= settings.minNewSessions;
    const enoughDialogue = signals.newDialogue >= AUTO_DIALOGUE_FALLBACK_COUNT &&
      (signals.newSessions > 0 || signals.newTasks > 0);
    if (!enoughSessions && !enoughDialogue) return null;
    return this.startRun("auto", `idle sweep (${signals.newSessions} edge sessions, ${signals.newDialogue} dialogue, ${signals.newTasks} tasks)`);
  }

  startRun(trigger: "auto" | "manual", reason?: string): Promise<DreamRunRecord> {
    if (this.disposed) throw new Error("dream manager is disposed");
    if (this.activeRun) {
      const err = new Error("a dream cycle is already running");
      (err as Error & { status?: number }).status = 409;
      throw err;
    }
    const runPromise = this.executeRun(trigger, reason).finally(() => {
      this.activeRun = null;
      this.activeRunId = null;
      this.activeSession = null;
    });
    this.activeRun = runPromise;
    return runPromise;
  }

  private collectCurrentWatermark(): DreamWatermark {
    const seenSessions: Record<string, string> = {};
    for (const dev of this.deps.store.catalog().devices) {
      if (!this.isDeviceAllowed(dev.workerId)) continue;
      for (const state of this.deps.sessionIndex.syncStates(dev.workerId)) {
        for (const entry of this.deps.sessionIndex.list(dev.workerId, state.workspace)) {
          seenSessions[`${dev.workerId}::${state.workspace}::${entry.sessionId}`] = entry.updatedAt;
        }
      }
    }
    const seqRow = this.db.prepare(
      "SELECT MAX(sequence) AS seq FROM console_dialogue WHERE task_id = ''",
    ).get() as { seq: number | null };
    const seenTaskUpdatedAt: Record<string, string> = {};
    for (const task of this.deps.store.listRootTasks()) {
      seenTaskUpdatedAt[task.taskId] = task.updatedAt;
    }
    const reportRow = this.db.prepare("SELECT MAX(received_at) AS latest FROM reports").get() as { latest: string | null };
    return {
      lastCompletedAt: new Date(this.nowFn()).toISOString(),
      lastDialogueSeq: seqRow.seq ?? 0,
      seenSessions,
      seenTaskUpdatedAt,
      seenReportAt: reportRow.latest ?? null,
    };
  }

  private async executeRun(trigger: "auto" | "manual", reason?: string): Promise<DreamRunRecord> {
    const runId = randomUUID();
    const startedMs = this.nowFn();
    const startedAt = new Date(startedMs).toISOString();
    const clock = localClock(startedMs);
    const settings = this.settings();
    const wm = this.watermark();

    this.activeRunId = runId;
    this.db.prepare(`
      INSERT INTO dream_runs(run_id, trigger, status, started_at) VALUES(?, ?, 'running', ?)
    `).run(runId, trigger, startedAt);

    const beforeSnapshot: DreamSnapshot = {
      memory: { index: null, topics: {} },
      projectSummaries: {},
    };
    let memoryTouched = false;
    const stats: DreamRunStats = {
      inspectedSessions: 0,
      updatedIndex: false,
      updatedTopics: [],
      updatedProjects: [],
      updatedDevices: [],
      highlights: [],
    };
    let finishSummary: string | null = null;

    const toolCtx: DreamToolContext = {
      store: this.deps.store,
      devices: this.deps.devices,
      sessionIndex: this.deps.sessionIndex,
      memoryStore: this.memoryStore,
      settings,
      watermark: wm,
      queryContext: this.deps.queryContext,
      listFiles: this.deps.listFiles,
      readFile: this.deps.readFile,
      summaryBusy: this.deps.summaryBusy,
      workerOnline: this.deps.workerOnline,
      isAllowed: workerId => this.isDeviceAllowed(workerId),
      recordMemoryTouch: (extraSlugs = []) => {
        if (!memoryTouched) {
          beforeSnapshot.memory = this.memoryStore.snapshotFiles(extraSlugs);
          memoryTouched = true;
        } else {
          for (const slug of extraSlugs) {
            if (!(slug in beforeSnapshot.memory.topics)) {
              beforeSnapshot.memory.topics[slug] = this.memoryStore.readTopic(slug);
            }
          }
        }
      },
      recordProjectSummaryTouch: (workerId, workspace, previous) => {
        const key = JSON.stringify([workerId, workspace]);
        if (!beforeSnapshot.projectSummaries) beforeSnapshot.projectSummaries = {};
        if (!(key in beforeSnapshot.projectSummaries)) {
          beforeSnapshot.projectSummaries[key] = { workerId, workspace, previous };
        }
      },
      stats,
      get finishSummary() { return finishSummary; },
      setFinish: (summary, highlights) => {
        finishSummary = summary;
        if (highlights) stats.highlights = highlights;
      },
    };

    let session: SessionLike | null = null;
    try {
      const extraTools = buildDreamTools(toolCtx);
      session = await this.deps.pi.createIsolatedSession({
        role: "dream",
        systemPrompt: DREAM_SYSTEM_PROMPT,
        sessionDir: this.dreamSessionDir,
        extraTools,
      });
      if (!session) throw new Error("dream Pi runtime is unavailable");
      this.activeSession = session;

      const kickoff = buildDreamKickoffPrompt({
        nowIso: clock.now,
        todayDate: clock.todayDate,
        timeZone: clock.timeZone,
        trigger,
        reason,
        watermark: wm,
      });

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          session.prompt(kickoff),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              void session?.abort?.().catch(() => {});
              reject(new Error(`dream run timed out after ${this.runTimeoutMs}ms`));
            }, this.runTimeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (this.disposed) throw new Error("dream manager disposed during run");

      const assistantReply = session.getLastAssistantText?.()?.trim();
      const summary = finishSummary ?? (assistantReply || "已完成一次后台记忆整理。");
      const touchedProjects = beforeSnapshot.projectSummaries ?? {};
      const hasChanges = memoryTouched || Object.keys(touchedProjects).length > 0;

      const finishedAt = new Date(this.nowFn()).toISOString();
      this.db.prepare(`
        UPDATE dream_runs
        SET status = 'completed', finished_at = ?, summary = ?, stats = ?, before_snapshot = ?
        WHERE run_id = ?
      `).run(
        finishedAt,
        summary,
        JSON.stringify(stats),
        hasChanges ? JSON.stringify(beforeSnapshot) : null,
        runId,
      );
      this.saveWatermark(this.collectCurrentWatermark());
      this.memoryStore.appendDiary({
        runId,
        timestamp: finishedAt,
        trigger,
        summary,
        highlights: stats.highlights,
      });
      return this.getRun(runId)!;
    } catch (error) {
      const finishedAt = new Date(this.nowFn()).toISOString();
      const message = errorMessage(error);
      this.db.prepare(`
        UPDATE dream_runs SET status = 'failed', finished_at = ?, error = ? WHERE run_id = ?
      `).run(finishedAt, message.slice(0, 1000), runId);
      throw error;
    } finally {
      this.activeSession = null;
      if (session) {
        try {
          session.dispose();
        } catch {
          // ignore
        }
      }
    }
  }

  rollback(runId: string): DreamRunRecord {
    const row = this.db.prepare("SELECT * FROM dream_runs WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    if (!row) {
      const err = new Error(`unknown dream run ${runId}`);
      (err as Error & { status?: number }).status = 404;
      throw err;
    }
    if (String(row.status) !== "completed") {
      const err = new Error(`cannot rollback dream run in status '${row.status}'`);
      (err as Error & { status?: number }).status = 409;
      throw err;
    }
    const snapshot = parseJson<DreamSnapshot>(row.before_snapshot == null ? null : String(row.before_snapshot));
    if (!snapshot) {
      const err = new Error("dream run recorded no reversible changes");
      (err as Error & { status?: number }).status = 409;
      throw err;
    }

    this.memoryStore.restoreFiles(snapshot.memory);
    for (const projSnap of Object.values(snapshot.projectSummaries ?? {})) {
      this.deps.devices.restoreProjectSummarySnapshot(projSnap.workerId, projSnap.workspace, projSnap.previous);
    }

    const rolledBackAt = new Date(this.nowFn()).toISOString();
    this.db.prepare(`
      UPDATE dream_runs SET status = 'rolled_back', rolled_back_at = ? WHERE run_id = ?
    `).run(rolledBackAt, runId);
    this.memoryStore.appendDiary({
      runId,
      timestamp: rolledBackAt,
      trigger: "rollback",
      summary: `已回滚做梦批次 \`${runId}\`，恢复记忆文件与项目摘要快照。`,
    });
    return this.getRun(runId)!;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeSession?.abort) {
      await this.activeSession.abort().catch(() => {});
    }
    if (this.activeRun) {
      await this.activeRun.catch(() => {});
    }
  }
}

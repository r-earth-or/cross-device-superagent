import { Type } from "typebox";
import { sanitizeSecrets } from "../../shared/diagnostics.js";
import type { FsListing } from "../../shared/fs-list.js";
import type {
  ContextQuery,
  ContextResultBody,
  SessionListResult,
} from "../../protocol/worker-ws.js";
import type { CenterStore } from "../store.js";
import { SUMMARY_MAX_CHARS, SUMMARY_SOFT_CHARS, type DeviceRegistry, type ProjectSummary } from "../devices.js";
import { declaredWorkspaces, type SessionIndex } from "../sessions.js";
import {
  assertReadableDeclaredWorkspace,
  inspectListDir,
  inspectProjectDocs,
  inspectReadFile,
  inspectReadSession,
  inspectSearchFiles,
  inspectSessionOutline,
  workerSupportsIndexRead,
} from "../edge-inspect.js";
import type { ExtraToolSpec } from "../watcher.js";
import { DreamMemoryStore, type MemorySnapshot, validateTopicSlug } from "./memory-store.js";
import type { DreamWatermark } from "./prompt.js";

const PROJECT_FILE_READ_BYTES = 16 * 1024;
const PROJECT_LIST_MAX = 200;
const PROJECT_SEARCH_MAX = 50;

export interface DreamSettings {
  enabled: boolean;
  minIntervalHours: number;
  startTime: string | null;
  minIdleMinutes: number;
  minNewSessions: number;
  scheduleUpdatedAt?: string;
  devices: Record<string, { allowDream?: boolean }>;
}

export interface DreamProjectSummarySnapshot {
  workerId: string;
  workspace: string;
  previous: ProjectSummary | null;
}

export interface DreamRunStats {
  inspectedSessions: number;
  updatedIndex: boolean;
  updatedTopics: string[];
  updatedProjects: Array<{ workerId: string; workspace: string }>;
  updatedDevices: string[];
  highlights: string[];
}

export interface DreamSnapshot {
  memory: MemorySnapshot;
  projectSummaries?: Record<string, DreamProjectSummarySnapshot>;
}

export interface DreamToolContext {
  store: CenterStore;
  devices: DeviceRegistry;
  sessionIndex: SessionIndex;
  memoryStore: DreamMemoryStore;
  settings: DreamSettings;
  watermark: DreamWatermark;
  queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody>;
  listFiles?(workerId: string, dirPath: string, query?: string): Promise<FsListing>;
  readFile?(workerId: string, filePath: string, maxBytes: number): Promise<{ text: string; size: number; truncated: boolean }>;
  summaryBusy?(workerId: string, workspace: string): boolean;
  workerOnline(workerId: string): boolean;
  isAllowed(workerId: string): boolean;
  recordMemoryTouch(extraSlugs?: string[]): void;
  recordProjectSummaryTouch(workerId: string, workspace: string, previous: ProjectSummary | null): void;
  stats: DreamRunStats;
  finishSummary: string | null;
  setFinish(summary: string, highlights?: string[]): void;
}

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  details: { ok: true },
  isError: false,
});

const fail = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  details: { ok: false },
  isError: true,
});

function sessionKey(workerId: string, workspace: string, sessionId: string): string {
  return `${workerId}::${workspace}::${sessionId}`;
}

function boundSessionRefs(store: CenterStore): Set<string> {
  const rows = store.db.prepare("SELECT DISTINCT harness_session_ref AS ref FROM bindings").all() as Array<{ ref: string }>;
  return new Set(rows.map(row => String(row.ref)));
}

function nativeFollowupRefs(store: CenterStore): Set<string> {
  const rows = store.db.prepare(
    "SELECT DISTINCT harness_session_ref AS ref FROM reports WHERE kind IN ('user_change', 'session_brief')",
  ).all() as Array<{ ref: string }>;
  return new Set(rows.map(row => String(row.ref)));
}

export function buildDreamTools(ctx: DreamToolContext): ExtraToolSpec[] {
  const readMemory: ExtraToolSpec = {
    name: "dream_read_memory",
    label: "Read current Dream memory files",
    description: "Phase 1 orientation: read MEMORY.md, list topics, read a specific topic slug, or read DREAMS.md.",
    parameters: Type.Object({
      target: Type.Union([
        Type.Literal("overview"),
        Type.Literal("index"),
        Type.Literal("topic"),
        Type.Literal("diary"),
      ]),
      slug: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    }, { additionalProperties: false }),
    execute(_id, params) {
      try {
        const target = String(params.target);
        if (target === "overview") {
          const index = ctx.memoryStore.readIndex();
          const topics = ctx.memoryStore.listTopics();
          const diary = ctx.memoryStore.readDiary();
          return ok({
            index: index ?? null,
            indexLines: index ? index.trimEnd().split("\n").length : 0,
            topics,
            recentDiary: diary ? diary.split(/\n(?=## )/).slice(0, 5).join("\n") : null,
          });
        }
        if (target === "index") {
          return ok({ index: ctx.memoryStore.readIndex() });
        }
        if (target === "diary") {
          return ok({ diary: ctx.memoryStore.readDiary() });
        }
        if (!params.slug || typeof params.slug !== "string") {
          return fail("slug is required when target is 'topic'");
        }
        const slug = validateTopicSlug(params.slug);
        return ok({ slug, content: ctx.memoryStore.readTopic(slug) });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const readMainContext: ExtraToolSpec = {
    name: "dream_read_main_context",
    label: "Read main agent dialogue and inbox events",
    description: "Phase 2 signal gathering: read recent main Superagent conversation entries and router inbox events, highlighting items newer than watermark.lastDialogueSeq.",
    parameters: Type.Object({
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      afterSeq: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    execute(_id, params) {
      const limit = typeof params.limit === "number" ? params.limit : 60;
      const after = typeof params.afterSeq === "number" ? params.afterSeq : undefined;
      const history = ctx.store.consoleHistory({ limit, ...(after !== undefined && { after }) });
      const messages = history.messages.map(msg => ({
        sequence: msg.sequence,
        role: msg.role,
        kind: msg.kind,
        source: msg.source,
        createdAt: msg.createdAt,
        isNewSinceDream: msg.sequence > ctx.watermark.lastDialogueSeq,
        text: sanitizeSecrets(msg.text.slice(0, 2000)),
      }));
      const events = ctx.store.routerEventsSince(30).map(ev => ({
        id: ev.id,
        kind: ev.kind,
        createdAt: ev.createdAt,
        processedAt: ev.processedAt,
        body: ev.body,
      }));
      return ok({
        lastDialogueSeq: ctx.watermark.lastDialogueSeq,
        latestSeq: messages.at(-1)?.sequence ?? ctx.watermark.lastDialogueSeq,
        messages,
        recentRouterEvents: events,
      });
    },
  };

  const readWatcherContext: ExtraToolSpec = {
    name: "dream_read_watcher_context",
    label: "Read watcher task graphs, dispatches, and native reports",
    description: "Phase 2 signal gathering: list recent root tasks with watcher status, or inspect one task's full coordination graph, step evidence, dispatches, bindings, and user_change/session_brief native reports.",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }, { additionalProperties: false }),
    execute(_id, params) {
      if (!params.taskId) {
        const limit = typeof params.limit === "number" ? params.limit : 25;
        const tasks = ctx.store.listRootTasks().slice(0, limit).map(task => {
          const ids = [task.taskId, ...ctx.store.childTaskIds(task.taskId)];
          const reports = ids.flatMap(id => ctx.store.reportsForTask(id));
          const prevUpdated = ctx.watermark.seenTaskUpdatedAt[task.taskId];
          return {
            taskId: task.taskId,
            title: task.text.split("\n")[0].slice(0, 160),
            status: task.status,
            summary: task.summary ? sanitizeSecrets(task.summary.slice(0, 600)) : null,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            archivedAt: task.archivedAt,
            isNewOrUpdated: !prevUpdated || prevUpdated !== task.updatedAt,
            reportCount: reports.length,
            hasNativeFollowup: reports.some(r => r.kind === "user_change" || r.kind === "session_brief"),
          };
        });
        return ok({ tasks });
      }
      const taskId = String(params.taskId);
      const task = ctx.store.getTask(taskId);
      if (!task) return fail(`unknown task ${taskId}`);
      const graphRaw = ctx.store.readCoordination(taskId);
      let graphSummary: unknown = null;
      if (graphRaw) {
        try {
          const parsed = JSON.parse(graphRaw) as {
            steps?: Array<{ id: string; goal: string; workerId: string; pluginId: string; cancelled: boolean; held: boolean; evidence?: string }>;
            waiting?: unknown;
            finished?: unknown;
            cancelled?: unknown;
          };
          graphSummary = {
            waiting: parsed.waiting ?? null,
            finished: parsed.finished ?? null,
            cancelled: parsed.cancelled ?? null,
            steps: (parsed.steps ?? []).map(step => ({
              id: step.id,
              goal: sanitizeSecrets(step.goal),
              workerId: step.workerId,
              pluginId: step.pluginId,
              cancelled: step.cancelled,
              held: step.held,
              evidence: step.evidence ? sanitizeSecrets(step.evidence.slice(0, 800)) : undefined,
            })),
          };
        } catch {
          graphSummary = null;
        }
      }
      const ids = [taskId, ...ctx.store.childTaskIds(taskId)];
      const dispatches = ids.flatMap(id => ctx.store.dispatchesForTask(id)).map(d => ({
        dispatchId: d.dispatchId,
        workerId: d.workerId,
        pluginId: d.pluginId,
        goal: sanitizeSecrets(d.goal.slice(0, 400)),
        workspace: d.brief?.workspace ?? null,
        status: d.status,
        resultSummary: d.resultSummary ? sanitizeSecrets(d.resultSummary.slice(0, 800)) : null,
        createdAt: d.createdAt,
        finishedAt: d.finishedAt,
      }));
      const bindings = ids.flatMap(id => ctx.store.bindingsForTask(id));
      const reports = ids.flatMap(id => ctx.store.reportsForTask(id)).map(r => ({
        reportId: r.reportId,
        kind: r.kind,
        harnessSessionRef: r.harnessSessionRef,
        receivedAt: r.receivedAt,
        deliveryState: r.deliveryState,
        body: sanitizeSecrets(JSON.stringify(r.body).slice(0, 1200)),
      }));
      return ok({
        task: {
          taskId: task.taskId,
          text: sanitizeSecrets(task.text.slice(0, 1500)),
          status: task.status,
          summary: task.summary ? sanitizeSecrets(task.summary.slice(0, 1000)) : null,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        },
        graph: graphSummary,
        dispatches,
        bindings,
        reports,
      });
    },
  };

  const listDeviceActivity: ExtraToolSpec = {
    name: "dream_list_device_activity",
    label: "List device states, project summaries, and edge harness sessions",
    description: "Phase 2 signal gathering: list dream-allowed devices, read-only user notes, per-project routing summaries, multi-harness declarations, and edge sessions categorized by pluginId, isNewOrUpdated, bypassedCenter (user sent directly to edge harness), and hasNativeFollowup.",
    parameters: Type.Object({
      workerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      refreshLive: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const boundRefs = boundSessionRefs(ctx.store);
      const followupRefs = nativeFollowupRefs(ctx.store);
      const catalog = ctx.store.catalog().devices.filter(d => !params.workerId || d.workerId === params.workerId);
      const out = [];
      for (const device of catalog) {
        if (!ctx.isAllowed(device.workerId)) {
          out.push({
            workerId: device.workerId,
            hostname: device.hostname,
            ...(device.displayName && { displayName: device.displayName }),
            dreamAllowed: false,
          });
          continue;
        }
        const online = ctx.workerOnline(device.workerId) || device.online;
        const enabledPlugins = device.plugins.filter(p => !p.disabled);
        const workspaceMeta = new Map<string, { harnesses: string[]; displayName?: string }>();
        for (const plugin of enabledPlugins) {
          for (const c of plugin.contexts ?? []) {
            if (!c.readable) continue;
            const info = workspaceMeta.get(c.path) ?? { harnesses: [] };
            if (!info.harnesses.includes(plugin.id)) info.harnesses.push(plugin.id);
            if (!info.displayName && c.displayName) info.displayName = c.displayName;
            workspaceMeta.set(c.path, info);
          }
        }
        const summaries = ctx.devices.projectSummaries(device.workerId);
        const workspaceEntries = [];
        for (const [workspace, meta] of workspaceMeta) {
          let sessions = ctx.sessionIndex.list(device.workerId, workspace);
          if ((params.refreshLive || sessions.length === 0) && online) {
            try {
              const res = await ctx.queryContext(device.workerId, { kind: "list_sessions", workspace });
              if ("sessions" in res) {
                sessions = (res as SessionListResult).sessions;
                ctx.sessionIndex.recordList(device.workerId, workspace, sessions);
              }
            } catch {
              // Fall back to persisted session_index when live query fails.
            }
          }
          sessions = sessions.filter(entry => meta.harnesses.includes(entry.pluginId));
          workspaceEntries.push({
            workspace,
            ...(meta.displayName && { displayName: meta.displayName }),
            harnesses: meta.harnesses,
            summary: summaries.get(workspace) ?? null,
            summaryBusy: ctx.summaryBusy?.(device.workerId, workspace) ?? false,
            sessionCount: sessions.length,
            sessions: sessions.slice(0, 20).map(entry => {
              const key = sessionKey(device.workerId, workspace, entry.sessionId);
              const prevUpdated = ctx.watermark.seenSessions[key];
              const bypassedCenter = !boundRefs.has(entry.sessionId);
              return {
                sessionId: entry.sessionId,
                ...(entry.pluginId && { pluginId: entry.pluginId }),
                title: entry.title,
                updatedAt: entry.updatedAt,
                sizeBytes: entry.sizeBytes,
                resumable: entry.resumable,
                isNewOrUpdated: !prevUpdated || prevUpdated !== entry.updatedAt,
                bypassedCenter,
                hasNativeFollowup: followupRefs.has(entry.sessionId),
              };
            }),
          });
        }
        out.push({
          workerId: device.workerId,
          hostname: device.hostname,
          ...(device.displayName && { displayName: device.displayName }),
          online,
          dreamAllowed: true,
          userNote: ctx.devices.note(device.workerId),
          userNoteReadOnly: true,
          plugins: enabledPlugins.map(p => ({ id: p.id, capabilities: p.capabilities })),
          workspaces: workspaceEntries,
        });
      }
      return ok({ devices: out });
    },
  };

  const inspectEdgeSession: ExtraToolSpec = {
    name: "dream_inspect_edge_session",
    label: "Read edge harness session or project files",
    description: "Phase 2 signal gathering: read-only inspection of an online, dream-allowed edge device to see user instructions sent directly to a native harness or inspect project files (mode='outline'|'excerpt'|'project_docs'|'list_dir'|'search_files'|'read_file').",
    parameters: Type.Object({
      workerId: Type.String({ minLength: 1, maxLength: 128 }),
      workspace: Type.String({ minLength: 1, maxLength: 4096 }),
      mode: Type.Union([
        Type.Literal("outline"),
        Type.Literal("excerpt"),
        Type.Literal("project_docs"),
        Type.Literal("list_dir"),
        Type.Literal("search_files"),
        Type.Literal("read_file"),
      ]),
      sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      pluginId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      path: Type.Optional(Type.String({ maxLength: 1024 })),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      limitBytes: Type.Optional(Type.Integer({ minimum: 512, maximum: PROJECT_FILE_READ_BYTES })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const workerId = String(params.workerId);
      const workspace = String(params.workspace);
      const mode = String(params.mode);
      if (!ctx.isAllowed(workerId)) return fail(`dreaming is disabled for device ${workerId}`);
      if (!ctx.workerOnline(workerId)) return fail(`device ${workerId} is offline`);
      try {
        assertReadableDeclaredWorkspace(ctx.store, workerId, workspace);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      const rich = workerSupportsIndexRead(ctx.store, workerId);
      try {
        if (mode === "project_docs") {
          if (!rich) {
            return fail("worker does not declare index_read capability; use mode='list_dir', 'read_file', or 'excerpt' instead");
          }
          return ok(await inspectProjectDocs(ctx, workerId, workspace));
        }
        if (mode === "list_dir") {
          return ok(await inspectListDir(ctx, workerId, workspace, params.path, PROJECT_LIST_MAX));
        }
        if (mode === "search_files") {
          return ok(await inspectSearchFiles(ctx, workerId, workspace, String(params.query ?? ""), PROJECT_SEARCH_MAX));
        }
        if (mode === "read_file") {
          if (!params.path || typeof params.path !== "string" || !params.path.trim()) {
            return fail("path is required for mode 'read_file'");
          }
          const maxBytes = typeof params.limitBytes === "number" ? Math.min(params.limitBytes, PROJECT_FILE_READ_BYTES) : PROJECT_FILE_READ_BYTES;
          return ok(await inspectReadFile(ctx, workerId, workspace, params.path, maxBytes));
        }
        if (!params.sessionId || typeof params.sessionId !== "string") {
          return fail(`sessionId is required for mode '${mode}'`);
        }
        const sessionId = params.sessionId;
        const pluginId = typeof params.pluginId === "string" && params.pluginId.trim() ? params.pluginId.trim() : undefined;
        if (mode === "outline") {
          if (!rich) {
            return fail("worker does not declare index_read capability; use mode='excerpt' instead");
          }
          const o = await inspectSessionOutline(ctx, workerId, workspace, sessionId, pluginId);
          ctx.stats.inspectedSessions++;
          return ok({
            sessionId: o.sessionId,
            updatedAt: o.updatedAt,
            fromCenter: o.fromCenter,
            userTurns: o.userTurns,
            aiTitle: o.aiTitle,
            firstPrompt: o.firstPrompt ? sanitizeSecrets(o.firstPrompt) : null,
            recentPrompts: o.recentPrompts.map(p => sanitizeSecrets(p)),
            compactSummary: o.compactSummary ? sanitizeSecrets(o.compactSummary) : null,
            goal: o.goal ? { objective: sanitizeSecrets(o.goal.objective), status: o.goal.status } : null,
            forkedFromId: o.forkedFromId ?? null,
          });
        }
        const limitBytes = typeof params.limitBytes === "number" ? params.limitBytes : 8192;
        const read = await inspectReadSession(ctx, workerId, workspace, sessionId, limitBytes, pluginId);
        ctx.stats.inspectedSessions++;
        return ok(read);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const writeMemory: ExtraToolSpec = {
    name: "dream_write_memory",
    label: "Write MEMORY.md index or topic file",
    description: "Phase 4 consolidation output: write consolidated MEMORY.md (recommended ~200 lines) or write/delete a topic markdown file under memory/topics/<slug>.md.",
    parameters: Type.Object({
      target: Type.Union([Type.Literal("index"), Type.Literal("topic")]),
      content: Type.Optional(Type.String()),
      slug: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      delete: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    execute(_id, params) {
      try {
        const target = String(params.target);
        if (target === "index") {
          if (typeof params.content !== "string") return fail("content is required when target is 'index'");
          const result = ctx.memoryStore.writeIndex(params.content, () => ctx.recordMemoryTouch());
          ctx.stats.updatedIndex = true;
          return ok({ target: "index", ...result });
        }
        if (!params.slug || typeof params.slug !== "string") {
          return fail("slug is required when target is 'topic'");
        }
        const slug = validateTopicSlug(params.slug);
        if (params.delete === true) {
          const deleted = ctx.memoryStore.deleteTopic(slug, () => ctx.recordMemoryTouch([slug]));
          if (!ctx.stats.updatedTopics.includes(slug)) ctx.stats.updatedTopics.push(slug);
          return ok({ target: "topic", slug, deleted });
        }
        if (typeof params.content !== "string") return fail("content is required when writing a topic");
        const result = ctx.memoryStore.writeTopic(slug, params.content, () => ctx.recordMemoryTouch([slug]));
        if (!ctx.stats.updatedTopics.includes(slug)) ctx.stats.updatedTopics.push(slug);
        return ok({ target: "topic", slug, ...result });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const updateProjectSummary: ExtraToolSpec = {
    name: "dream_update_project_summary",
    label: "Update one project's routing summary",
    description: "Replace one project's routing summary on a dream-allowed device (one summary per project, shared across harnesses; written as the system prompt describes). Device notes are never touched.",
    parameters: Type.Object({
      workerId: Type.String({ minLength: 1, maxLength: 128 }),
      workspace: Type.String({ minLength: 1, maxLength: 4096 }),
      text: Type.String({ minLength: 1 }),
    }, { additionalProperties: false }),
    execute(_id, params) {
      const workerId = String(params.workerId);
      const workspace = String(params.workspace);
      if (!ctx.isAllowed(workerId)) return fail(`dreaming is disabled for device ${workerId}`);
      if (!ctx.store.getWorker(workerId)) return fail(`unknown device ${workerId}`);
      const isDeclared = declaredWorkspaces(ctx.store, workerId).includes(workspace);
      const hasExisting = ctx.devices.projectSummary(workerId, workspace) !== null;
      if (!isDeclared && !hasExisting) {
        return fail(`workspace ${workspace} is not declared by device ${workerId}`);
      }
      if (ctx.summaryBusy?.(workerId, workspace)) {
        return fail(`a project summary build is currently running for ${workspace}; skip updating it now`);
      }
      const cleaned = sanitizeSecrets(String(params.text).trim());
      if (!cleaned) return fail("project summary text is empty");
      const previous = ctx.devices.applyDreamProjectSummary(workerId, workspace, cleaned);
      ctx.recordProjectSummaryTouch(workerId, workspace, previous);
      if (!ctx.stats.updatedProjects.some(p => p.workerId === workerId && p.workspace === workspace)) {
        ctx.stats.updatedProjects.push({ workerId, workspace });
      }
      if (!ctx.stats.updatedDevices.includes(workerId)) ctx.stats.updatedDevices.push(workerId);
      const chars = Array.from(cleaned).length;
      const warning = chars > SUMMARY_MAX_CHARS
        ? `Project summary truncated from ${chars} to ${SUMMARY_MAX_CHARS} chars.`
        : chars > SUMMARY_SOFT_CHARS
        ? `Project summary is ${chars} chars (soft guideline: ${SUMMARY_SOFT_CHARS} chars).`
        : undefined;
      return ok({ workerId, workspace, updated: true, chars: Math.min(chars, SUMMARY_MAX_CHARS), ...(warning && { warning }) });
    },
  };

  const finishDream: ExtraToolSpec = {
    name: "dream_finish",
    label: "Finish the Dream consolidation run",
    description: "Mark the current Dream cycle complete with a concise summary and highlights.",
    parameters: Type.Object({
      summary: Type.String({ minLength: 1 }),
      highlights: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    }, { additionalProperties: false }),
    execute(_id, params) {
      const summary = sanitizeSecrets(String(params.summary).trim());
      const highlights = Array.isArray(params.highlights)
        ? params.highlights.map(item => sanitizeSecrets(String(item).trim())).filter(Boolean)
        : undefined;
      ctx.setFinish(summary, highlights);
      return ok({ finished: true });
    },
  };

  return [
    readMemory,
    readMainContext,
    readWatcherContext,
    listDeviceActivity,
    inspectEdgeSession,
    writeMemory,
    updateProjectSummary,
    finishDream,
  ];
}

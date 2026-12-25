import { randomUUID } from "node:crypto";
import type { CenterStore } from "./store.js";
import type { ContextQuery, ContextResultBody, SessionDigest, SessionListResult } from "../protocol/worker-ws.js";
import { SESSION_DIGEST_MAX_WORKSPACES } from "../protocol/worker-ws.js";
import type { z } from "zod";
import type { pluginContextSchema } from "../protocol/index.js";

import { sessionListDigest } from "../shared/session-digest.js";

type PluginContext = z.infer<typeof pluginContextSchema>;
const MAX_CONTEXTS = SESSION_DIGEST_MAX_WORKSPACES;
import { errorMessage, logError } from "../shared/diagnostics.js";
import type { DeviceRegistry } from "./devices.js";

/**
 * Session sync.
 *
 * - Every 15 minutes (and on registering) a worker re-discovers its projects
 *   and reports one digest per workspace. With auto sync on, the center
 *   adopts the worker's current workspace list and fetches the session list
 *   only for workspaces whose digest changed. Lists are persisted, so the
 *   session browser and routing still see them while the device is offline.
 * - "Sync now" asks the worker for an immediate digest and fetches every
 *   workspace, whatever the auto-sync switch says.
 * - Summaries for new projects (a switch under auto sync): after a sync,
 *   projects without a project summary get one. Refreshing summaries of
 *   projects that merely changed is left to the "dreaming" feature.
 */

export interface SyncSettings {
  /** Act on the worker's periodic digests. */
  autoSync: boolean;
  /** After a sync, summarize projects that have no project summary yet (needs autoSync). */
  indexNewProjects: boolean;
}

export interface WorkspaceSync {
  workspace: string;
  hash: string;
  count: number;
  syncedAt: string;
}

export interface SyncOutcome {
  workspace: string;
  ok: boolean;
  error?: string;
  added: number;
  removed: number;
  count: number;
}

export interface DeviceSyncOutcome {
  workerId: string;
  syncedAt: string;
  trigger: "auto" | "manual";
  workspaces: SyncOutcome[];
  /** Projects the worker declared for the first time in this sync. */
  newProjects: string[];
  /** Projects queued for a project summary after this sync. */
  indexing: string[];
}

const settingsKey = (workerId: string) => `device.sessionSync.settings.${workerId}`;
const lastSyncKey = (workerId: string) => `device.sessionSync.last.${workerId}`;
const SYNC_REPLY_TIMEOUT_MS = 20_000;

export class SessionIndex {
  constructor(private readonly store: CenterStore) {}

  private get db() { return this.store.db; }

  syncState(workerId: string, workspace: string): WorkspaceSync | null {
    const row = this.db.prepare("SELECT * FROM session_sync WHERE worker_id = ? AND workspace = ?")
      .get(workerId, workspace) as Record<string, unknown> | undefined;
    return row ? { workspace, hash: String(row.hash), count: Number(row.count), syncedAt: String(row.synced_at) } : null;
  }

  syncStates(workerId: string): WorkspaceSync[] {
    const rows = this.db.prepare("SELECT * FROM session_sync WHERE worker_id = ? ORDER BY workspace").all(workerId) as Record<string, unknown>[];
    return rows.map(row => ({ workspace: String(row.workspace), hash: String(row.hash), count: Number(row.count), syncedAt: String(row.synced_at) }));
  }

  /** Replace one workspace's stored list with a freshly fetched one. */
  recordList(workerId: string, workspace: string, sessions: SessionListResult["sessions"]): Omit<SyncOutcome, "ok"> {
    const syncedAt = new Date().toISOString();
    return this.store.transaction(() => {
      const before = new Set(
        (this.db.prepare("SELECT plugin_id, session_id FROM session_index WHERE worker_id = ? AND workspace = ?")
          .all(workerId, workspace) as Array<{ plugin_id: string; session_id: string }>)
          .map(row => `${row.plugin_id}\n${row.session_id}`),
      );
      const upsert = this.db.prepare(`
        INSERT INTO session_index(worker_id, workspace, plugin_id, session_id, title, updated_at, size_bytes, resumable, first_seen_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(worker_id, workspace, plugin_id, session_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at,
          size_bytes = excluded.size_bytes, resumable = excluded.resumable`);
      let added = 0;
      for (const entry of sessions) {
        const { pluginId } = entry;
        if (!before.delete(`${pluginId}\n${entry.sessionId}`)) added++;
        upsert.run(workerId, workspace, pluginId, entry.sessionId, entry.title, entry.updatedAt, entry.sizeBytes, entry.resumable ? 1 : 0, syncedAt);
      }
      const drop = this.db.prepare("DELETE FROM session_index WHERE worker_id = ? AND workspace = ? AND plugin_id = ? AND session_id = ?");
      for (const gone of before) {
        const [pluginId, sessionId] = gone.split("\n");
        drop.run(workerId, workspace, pluginId!, sessionId!);
      }
      this.db.prepare(`INSERT INTO session_sync(worker_id, workspace, hash, count, synced_at) VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(worker_id, workspace) DO UPDATE SET hash = excluded.hash, count = excluded.count, synced_at = excluded.synced_at`)
        .run(workerId, workspace, sessionListDigest(sessions), sessions.length, syncedAt);
      return { workspace, added, removed: before.size, count: sessions.length };
    });
  }

  /** Session ownership is independent of timestamps and workspace authorization. */
  sessionWorkspaces(workerId: string): Map<string, Set<string>> {
    const rows = this.db.prepare("SELECT DISTINCT plugin_id, workspace FROM session_index WHERE worker_id = ?")
      .all(workerId) as Array<{ plugin_id: string; workspace: string }>;
    const result = new Map<string, Set<string>>();
    for (const { plugin_id, workspace } of rows) {
      const paths = result.get(plugin_id) ?? new Set<string>();
      paths.add(workspace);
      result.set(plugin_id, paths);
    }
    return result;
  }

  /** Each synced project's most recent session time. */
  lastActivity(workerId: string): Map<string, string> {
    const rows = this.db.prepare("SELECT workspace, MAX(updated_at) AS at FROM session_index WHERE worker_id = ? AND updated_at <> 'unknown' GROUP BY workspace")
      .all(workerId) as Array<{ workspace: string; at: string }>;
    return new Map(rows.map(row => [String(row.workspace), String(row.at)]));
  }

  /** The stored list of one workspace, newest first. */
  list(workerId: string, workspace: string): SessionListResult["sessions"] {
    const rows = this.db.prepare(`SELECT * FROM session_index WHERE worker_id = ? AND workspace = ? ORDER BY NULLIF(updated_at, 'unknown') DESC`)
      .all(workerId, workspace) as Record<string, unknown>[];
    return rows.map(row => ({
      sessionId: String(row.session_id),
      updatedAt: String(row.updated_at),
      sizeBytes: Number(row.size_bytes),
      title: row.title == null ? null : String(row.title),
      resumable: Number(row.resumable) === 1,
      pluginId: String(row.plugin_id),
    }));
  }

  /** Per synced workspace: session count and the latest titles, for routing level two. */
  workspaceDigest(workerId: string, recent = 3): Array<{ workspace: string; sessions: number; syncedAt: string; recentTitles: string[] }> {
    return this.syncStates(workerId).map(state => ({
      workspace: state.workspace,
      sessions: state.count,
      syncedAt: state.syncedAt,
      recentTitles: this.list(workerId, state.workspace).map(entry => entry.title).filter((title): title is string => !!title).slice(0, recent),
    }));
  }
}

export interface SessionSyncDeps {
  index: SessionIndex;
  store: CenterStore;
  devices: DeviceRegistry;
  queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody>;
  /** Send `sync_sessions`. */
  requestDigest(workerId: string, requestId: string): "sent" | "offline";
  /** Tell the worker whether to report periodically (no-op for offline workers). */
  pushConfig(workerId: string, enabled: boolean): void;
  /** Queue project summary builds; returns the projects queued. */
  requestSummaries(workerId: string, workspaces: string[]): string[];
  onChange(): void;
  replyTimeoutMs?: number;
}

/** Workspaces a worker declares through an enabled, context-capable plugin. */
export function declaredWorkspaces(store: CenterStore, workerId: string): string[] {
  const worker = store.getWorker(workerId);
  if (!worker) return [];
  return [...new Set(worker.plugins
    .filter(plugin => plugin.capabilities.includes("context") && !store.isPluginDisabled(workerId, plugin.id))
    .flatMap(plugin => (plugin.contexts ?? []).filter(context => context.readable).map(context => context.path)))];
}

/**
 * Adopt the workspace lists a digest reports as the worker's declaration
 * (projects the harness learned about since registering). Each plugin keeps
 * its own list. Returns the workspaces that are new to the device.
 */
function adoptWorkspaces(store: CenterStore, workerId: string, digest: SessionDigest): string[] {
  const perPlugin = new Map(digest.plugins.map(entry => [entry.id, entry.workspaces]));
  const worker = store.getWorker(workerId);
  if (!worker) return [];
  const before = new Set(declaredWorkspaces(store, workerId));
  let changed = false;
  const plugins = worker.plugins.map(plugin => {
    if (!plugin.capabilities.includes("context")) return plugin;
    // A plugin missing from the digest keeps what it declared.
    const reported = perPlugin.get(plugin.id);
    if (!reported) return plugin;
    const workspaces = [...new Set(reported)].slice(0, MAX_CONTEXTS);
    const known = new Map((plugin.contexts ?? []).map(context => [context.path, context]));
    const contexts: PluginContext[] = workspaces.map(path => known.get(path) ??
      { kind: "workspace", path, readable: true, resumable: plugin.capabilities.includes("resume"), writable: true });
    if (contexts.map(context => context.path).join("\n") !== (plugin.contexts ?? []).map(context => context.path).join("\n")) changed = true;
    return { ...plugin, contexts };
  });
  if (changed) store.db.prepare("UPDATE workers SET plugins = ? WHERE worker_id = ?").run(JSON.stringify(plugins), workerId);
  return declaredWorkspaces(store, workerId).filter(path => !before.has(path));
}

export class SessionSync {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly waiters = new Map<string, { workerId: string; resolve(outcome: DeviceSyncOutcome): void }>();

  constructor(private readonly deps: SessionSyncDeps) {}

  settings(workerId: string): SyncSettings {
    const defaults: SyncSettings = { autoSync: true, indexNewProjects: !!this.deps.devices.options(workerId)?.allowProfile };
    try {
      const raw = this.deps.store.getMeta(settingsKey(workerId));
      return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
    } catch {
      return defaults;
    }
  }

  setSettings(workerId: string, patch: Partial<SyncSettings>): SyncSettings {
    const before = this.settings(workerId);
    const next = { ...before, ...patch };
    this.deps.store.setMeta(settingsKey(workerId), JSON.stringify(next));
    if (next.autoSync !== before.autoSync) this.deps.pushConfig(workerId, next.autoSync);
    return next;
  }

  /** A worker registered: hand it the device's auto-sync switch. */
  onRegistered(workerId: string): void {
    this.deps.pushConfig(workerId, this.settings(workerId).autoSync);
  }

  lastSync(workerId: string): { at: string; trigger: "auto" | "manual" } | null {
    try {
      const raw = this.deps.store.getMeta(lastSyncKey(workerId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  /**
   * A worker digest: periodic or the answer to "sync now". Workers stop
   * periodic reports when auto sync is off; one already in flight when the
   * switch flipped is dropped here.
   */
  onDigest(workerId: string, digest: SessionDigest): Promise<DeviceSyncOutcome | null> {
    const waiter = digest.requestId ? this.waiters.get(digest.requestId) : undefined;
    const manual = !!waiter && waiter.workerId === workerId;
    if (!manual && !this.settings(workerId).autoSync) return Promise.resolve(null);
    const outcome = this.serial(workerId, () => this.apply(workerId, digest, manual));
    if (manual) {
      this.waiters.delete(digest.requestId!);
      void outcome.then(result => waiter!.resolve(result), error => logError("session sync", error));
    }
    return outcome;
  }

  /** "Sync now": an immediate digest from the worker, then every workspace's list. */
  syncDevice(workerId: string): Promise<DeviceSyncOutcome> {
    const requestId = randomUUID();
    // Without a timely digest the center fetches the workspaces the worker declared when it registered.
    const direct = () => this.serial(workerId, () => this.apply(workerId, null, true));
    return new Promise<DeviceSyncOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        direct().then(resolve, reject);
      }, this.deps.replyTimeoutMs ?? SYNC_REPLY_TIMEOUT_MS);
      timer.unref();
      this.waiters.set(requestId, { workerId, resolve: outcome => { clearTimeout(timer); resolve(outcome); } });
      const sent = this.deps.requestDigest(workerId, requestId);
      if (sent === "sent") return;
      clearTimeout(timer);
      this.waiters.delete(requestId);
      reject(new Error(`worker ${workerId} is offline`));
    });
  }

  dispose(): void {
    this.waiters.clear();
  }

  /** A list the session browser fetched anyway counts as a sync of that workspace. */
  recordBrowsed(workerId: string, workspace: string, sessions: SessionListResult["sessions"]): void {
    this.deps.index.recordList(workerId, workspace, sessions);
  }

  private serial<T>(workerId: string, run: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(workerId) ?? Promise.resolve()).catch(() => undefined).then(run);
    this.chains.set(workerId, next);
    void next.finally(() => { if (this.chains.get(workerId) === next) this.chains.delete(workerId); }).catch(() => undefined);
    return next;
  }

  private async apply(workerId: string, digest: SessionDigest | null, manual: boolean): Promise<DeviceSyncOutcome> {
    const { index, store } = this.deps;
    const newProjects = digest ? adoptWorkspaces(store, workerId, digest) : [];
    const declared = new Set(declaredWorkspaces(store, workerId));
    const targets = digest
      ? digest.workspaces
        .filter(entry => declared.has(entry.workspace))
        .filter(entry => manual || index.syncState(workerId, entry.workspace)?.hash !== entry.hash)
        .map(entry => entry.workspace)
      : [...declared];
    const workspaces: SyncOutcome[] = [];
    for (const workspace of targets) {
      try {
        const body = await this.deps.queryContext(workerId, { kind: "list_sessions", workspace });
        if (!("sessions" in body)) throw new Error("error" in body ? body.error : "unexpected context result");
        workspaces.push({ ...index.recordList(workerId, workspace, body.sessions), ok: true });
      } catch (error) {
        workspaces.push({ workspace, ok: false, error: errorMessage(error).slice(0, 300), added: 0, removed: 0, count: 0 });
      }
    }
    const trigger = manual ? "manual" : "auto";
    const syncedAt = new Date().toISOString();
    store.setMeta(lastSyncKey(workerId), JSON.stringify({ at: syncedAt, trigger }));
    const indexing = this.indexNewProjects(workerId);
    this.deps.onChange();
    return { workerId, syncedAt, trigger, workspaces, newProjects, indexing };
  }

  /** Summarize projects that have no project summary yet (a failed one is retried by hand). */
  private indexNewProjects(workerId: string): string[] {
    const settings = this.settings(workerId);
    if (!settings.autoSync || !settings.indexNewProjects) return [];
    const { devices, store } = this.deps;
    const summarized = devices.projectSummaries(workerId);
    const missing = declaredWorkspaces(store, workerId).filter(path => !summarized.has(path));
    return missing.length ? this.deps.requestSummaries(workerId, missing) : [];
  }
}

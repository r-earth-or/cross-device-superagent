import type { Register } from "../../protocol/index.js";
import { now, type StoreContext } from "./types.js";

export interface StoredProjectSummary {
  state: "pending" | "ready" | "failed";
  text?: string;
  buildId?: string;
  error?: string;
  updatedAt: string;
}

/**
 * Scalar meta key-values plus structured center-side device/project/plugin
 * overlays (`plugin_overrides`, `device_settings`, `project_aliases`,
 * `project_summaries`). User disables & aliases survive Worker re-registration.
 */
export class MetaStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  isPluginDisabled(workerId: string, pluginId: string): boolean {
    const row = this.db.prepare("SELECT disabled FROM plugin_overrides WHERE worker_id = ? AND plugin_id = ?")
      .get(workerId, pluginId) as { disabled: number } | undefined;
    return row?.disabled === 1;
  }

  setPluginDisabled(workerId: string, pluginId: string, disabled: boolean): void {
    if (disabled) {
      this.db.prepare(`
        INSERT INTO plugin_overrides(worker_id, plugin_id, disabled, updated_at) VALUES(?, ?, 1, ?)
        ON CONFLICT(worker_id, plugin_id) DO UPDATE SET disabled = 1, updated_at = excluded.updated_at
      `).run(workerId, pluginId, now());
    } else {
      this.db.prepare("DELETE FROM plugin_overrides WHERE worker_id = ? AND plugin_id = ?").run(workerId, pluginId);
    }
  }

  private disabledPluginKeys(): Set<string> {
    const rows = this.db.prepare("SELECT worker_id, plugin_id FROM plugin_overrides WHERE disabled = 1").all() as
      Array<{ worker_id: string; plugin_id: string }>;
    return new Set(rows.map(row => `${row.worker_id}/${row.plugin_id}`));
  }

  getDeviceName(workerId: string): string | null {
    const row = this.db.prepare("SELECT display_name FROM device_settings WHERE worker_id = ?")
      .get(workerId) as { display_name: string | null } | undefined;
    return row?.display_name ?? null;
  }

  getDeviceNames(): Map<string, string> {
    const rows = this.db.prepare("SELECT worker_id, display_name FROM device_settings WHERE display_name IS NOT NULL").all() as
      Array<{ worker_id: string; display_name: string }>;
    return new Map(rows.map(row => [row.worker_id, row.display_name]));
  }

  setDeviceName(workerId: string, name: string | null): void {
    const trimmed = (name ?? "").trim().slice(0, 80) || null;
    this.db.prepare(`
      INSERT INTO device_settings(worker_id, display_name, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at
    `).run(workerId, trimmed, now());
    this.pruneEmptyDeviceSettings(workerId);
  }

  getDeviceNote(workerId: string): string | null {
    const row = this.db.prepare("SELECT note FROM device_settings WHERE worker_id = ?")
      .get(workerId) as { note: string | null } | undefined;
    return row?.note ?? null;
  }

  setDeviceNote(workerId: string, note: string | null): void {
    const value = note && note.length > 0 ? note : null;
    this.db.prepare(`
      INSERT INTO device_settings(worker_id, note, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
    `).run(workerId, value, now());
    this.pruneEmptyDeviceSettings(workerId);
  }

  private pruneEmptyDeviceSettings(workerId: string): void {
    this.db.prepare("DELETE FROM device_settings WHERE worker_id = ? AND display_name IS NULL AND note IS NULL").run(workerId);
  }

  getProjectNames(): Map<string, string> {
    const rows = this.db.prepare("SELECT worker_id, workspace_path, display_name FROM project_aliases").all() as
      Array<{ worker_id: string; workspace_path: string; display_name: string }>;
    return new Map(rows.map(row => [`${row.worker_id}\n${row.workspace_path}`, row.display_name]));
  }

  setProjectName(workerId: string, workspacePath: string, name: string | null): void {
    const trimmed = (name ?? "").trim().slice(0, 80);
    if (trimmed) {
      this.db.prepare(`
        INSERT INTO project_aliases(worker_id, workspace_path, display_name) VALUES(?, ?, ?)
        ON CONFLICT(worker_id, workspace_path) DO UPDATE SET display_name = excluded.display_name
      `).run(workerId, workspacePath, trimmed);
    } else {
      this.db.prepare("DELETE FROM project_aliases WHERE worker_id = ? AND workspace_path = ?").run(workerId, workspacePath);
    }
  }

  private summaryFromRow(row: Record<string, unknown>): StoredProjectSummary {
    return {
      state: row.state as StoredProjectSummary["state"],
      updatedAt: String(row.updated_at),
      ...(row.text != null && { text: String(row.text) }),
      ...(row.build_id != null && { buildId: String(row.build_id) }),
      ...(row.error != null && { error: String(row.error) }),
    };
  }

  getProjectSummary(workerId: string, workspacePath: string): StoredProjectSummary | null {
    const row = this.db.prepare("SELECT * FROM project_summaries WHERE worker_id = ? AND workspace_path = ?")
      .get(workerId, workspacePath) as Record<string, unknown> | undefined;
    return row ? this.summaryFromRow(row) : null;
  }

  listProjectSummaries(workerId: string): Map<string, StoredProjectSummary> {
    const rows = this.db.prepare("SELECT * FROM project_summaries WHERE worker_id = ?")
      .all(workerId) as Record<string, unknown>[];
    return new Map(rows.map(row => [String(row.workspace_path), this.summaryFromRow(row)]));
  }

  upsertProjectSummary(workerId: string, workspacePath: string, summary: StoredProjectSummary): void {
    this.db.prepare(`
      INSERT INTO project_summaries(worker_id, workspace_path, state, text, build_id, error, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id, workspace_path) DO UPDATE SET
        state = excluded.state, text = excluded.text, build_id = excluded.build_id,
        error = excluded.error, updated_at = excluded.updated_at
    `).run(workerId, workspacePath, summary.state, summary.text ?? null,
      summary.buildId ?? null, summary.error ?? null, summary.updatedAt);
  }

  deleteProjectSummary(workerId: string, workspacePath: string): void {
    this.db.prepare("DELETE FROM project_summaries WHERE worker_id = ? AND workspace_path = ?").run(workerId, workspacePath);
  }

  failInterruptedProjectSummaries(): void {
    this.db.prepare(`
      UPDATE project_summaries
      SET state = 'failed', build_id = NULL, error = 'the center restarted during the summary build', updated_at = ?
      WHERE state = 'pending'
    `).run(now());
  }

  /** Device → plugin tree for GET /console/catalog. Worker declarations pass
   *  through verbatim (harness/contexts included); disabled & displayName are
   *  center-side overlays layered on top. */
  catalog(): {
    generatedAt: string;
    devices: Array<{
      workerId: string; hostname: string; displayName?: string;
      online: boolean; lastSeenAt: string; registeredAt: string;
      plugins: Array<Omit<Register["plugins"][number], "contexts"> & {
        contexts?: Array<NonNullable<Register["plugins"][number]["contexts"]>[number] & { displayName?: string }>;
        disabled: boolean; statusNote?: string;
      }>;
    }>;
  } {
    const disabled = this.disabledPluginKeys();
    const deviceNames = this.getDeviceNames();
    const projectNames = this.getProjectNames();
    return {
      generatedAt: now(),
      devices: this.ctx.store.listWorkers().map(worker => {
        const displayName = deviceNames.get(worker.workerId);
        return {
          workerId: worker.workerId,
          hostname: worker.hostname,
          ...(displayName && { displayName }),
          online: worker.online,
          lastSeenAt: worker.lastSeenAt,
          registeredAt: worker.registeredAt,
          plugins: worker.plugins.map(plugin => {
            const isDisabled = disabled.has(`${worker.workerId}/${plugin.id}`);
            const contexts = plugin.contexts?.map(context => {
              const pName = projectNames.get(`${worker.workerId}\n${context.path}`);
              return pName ? { ...context, displayName: pName } : context;
            });
            return {
              ...plugin,
              ...(contexts !== undefined && { contexts }),
              disabled: isDisabled,
              ...(isDisabled && { statusNote: "disabled by user" }),
            };
          }),
        };
      }),
    };
  }
}

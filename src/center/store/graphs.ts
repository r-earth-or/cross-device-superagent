import type { StoreContext } from "./types.js";

/**
 * Coordination graph persistence: the serialized graphs keyed by root task,
 * the root→child task index, and the session tree view over bindings.
 */
export class CoordinationGraphStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  readCoordination(taskId: string): string | null {
    const row = this.db.prepare(`
      SELECT graph FROM coordination_graphs
      WHERE root_id = COALESCE((SELECT root_id FROM coordination_children WHERE child_id = ?), ?)
    `).get(taskId, taskId);
    return row ? String(row.graph) : null;
  }

  saveCoordination(rootId: string, state: string): void {
    this.db.prepare(`
      INSERT INTO coordination_graphs(root_id, graph) VALUES(?, ?)
      ON CONFLICT(root_id) DO UPDATE SET graph = excluded.graph
    `).run(rootId, state);
  }

  coordinationRoots(): string[] {
    return this.db.prepare("SELECT root_id FROM coordination_graphs").all().map(row => String(row.root_id));
  }

  childTaskIds(rootId: string): string[] {
    return this.db.prepare("SELECT child_id FROM coordination_children WHERE root_id = ? ORDER BY rowid")
      .all(rootId).map(row => String(row.child_id));
  }

  isChildTask(taskId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM coordination_children WHERE child_id = ?").get(taskId));
  }

  sessionsForRootTask(rootId: string) {
    const bindings = this.db.prepare(`
      SELECT b.binding_id, b.harness_session_ref, d.worker_id, d.plugin_id, d.status
      FROM bindings b JOIN dispatches d ON d.dispatch_id = b.dispatch_id
      WHERE d.worker_id IS NOT NULL AND (b.task_id = ? OR b.task_id IN (
        SELECT child_id FROM coordination_children WHERE root_id = ?
      ))
      ORDER BY b.rowid
    `).all(rootId, rootId);
    const sessions = new Map<string, {
      bindingId: string; bindingIds: string[]; workerId: string; pluginId: string; harnessSessionRef: string; status: string;
    }>();
    for (const row of bindings) {
      const bindingId = String(row.binding_id);
      const workerId = String(row.worker_id);
      const pluginId = String(row.plugin_id);
      const harnessSessionRef = String(row.harness_session_ref);
      const status = String(row.status);
      const key = JSON.stringify([workerId, pluginId, harnessSessionRef]);
      const session = sessions.get(key);
      if (session) {
        session.bindingIds.push(bindingId);
        session.status = status;
      } else {
        sessions.set(key, { bindingId, bindingIds: [bindingId], workerId, pluginId, harnessSessionRef, status });
      }
    }
    return [...sessions.values()];
  }
}

import { now, type RouterEventRow, type StoreContext } from "./types.js";

/**
 * The main agent's persisted inbox. Events are written before any wake and
 * marked processed exactly once when the router commits its decision, so a
 * crash or restart replays whatever was never applied.
 */
export class RouterInboxStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  saveRouterEvent(id: string, kind: string, body: unknown): void {
    this.db.prepare("INSERT OR IGNORE INTO router_events(id, kind, body, created_at) VALUES(?, ?, ?, ?)")
      .run(id, kind, JSON.stringify(body), now());
  }

  getRouterEvent(id: string): RouterEventRow | null {
    const row = this.db.prepare("SELECT * FROM router_events WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.routerEventFromRow(row) : null;
  }

  /**
   * Progress watcher reports never head the inbox queue: they need no routing
   * action, so they are attached to the next real event as pending context and
   * marked processed in the same transaction that event is applied.
   */
  nextRouterEvent(): RouterEventRow | null {
    const row = this.db.prepare(`
      SELECT * FROM router_events WHERE processed_at IS NULL
        AND (kind != 'watcher_report' OR json_extract(body, '$.type') != 'progress')
      ORDER BY created_at, rowid LIMIT 1
    `).get() as Record<string, unknown> | undefined;
    return row ? this.routerEventFromRow(row) : null;
  }

  /** The rowid boundary of the inbox right now, for progress drain scoping. */
  routerInboxBoundary(): number {
    const row = this.db.prepare("SELECT MAX(rowid) AS boundary FROM router_events").get() as { boundary: number | null };
    return row.boundary ?? 0;
  }

  /**
   * Drain the pending progress reports up to the boundary captured when the
   * router prompt was assembled. Reports written during the router turn stay
   * pending: they were never in the payload, so they ride the next wake
   * instead of being silently discarded.
   */
  markProgressReportsProcessed(boundary: number): void {
    this.db.prepare(`
      UPDATE router_events SET processed_at = COALESCE(processed_at, ?)
      WHERE kind = 'watcher_report' AND processed_at IS NULL AND rowid <= ?
        AND json_extract(body, '$.type') = 'progress'
    `).run(now(), boundary);
  }

  markRouterEventProcessed(id: string): void {
    this.db.prepare("UPDATE router_events SET processed_at = COALESCE(processed_at, ?) WHERE id = ?").run(now(), id);
  }

  pendingRouterReports(): { taskId: string; type: string; text: string; questionId?: string; at: string }[] {
    const rows = this.db.prepare(`
      SELECT body, created_at FROM router_events WHERE kind = 'watcher_report' AND processed_at IS NULL ORDER BY created_at, rowid
    `).all() as Record<string, unknown>[];
    const reports: { taskId: string; type: string; text: string; questionId?: string; at: string }[] = [];
    for (const row of rows) {
      const body = JSON.parse(String(row.body)) as { type?: string; taskId?: string; text?: string; questionId?: string };
      if (body.type !== "progress") continue;
      reports.push({
        taskId: String(body.taskId), type: "progress", text: String(body.text ?? ""),
        ...(body.questionId && { questionId: String(body.questionId) }),
        at: String(row.created_at),
      });
    }
    return reports;
  }

  routerEventsSince(limit = 20): RouterEventRow[] {
    const rows = this.db.prepare("SELECT * FROM router_events ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as
      Record<string, unknown>[];
    return rows.map(row => this.routerEventFromRow(row)).reverse();
  }

  private routerEventFromRow(row: Record<string, unknown>): RouterEventRow {
    return {
      id: String(row.id),
      kind: String(row.kind),
      body: JSON.parse(String(row.body)),
      createdAt: String(row.created_at),
      processedAt: row.processed_at == null ? null : String(row.processed_at),
    };
  }
}

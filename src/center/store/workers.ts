import { workerRuntimeSchema, type Register, type WorkerRuntime } from "../../protocol/index.js";
import { now, type StoreContext, type WorkerRow } from "./types.js";

const runtimeKey = (workerId: string) => `worker.runtime.${workerId}`;

/** Worker registrations and presence heartbeats. */
export class WorkerStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  upsertWorker(reg: Register): void {
    const ts = now();
    this.db.prepare(`
      INSERT INTO workers(worker_id, hostname, plugins, protocol_version, registered_at, last_seen_at, journal_epoch)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET hostname = excluded.hostname, plugins = excluded.plugins,
        protocol_version = excluded.protocol_version, last_seen_at = excluded.last_seen_at,
        journal_epoch = excluded.journal_epoch
    `).run(reg.workerId, reg.hostname, JSON.stringify(reg.plugins), reg.protocolVersion, ts, ts,
      reg.journalEpoch ?? null);
    // Kept in meta: the workers table predates it and the schema is not migrated.
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(runtimeKey(reg.workerId), JSON.stringify(reg.runtime));
  }

  workerRuntime(workerId: string): WorkerRuntime | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(runtimeKey(workerId)) as { value: string } | undefined;
    if (!row) return null;
    try {
      return workerRuntimeSchema.parse(JSON.parse(row.value));
    } catch {
      return null;
    }
  }

  private workerFromRow(row: Record<string, unknown>): WorkerRow {
    return {
      workerId: String(row.worker_id),
      hostname: String(row.hostname),
      plugins: JSON.parse(String(row.plugins)),
      protocolVersion: Number(row.protocol_version),
      registeredAt: String(row.registered_at),
      lastSeenAt: String(row.last_seen_at),
      online: this.ctx.store.workerOnline(String(row.worker_id)),
      runtime: this.workerRuntime(String(row.worker_id)),
    };
  }

  listWorkers(): WorkerRow[] {
    const rows = this.db.prepare("SELECT * FROM workers ORDER BY worker_id").all() as Record<string, unknown>[];
    return rows.map(row => this.workerFromRow(row));
  }

  getWorker(workerId: string): WorkerRow | null {
    const row = this.db.prepare("SELECT * FROM workers WHERE worker_id = ?").get(workerId) as Record<string, unknown> | undefined;
    return row ? this.workerFromRow(row) : null;
  }

  touchWorker(workerId: string): void {
    this.db.prepare("UPDATE workers SET last_seen_at = ? WHERE worker_id = ?").run(now(), workerId);
  }
}

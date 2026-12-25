import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";
import { nativeSessionIdSchema, uuidSchema, type Dispatch, type Report, type Result, type Started } from "../protocol/index.js";
import { logError } from "../shared/diagnostics.js";

const bindingSchema = z.object({
  bindingId: uuidSchema,
  /** The Worker plugin that owns the native session. */
  pluginId: z.string().min(1).max(128),
  harnessSessionRef: nativeSessionIdSchema,
  providerId: z.string().optional(),
  taskId: uuidSchema,
  dispatchId: uuidSchema,
  goal: z.string(),
  workspace: z.string().min(1),
  capability: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime(),
  status: z.enum(["started", "completed", "failed"]),
});

export type BindingRecord = z.infer<typeof bindingSchema>;

export interface WorkerState {
  stateDir: string;
  dbPath: string;
  reportSocketPath: string;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best effort on platforms that support chmod
  }
}

function openWorkerDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    // best effort on platforms that support chmod
  }
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS identity (worker_id TEXT PRIMARY KEY, journal_epoch TEXT);
    CREATE TABLE IF NOT EXISTS deliveries (
      dispatch_id TEXT PRIMARY KEY, record TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS report_outbox (
      event_id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, report_id TEXT NOT NULL, payload TEXT NOT NULL,
      UNIQUE(binding_id, report_id)
    );
    CREATE TABLE IF NOT EXISTS bindings (
      binding_id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      provider_id TEXT,
      harness_session_ref TEXT NOT NULL,
      task_id TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      goal TEXT NOT NULL,
      workspace TEXT NOT NULL,
      capability TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL
    )
  `);
  if (!db.prepare("PRAGMA table_info(bindings)").all().some(column => column.name === "provider_id")) {
    db.exec("ALTER TABLE bindings ADD COLUMN provider_id TEXT");
  }
  return db;
}

function withBindingsDb<T>(state: WorkerState, fn: (db: DatabaseSync) => T): T {
  const db = openWorkerDb(state.dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function workerIpcEndpoint(
  stateDir: string,
  name: "daemon" | "report",
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(stateDir);
  if (platform === "win32") {
    const hash = createHash("sha256").update(resolved.toLowerCase()).digest("hex").slice(0, 24);
    return `\\\\.\\pipe\\superagent-${hash}-${name}`;
  }
  return path.join(resolved, `${name}.sock`);
}

export function openState(stateDir: string): WorkerState {
  const resolved = path.resolve(stateDir);
  ensurePrivateDir(resolved);
  return {
    stateDir: resolved,
    dbPath: path.join(resolved, "worker-journal.db"),
    reportSocketPath: workerIpcEndpoint(resolved, "report"),
  };
}

export function newBinding(
  state: WorkerState,
  input: { taskId: string; dispatchId: string; goal: string; workspace: string; pluginId: string; providerId?: string; harnessSessionRef?: string },
): BindingRecord {
  const bindingId = randomUUID();
  const harnessSessionRef = input.harnessSessionRef ?? randomUUID();
  const capability = randomBytes(32).toString("hex");
  const record: BindingRecord = {
    bindingId,
    pluginId: input.pluginId,
    ...(input.providerId && { providerId: input.providerId }),
    harnessSessionRef,
    taskId: input.taskId,
    dispatchId: input.dispatchId,
    goal: input.goal,
    workspace: input.workspace,
    capability,
    createdAt: new Date().toISOString(),
    status: "started",
  };
  saveBinding(state, record);
  return record;
}

function parseBindingRow(bindingId: string, row: Record<string, unknown>): BindingRecord {
  const parsed = bindingSchema.safeParse({
    bindingId: row.binding_id,
    pluginId: row.plugin_id,
    ...(row.provider_id ? { providerId: row.provider_id } : {}),
    harnessSessionRef: row.harness_session_ref,
    taskId: row.task_id,
    dispatchId: row.dispatch_id,
    goal: row.goal,
    workspace: row.workspace,
    capability: row.capability,
    createdAt: row.created_at,
    status: row.status,
  });
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join(".")).join(", ");
    throw new Error(`invalid binding ${bindingId}: ${fields}`);
  }
  const record = parsed.data;
  if (record.bindingId !== bindingId) {
    throw new Error(`binding ${bindingId} has inconsistent identity`);
  }
  return record;
}

export function saveBinding(state: WorkerState, record: BindingRecord): void {
  if (!uuidSchema.safeParse(record.bindingId).success) throw new Error("invalid binding id");
  const validated = bindingSchema.parse(record);
  withBindingsDb(state, db => {
    db.prepare(`
      INSERT INTO bindings (
        binding_id, plugin_id, harness_session_ref, task_id, dispatch_id,
        goal, workspace, capability, created_at, status, provider_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(binding_id) DO UPDATE SET
        plugin_id = excluded.plugin_id,
        provider_id = excluded.provider_id,
        harness_session_ref = excluded.harness_session_ref,
        task_id = excluded.task_id,
        dispatch_id = excluded.dispatch_id,
        goal = excluded.goal,
        workspace = excluded.workspace,
        capability = excluded.capability,
        created_at = excluded.created_at,
        status = excluded.status
    `).run(
      validated.bindingId,
      validated.pluginId,
      validated.harnessSessionRef,
      validated.taskId,
      validated.dispatchId,
      validated.goal,
      validated.workspace,
      validated.capability,
      validated.createdAt,
      validated.status, validated.providerId ?? null,
    );
  });
}

export function loadBinding(state: WorkerState, bindingId: string): BindingRecord | null {
  if (!uuidSchema.safeParse(bindingId).success) throw new Error("invalid binding id");
  return withBindingsDb(state, db => {
    const row = db.prepare(`
      SELECT binding_id, plugin_id, harness_session_ref, task_id, dispatch_id,
             goal, workspace, capability, created_at, status, provider_id
      FROM bindings WHERE binding_id = ?
    `).get(bindingId) as Record<string, unknown> | undefined;
    return row ? parseBindingRow(bindingId, row) : null;
  });
}

export function listBindings(state: WorkerState): BindingRecord[] {
  return withBindingsDb(state, db => {
    const rows = db.prepare(`
      SELECT binding_id, plugin_id, harness_session_ref, task_id, dispatch_id,
             goal, workspace, capability, created_at, status, provider_id
      FROM bindings ORDER BY created_at, rowid
    `).all() as Record<string, unknown>[];
    const out: BindingRecord[] = [];
    for (const row of rows) {
      const id = String(row.binding_id ?? "");
      try {
        out.push(parseBindingRow(id, row));
      } catch (err) {
        logError(`skipping binding ${id}`, err);
      }
    }
    return out;
  });
}

export interface DispatchRecord {
  dispatch: Dispatch;
  intent?: Started;
  started?: Started;
  result?: Result;
  waitingReportEventId?: string;
  uncertain?: boolean;
  runtimeMeta?: Record<string, unknown>;
  needsReconcile?: boolean;
}

export class WorkerJournal {
  private readonly database: DatabaseSync;
  readonly epoch: string;

  constructor(state: WorkerState, workerId: string) {
    this.database = openWorkerDb(state.dbPath);
    if (!this.database.prepare("PRAGMA table_info(identity)").all().some(column => column.name === "journal_epoch")) {
      this.database.exec("ALTER TABLE identity ADD COLUMN journal_epoch TEXT");
    }
    const epoch = randomUUID();
    this.database.prepare(`
      INSERT INTO identity (worker_id, journal_epoch) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM identity)
    `).run(workerId, epoch);
    const identity = this.database.prepare("SELECT worker_id, journal_epoch FROM identity").get();
    if (identity?.worker_id !== workerId) {
      this.close();
      throw new Error("worker journal belongs to a different device ID");
    }
    if (typeof identity.journal_epoch === "string") {
      this.epoch = identity.journal_epoch;
    } else {
      this.database.prepare("UPDATE identity SET journal_epoch = ? WHERE worker_id = ?").run(epoch, workerId);
      this.epoch = epoch;
    }
  }

  close(): void {
    this.database.close();
  }

  recover(): void {
    for (const record of this.unsettled()) {
      if (record.intent && !record.result) {
        if (record.started && record.runtimeMeta) {
          this.save({ ...record, needsReconcile: true });
        } else {
          this.save({ ...record, uncertain: true });
        }
      }
    }
  }

  get(dispatchId: string): DispatchRecord | undefined {
    const row = this.database.prepare("SELECT record FROM deliveries WHERE dispatch_id = ?").get(dispatchId);
    return row && JSON.parse(String(row.record));
  }

  accept(dispatch: Dispatch): boolean {
    const record: DispatchRecord = { dispatch };
    return this.database.prepare(
      "INSERT OR IGNORE INTO deliveries(dispatch_id, record) VALUES (?, ?)",
    ).run(dispatch.dispatchId, JSON.stringify(record)).changes === 1;
  }

  save(record: DispatchRecord): void {
    this.database.prepare("UPDATE deliveries SET record = ? WHERE dispatch_id = ?")
      .run(JSON.stringify(record), record.dispatch.dispatchId);
  }

  saveAwaitingReport(record: DispatchRecord, result: Result, report: Report): string {
    if (result.status !== "waiting" || result.dispatchId !== record.dispatch.dispatchId ||
        result.reportId !== report.reportId || record.started?.bindingId !== report.bindingId ||
        record.started.harnessSessionRef !== report.harnessSessionRef ||
        !["question", "blocked"].includes(report.kind) || result.summary !== report.body.text) {
      throw new Error("waiting result and its bound report are inconsistent");
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const eventId = this.enqueueReport(report);
      const outcome = this.database.prepare(`
        UPDATE deliveries SET record = ?
        WHERE dispatch_id = ? AND settled = 0 AND json_extract(record, '$.result') IS NULL
          AND json_extract(record, '$.started.bindingId') = ?
          AND json_extract(record, '$.started.harnessSessionRef') = ?
      `).run(JSON.stringify({ ...record, result, waitingReportEventId: eventId }),
        result.dispatchId, report.bindingId, report.harnessSessionRef);
      if (outcome.changes !== 1) throw new Error("verified native startup is missing from the Worker journal");
      this.database.exec("COMMIT");
      return eventId;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  settle(dispatchId: string): void {
    this.database.prepare("UPDATE deliveries SET settled = 1 WHERE dispatch_id = ?").run(dispatchId);
  }

  unsettled(): DispatchRecord[] {
    return this.database.prepare("SELECT record FROM deliveries WHERE settled = 0 ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.record)));
  }

  hasUncertainSession(harnessSessionRef: string, pluginId: string): boolean {
    return Boolean(this.database.prepare(`
      SELECT 1 FROM deliveries
      WHERE json_extract(record, '$.uncertain') = 1
        AND json_extract(record, '$.intent.harnessSessionRef') = ?
        AND json_extract(record, '$.dispatch.pluginId') = ?
      LIMIT 1
    `).get(harnessSessionRef, pluginId));
  }

  enqueueReport(body: Report): string {
    const payload = JSON.stringify(body);
    const eventId = randomUUID();
    this.database.prepare(
      "INSERT OR IGNORE INTO report_outbox(event_id, binding_id, report_id, payload) VALUES (?, ?, ?, ?)",
    ).run(eventId, body.bindingId, body.reportId, payload);
    const row = this.database.prepare("SELECT event_id, payload FROM report_outbox WHERE binding_id = ? AND report_id = ?")
      .get(body.bindingId, body.reportId);
    if (!row || !isDeepStrictEqual(JSON.parse(String(row.payload)), body)) {
      throw new Error("report ID already queued with a different payload");
    }
    return String(row.event_id);
  }

  pendingReports(): { eventId: string; body: Report }[] {
    return this.database.prepare("SELECT event_id, payload FROM report_outbox ORDER BY rowid").all()
      .map(row => ({ eventId: String(row.event_id), body: JSON.parse(String(row.payload)) }));
  }

  pendingReport(eventId: string): Report | undefined {
    const row = this.database.prepare("SELECT payload FROM report_outbox WHERE event_id = ?").get(eventId);
    return row && JSON.parse(String(row.payload));
  }

  waitingDispatch(eventId: string): DispatchRecord | undefined {
    const row = this.database.prepare(`
      SELECT record FROM deliveries WHERE settled = 0
      AND json_extract(record, '$.waitingReportEventId') = ?
    `).get(eventId);
    return row && JSON.parse(String(row.record));
  }

  settleReport(eventId: string): void {
    this.database.prepare("DELETE FROM report_outbox WHERE event_id = ?").run(eventId);
  }
}

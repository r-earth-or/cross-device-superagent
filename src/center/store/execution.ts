import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DispatchAttachment, Report, Result, Started, WorkBrief } from "../../protocol/index.js";
import { SESSION_APPEND_CAPABILITY } from "../../protocol/worker-ws.js";
import { decideResult, decideStart, type DispatchStatus } from "../dispatch-state.js";
import {
  now, ONLINE_WINDOW_MS, PLANNED_STEP_REASONS, UNVERIFIED_WORKER_OUTCOME, WORKER_CANCELLED_SUMMARY,
  type BindingRow, type DispatchRow, type PlannedStepStatus, type PushOutcome, type ReportRow, type StoreContext,
} from "./types.js";

/**
 * The consistency core: dispatches, push acknowledgements, native session
 * bindings and context reports. These tables are one transactional domain —
 * a start receipt creates a binding, a result receipt validates against the
 * reports table — so they stay in a single module.
 */
export class ExecutionStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  sweepStaleInFlight(openedAt: number): string[] {
    const cutoff = Date.now() - ONLINE_WINDOW_MS;
    // The stored heartbeat predates any center outage. Give Workers a full
    // liveness window to reconnect and replay before expiring in-flight work.
    if (cutoff < openedAt) return [];
    return this.ctx.store.transaction(() => {
      const rows = this.db.prepare(`
        SELECT d.dispatch_id, d.task_id, d.claimed_by FROM dispatches d
        LEFT JOIN workers w ON w.worker_id = d.claimed_by
        WHERE d.status IN ('claimed','started') AND (w.last_seen_at IS NULL OR w.last_seen_at <= ?)
      `).all(new Date(cutoff).toISOString());
      for (const row of rows) {
        this.markExecutionUnknown(String(row.dispatch_id), String(row.task_id),
          `worker ${row.claimed_by} heartbeat expired during execution`);
      }
      return rows.map(row => String(row.task_id));
    });
  }

  private markExecutionUnknown(dispatchId: string, taskId: string, reason: string): void {
    this.db.prepare(
      "UPDATE dispatches SET status = 'execution_unknown', finished_at = ?, result_summary = ? WHERE dispatch_id = ?",
    ).run(now(), reason, dispatchId);
    this.ctx.store.updateTaskStatus(taskId, "execution_unknown", reason + " (execution_unknown)");
  }

  revisePlannedTask(taskId: string, status: PlannedStepStatus, allowCancellingWaiting = false): boolean {
    return this.ctx.store.transaction(() => {
      const task = this.ctx.store.getTask(taskId);
      if (!task) return false;
      const dispatch = this.dispatchesForTask(taskId)[0];
      if (dispatch) {
        if (dispatch.status === "pending" || dispatch.status === "held" || dispatch.status === "cancelled") {
          if (dispatch.status === "cancelled" && status === "held") return false;
          this.setUnpushedDispatchStatus(dispatch.dispatchId, status);
        } else if (allowCancellingWaiting && status === "cancelled" && dispatch.status === "waiting") {
          // The native invocation already exited; the center settles the row.
          // waiting_report_id is kept so a replayed waiting receipt stays a duplicate.
          this.db.prepare(`
            UPDATE dispatches SET status = 'cancelled', finished_at = COALESCE(finished_at, ?),
              result_summary = ?
            WHERE dispatch_id = ? AND status = 'waiting'
          `).run(now(), PLANNED_STEP_REASONS.cancelled, dispatch.dispatchId);
        } else {
          return false;
        }
      } else if (!["pending", "held", status].includes(task.status)) {
        return false;
      }
      this.ctx.store.updateTaskStatus(taskId, status, PLANNED_STEP_REASONS[status]);
      return true;
    });
  }

  setUnpushedDispatchStatus(dispatchId: string, status: PlannedStepStatus): void {
    const finishedAt = status === "cancelled" ? now() : null;
    this.db.prepare(`
      UPDATE dispatches SET status = ?, finished_at = CASE WHEN ? = 'held' THEN NULL ELSE COALESCE(finished_at, ?) END,
        result_summary = ?
      WHERE dispatch_id = ?
    `).run(status, status, finishedAt,
      status === "cancelled" ? PLANNED_STEP_REASONS[status] : null, dispatchId);
  }

  // Persist the user's cancellation intent on an in-flight dispatch before the
  // Worker is notified. On restart the flag drives a cancel re-push, and any
  // late receipt is translated into the cancelled disposition recorded here.
  requestDispatchCancel(dispatchId: string): void {
    this.db.prepare("UPDATE dispatches SET cancel_requested_at = COALESCE(cancel_requested_at, ?) WHERE dispatch_id = ?")
      .run(now(), dispatchId);
  }

  pendingCancels(workerId: string): DispatchRow[] {
    // execution_unknown rows whose uncertainty the worker already confirmed are
    // settled as unverifiable; re-pushing a cancel for them makes the worker
    // answer 'uncertain' forever without changing anything.
    const rows = this.db.prepare(`
      SELECT * FROM dispatches
      WHERE claimed_by = ? AND cancel_requested_at IS NOT NULL AND uncertainty_confirmed_at IS NULL
        AND status IN ('claimed', 'started', 'execution_unknown')
      ORDER BY created_at, rowid
    `).all(workerId) as Record<string, unknown>[];
    return rows.map(row => this.dispatchFromRow(row));
  }

  dispatchFromRow(row: Record<string, unknown>): DispatchRow {
    return {
      dispatchId: String(row.dispatch_id),
      taskId: String(row.task_id),
      workerId: row.worker_id == null ? null : String(row.worker_id),
      claimedBy: row.claimed_by == null ? null : String(row.claimed_by),
      pluginId: String(row.plugin_id),
      goal: String(row.goal),
      brief: row.brief == null ? null : JSON.parse(String(row.brief)),
      resumeBindingId: row.resume_binding_id == null ? null : String(row.resume_binding_id),
      ...(row.native_session_id != null && { nativeSessionId: String(row.native_session_id) }),
      attachments: row.attachments == null ? null : JSON.parse(String(row.attachments)),
      status: row.status as DispatchStatus,
      createdAt: String(row.created_at),
      claimedAt: row.claimed_at == null ? null : String(row.claimed_at),
      startedAt: row.started_at == null ? null : String(row.started_at),
      finishedAt: row.finished_at == null ? null : String(row.finished_at),
      resultSummary: row.result_summary == null ? null : String(row.result_summary),
      waitingReportId: row.waiting_report_id == null ? null : String(row.waiting_report_id),
      uncertaintyConfirmedAt: row.uncertainty_confirmed_at == null ? null : String(row.uncertainty_confirmed_at),
      cancelRequestedAt: row.cancel_requested_at == null ? null : String(row.cancel_requested_at),
    };
  }

  getDispatch(dispatchId: string): DispatchRow | null {
    const row = this.db.prepare("SELECT * FROM dispatches WHERE dispatch_id = ?").get(dispatchId) as Record<string, unknown> | undefined;
    return row ? this.dispatchFromRow(row) : null;
  }

  dispatchesForTask(taskId: string): DispatchRow[] {
    const rows = this.db.prepare("SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at").all(taskId) as Record<string, unknown>[];
    return rows.map(row => this.dispatchFromRow(row));
  }

  activeInFlightDispatches(): DispatchRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM dispatches WHERE status IN ('claimed', 'started') ORDER BY created_at, rowid",
    ).all() as Record<string, unknown>[];
    return rows.map(row => this.dispatchFromRow(row));
  }

  dispatchesForSession(workerId: string, pluginId: string, sessionId: string) {
    return this.db.prepare(`
      SELECT d.status, d.dispatch_id AS dispatchId, d.task_id AS taskId, b.binding_id AS bindingId
      FROM dispatches d
      LEFT JOIN bindings b ON b.dispatch_id = d.dispatch_id
      LEFT JOIN bindings source ON source.binding_id = d.resume_binding_id
      WHERE d.worker_id = ? AND d.plugin_id = ?
        AND ? IN (d.native_session_id, b.harness_session_ref, source.harness_session_ref)
      ORDER BY d.rowid DESC
    `).all(workerId, pluginId, sessionId) as { status: DispatchStatus; dispatchId: string; taskId: string; bindingId: string | null }[];
  }

  createDispatch(input: {
    taskId: string; workerId: string; pluginId?: string; goal: string; brief?: WorkBrief; resumeBindingId?: string;
    attachments?: DispatchAttachment[]; nativeSessionId?: string;
  }):
    | { ok: true; dispatchId: string }
    | { ok: false; error: string } {
    return this.ctx.store.transaction(() => {
      const task = this.ctx.store.getTask(input.taskId);
      if (!task) return { ok: false as const, error: `unknown task ${input.taskId}` };
      if (task.status !== "pending") {
        return { ok: false as const, error: `task ${input.taskId} is ${task.status}, not pending` };
      }
      const worker = this.ctx.store.getWorker(input.workerId);
      if (!worker) return { ok: false as const, error: `unknown worker ${input.workerId}` };
      if (!worker.online) return { ok: false as const, error: `worker ${input.workerId} is offline` };
      // The plugin is always named, even on a worker with a single one: the
      // harness is part of the decision, not something the store guesses.
      const pluginId = input.pluginId;
      if (!pluginId) return { ok: false as const, error: `name the plugin (harness) to run on worker ${worker.workerId}` };
      const plugin = worker.plugins.find(plugin => plugin.id === pluginId);
      if (!plugin) {
        return { ok: false as const, error: `worker ${worker.workerId} has no registered plugin ${pluginId}` };
      }
      // A user-disabled plugin is never a dispatch candidate, even when the
      // Worker still declares it.
      if (this.ctx.store.isPluginDisabled(worker.workerId, pluginId)) {
        return { ok: false as const, error: `plugin ${pluginId} on worker ${worker.workerId} is disabled by user` };
      }
      if (input.nativeSessionId) {
        if (!plugin.capabilities.includes(SESSION_APPEND_CAPABILITY) || input.resumeBindingId) {
          return { ok: false as const, error: "existing session append is unavailable for this dispatch" };
        }
        const history = this.dispatchesForSession(worker.workerId, pluginId, input.nativeSessionId);
        if (history.some(item => ["pending", "claimed", "started", "execution_unknown"].includes(item.status)) ||
            history[0]?.status === "waiting") {
          return { ok: false as const, error: "the selected session already has active work or a pending question" };
        }
      }
      const dispatchId = randomUUID();
      const ts = now();
      this.db.prepare(
        `INSERT INTO dispatches(dispatch_id, task_id, worker_id, plugin_id, goal, status, created_at, brief, resume_binding_id, attachments, native_session_id)
         VALUES(?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      ).run(dispatchId, input.taskId, worker.workerId, pluginId, input.goal, ts,
        input.brief ? JSON.stringify(input.brief) : null, input.resumeBindingId ?? null,
        input.attachments?.length ? JSON.stringify(input.attachments) : null, input.nativeSessionId ?? null);
      this.ctx.store.updateTaskStatus(input.taskId, "dispatched");
      return { ok: true as const, dispatchId };
    });
  }

  pendingPush(workerId: string): DispatchRow[] {
    const worker = this.ctx.store.getWorker(workerId);
    if (!worker) return [];
    // Only enabled plugins are push candidates.
    const enabledPlugins = worker.plugins.filter(plugin => !this.ctx.store.isPluginDisabled(workerId, plugin.id));
    if (enabledPlugins.length === 0) return [];
    const rows = this.db.prepare(`
      SELECT * FROM dispatches WHERE worker_id = ? AND status = 'pending'
      AND plugin_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid
    `).all(workerId, JSON.stringify(enabledPlugins.map(plugin => plugin.id)));
    const appendPlugins = new Set(enabledPlugins.filter(plugin => plugin.capabilities.includes(SESSION_APPEND_CAPABILITY)).map(plugin => plugin.id));
    return rows.map(row => this.dispatchFromRow(row)).filter(row => !row.nativeSessionId || appendPlugins.has(row.pluginId));
  }

  reservePush(workerId: string, dispatchId: string): boolean {
    const result = this.db.prepare(`
      UPDATE dispatches SET status = 'claimed', claimed_by = ?, claimed_at = ?,
        reserved_journal_epoch = (SELECT journal_epoch FROM workers WHERE worker_id = dispatches.worker_id)
      WHERE dispatch_id = ? AND worker_id = ? AND status = 'pending'
    `).run(workerId, now(), dispatchId, workerId);
    return result.changes === 1;
  }

  acknowledgePush(workerId: string, dispatchId: string): boolean {
    const owner = this.db.prepare("SELECT claimed_by FROM dispatches WHERE dispatch_id = ?").get(dispatchId);
    if (owner?.claimed_by !== workerId) return false;
    this.db.prepare("INSERT OR IGNORE INTO worker_push_acks(dispatch_id, acknowledged_at) VALUES(?, ?)")
      .run(dispatchId, now());
    return true;
  }

  pushAcknowledgedAt(dispatchId: string): string | null {
    const row = this.db.prepare(
      "SELECT acknowledged_at FROM worker_push_acks WHERE dispatch_id = ?",
    ).get(dispatchId);
    return row ? String(row.acknowledged_at) : null;
  }

  pushAcknowledgedMap(dispatchIds: string[]): Map<string, string> {
    if (!dispatchIds.length) return new Map();
    const rows = this.db.prepare(`
      SELECT dispatch_id, acknowledged_at FROM worker_push_acks
      WHERE dispatch_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(dispatchIds)) as Array<{ dispatch_id: string; acknowledged_at: string }>;
    return new Map(rows.map(row => [row.dispatch_id, row.acknowledged_at]));
  }

  pushesToReconcile(workerId: string, journalEpoch?: string): (DispatchRow & { replayOnly: boolean })[] {
    return this.db.prepare(`
      SELECT d.*, a.dispatch_id AS acknowledged,
        EXISTS (SELECT 1 FROM bindings b WHERE b.dispatch_id = d.dispatch_id) AS has_binding
      FROM dispatches d LEFT JOIN worker_push_acks a ON a.dispatch_id = d.dispatch_id
      WHERE d.worker_id = ? AND d.claimed_by = ? AND d.uncertainty_confirmed_at IS NULL
        AND d.status IN ('claimed', 'started', 'execution_unknown')
      ORDER BY d.created_at, d.rowid
    `).all(workerId, workerId).map(row => ({
      ...this.dispatchFromRow(row),
      replayOnly: !journalEpoch || row.reserved_journal_epoch !== journalEpoch ||
        row.acknowledged !== null || Boolean(row.has_binding) || row.started_at !== null,
    }));
  }

  markPushUncertain(workerId: string, dispatchId: string): PushOutcome {
    return this.ctx.store.transaction(() => {
      const dispatch = this.getDispatch(dispatchId);
      if (dispatch?.claimedBy !== workerId) return { ok: false, error: "dispatch not claimed by this worker" };
      const changed = dispatch.status === "claimed" || dispatch.status === "started";
      if (changed) this.markExecutionUnknown(dispatchId, dispatch.taskId, UNVERIFIED_WORKER_OUTCOME);
      if ((changed || dispatch.status === "execution_unknown") && !dispatch.uncertaintyConfirmedAt) {
        this.db.prepare("UPDATE dispatches SET uncertainty_confirmed_at = ? WHERE dispatch_id = ?").run(now(), dispatchId);
      }
      return { ok: true, taskId: dispatch.taskId, duplicate: !changed };
    });
  }

  markStarted(
    workerId: string,
    input: Started,
  ):
    | { ok: true }
    | { ok: false; error: string } {
    return this.ctx.store.transaction(() => {
      const dispatch = this.getDispatch(input.dispatchId);
      if (dispatch?.claimedBy !== workerId) return { ok: false as const, error: "dispatch not claimed by this worker" };
      const existing = this.db.prepare(
        "SELECT binding_id AS bindingId, harness_session_ref AS harnessSessionRef FROM bindings WHERE dispatch_id = ?",
      ).get(input.dispatchId) as { bindingId: string; harnessSessionRef: string } | undefined;
      const decision = decideStart(dispatch.status, existing, input);
      if (decision.action === "reject") return { ok: false as const, error: decision.error };
      if (decision.action === "duplicate") return { ok: true as const };
      const byId = this.db.prepare("SELECT * FROM bindings WHERE binding_id = ?").get(input.bindingId) as
        | Record<string, unknown>
        | undefined;
      if (byId) {
        return { ok: false as const, error: "binding id already used by another dispatch" };
      }
      if (dispatch.resumeBindingId) {
        const source = this.getBinding(dispatch.resumeBindingId);
        const sourceDispatch = source && this.getDispatch(source.dispatchId);
        if (!source || source.harnessSessionRef !== input.harnessSessionRef ||
            sourceDispatch?.claimedBy !== workerId || sourceDispatch.pluginId !== dispatch.pluginId) {
          return { ok: false as const, error: "invalid resume binding for this worker session" };
        }
      } else if (dispatch.nativeSessionId) {
        if (input.harnessSessionRef !== dispatch.nativeSessionId) {
          return { ok: false as const, error: "native session does not match the selected session" };
        }
      } else if (this.db.prepare(`
        SELECT 1 FROM bindings b
        JOIN dispatches d ON d.dispatch_id = b.dispatch_id
        WHERE b.harness_session_ref = ? AND d.claimed_by = ? AND d.plugin_id = ? LIMIT 1
      `).get(input.harnessSessionRef, workerId, dispatch.pluginId)) {
        return { ok: false as const, error: "native session reference already bound" };
      }
      const startedAt = now();
      this.db.prepare(
        `INSERT INTO bindings(binding_id, dispatch_id, task_id, harness_session_ref, created_at)
         VALUES(?, ?, ?, ?, ?)`,
      ).run(input.bindingId, input.dispatchId, dispatch.taskId, input.harnessSessionRef, startedAt);
      if (dispatch.status === "claimed") {
        this.ctx.store.updateTaskStatus(dispatch.taskId, "running");
      }
      this.db.prepare("UPDATE dispatches SET status = ?, started_at = COALESCE(started_at, ?) WHERE dispatch_id = ?")
        .run(dispatch.status === "claimed" ? "started" : dispatch.status, startedAt, input.dispatchId);
      return { ok: true as const };
    });
  }

  markResult(workerId: string, input: Result): PushOutcome {
    return this.ctx.store.transaction(() => {
      const dispatch = this.getDispatch(input.dispatchId);
      if (dispatch?.claimedBy !== workerId) return { ok: false as const, error: "dispatch not claimed by this worker" };
      const cancelled = dispatch.cancelRequestedAt !== null &&
        (input.status === "cancelled" || (input.status === "failed" && input.summary === WORKER_CANCELLED_SUMMARY));
      if (cancelled) {
        // The worker answered a cancellation. The receipt supersedes whatever
        // in-flight state the dispatch was in; record it once, idempotently.
        if (["completed", "failed", "waiting", "cancelled"].includes(dispatch.status)) {
          return { ok: true as const, taskId: dispatch.taskId, duplicate: true };
        }
        const summary = input.summary || WORKER_CANCELLED_SUMMARY;
        this.db.prepare(`
          UPDATE dispatches SET status = 'cancelled', finished_at = ?, result_summary = ?
          WHERE dispatch_id = ?
        `).run(now(), summary, input.dispatchId);
        this.ctx.store.updateTaskStatus(dispatch.taskId, "cancelled", summary);
        return { ok: true as const, taskId: dispatch.taskId };
      }
      const verifiedBinding = input.status !== "failed" && input.status !== "cancelled" && Boolean(this.db.prepare(
        "SELECT 1 FROM bindings WHERE dispatch_id = ?",
      ).get(dispatch.dispatchId));
      // A waiting row the center later cancelled still answers its own replay.
      if (dispatch.status === "cancelled" && input.status === "waiting" && dispatch.waitingReportId !== null &&
          dispatch.waitingReportId === input.reportId) {
        return { ok: true as const, taskId: dispatch.taskId, duplicate: true };
      }
      const decision = decideResult(dispatch, input, verifiedBinding);
      if (decision.action === "reject") return { ok: false as const, error: decision.error };
      if (decision.action === "duplicate") return { ok: true as const, taskId: dispatch.taskId, duplicate: true };
      const waitingReportId = input.status === "waiting" ? input.reportId : null;
      if (input.status === "waiting") {
        const report = this.db.prepare(`
          SELECT 1 FROM reports r
          JOIN bindings b ON r.binding_id = b.binding_id AND r.harness_session_ref = b.harness_session_ref
          WHERE r.report_id = ? AND r.dispatch_id = ? AND b.dispatch_id = r.dispatch_id
            AND r.task_id = ? AND b.task_id = r.task_id AND r.kind IN ('question','blocked')
        `).get(input.reportId, dispatch.dispatchId, dispatch.taskId);
        if (!report) {
          return { ok: false as const, error: "waiting result requires the matching saved question or blocked report" };
        }
      }
      this.db.prepare(`
        UPDATE dispatches SET status = ?, finished_at = ?, result_summary = ?, waiting_report_id = ?
        WHERE dispatch_id = ?
      `).run(input.status, now(), input.summary, waitingReportId, input.dispatchId);
      this.ctx.store.updateTaskStatus(dispatch.taskId, input.status, input.summary);
      return { ok: true as const, taskId: dispatch.taskId };
    });
  }

  getBinding(bindingId: string): BindingRow | null {
    const row = this.db.prepare("SELECT * FROM bindings WHERE binding_id = ?").get(bindingId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      bindingId: String(row.binding_id),
      dispatchId: String(row.dispatch_id),
      taskId: String(row.task_id),
      harnessSessionRef: String(row.harness_session_ref),
      createdAt: String(row.created_at),
    };
  }

  bindingsForTask(taskId: string): BindingRow[] {
    const rows = this.db.prepare("SELECT * FROM bindings WHERE task_id = ? ORDER BY created_at").all(taskId) as Record<string, unknown>[];
    return rows.map(row => ({
      bindingId: String(row.binding_id),
      dispatchId: String(row.dispatch_id),
      taskId: String(row.task_id),
      harnessSessionRef: String(row.harness_session_ref),
      createdAt: String(row.created_at),
    }));
  }

  private reportFromRow(row: Record<string, unknown>): ReportRow {
    return {
      reportId: String(row.report_id),
      bindingId: String(row.binding_id),
      harnessSessionRef: String(row.harness_session_ref),
      dispatchId: row.dispatch_id == null ? null : String(row.dispatch_id),
      taskId: row.task_id == null ? null : String(row.task_id),
      kind: String(row.kind),
      body: JSON.parse(String(row.body)),
      receivedAt: String(row.received_at),
      deliveryState: String(row.delivery_state),
      deliveredAt: row.delivered_at == null ? null : String(row.delivered_at),
      processedAt: row.processed_at == null ? null : String(row.processed_at),
      deliveryError: row.delivery_error == null ? null : String(row.delivery_error),
    };
  }

  saveReport(report: Report, workerId: string):
    | { ok: true; duplicate: boolean; receivedAt: string; row: ReportRow }
    | { ok: false; error: string } {
    return this.ctx.store.transaction(() => {
      const ts = now();
      const binding = this.getBinding(report.bindingId);
      if (!binding) return { ok: false as const, error: `unknown binding ${report.bindingId}` };
      if (binding.harnessSessionRef !== report.harnessSessionRef) {
        return { ok: false as const, error: "harness session ref mismatch for binding" };
      }
      const dispatch = this.getDispatch(binding.dispatchId);
      if (dispatch?.claimedBy !== workerId) {
        return { ok: false as const, error: "binding dispatch not claimed by this worker" };
      }
      const existing = this.db.prepare("SELECT * FROM reports WHERE binding_id = ? AND report_id = ?")
        .get(report.bindingId, report.reportId) as
        | Record<string, unknown>
        | undefined;
      if (existing) {
        const samePayload =
          String(existing.harness_session_ref) === report.harnessSessionRef &&
          String(existing.kind) === report.kind &&
          isDeepStrictEqual(JSON.parse(String(existing.body)), report.body);
        if (!samePayload) {
          return { ok: false as const, error: `report ${report.reportId} already exists with different payload` };
        }
        return {
          ok: true as const,
          duplicate: true,
          receivedAt: String(existing.received_at),
          row: this.reportFromRow(existing),
        };
      }
      this.db.prepare(
        `INSERT INTO reports(report_id, binding_id, harness_session_ref, dispatch_id, task_id, kind, body, received_at, delivery_state)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'received')`,
      ).run(
        report.reportId,
        report.bindingId,
        report.harnessSessionRef,
        binding.dispatchId,
        binding.taskId,
        report.kind,
        JSON.stringify(report.body),
        ts,
      );
      const row = this.db.prepare("SELECT * FROM reports WHERE binding_id = ? AND report_id = ?")
        .get(report.bindingId, report.reportId) as Record<string, unknown>;
      return { ok: true as const, duplicate: false, receivedAt: ts, row: this.reportFromRow(row) };
    });
  }

  reportsForTask(taskId: string): ReportRow[] {
    const rows = this.db.prepare("SELECT * FROM reports WHERE task_id = ? ORDER BY received_at").all(taskId) as Record<string, unknown>[];
    return rows.map(row => this.reportFromRow(row));
  }

  markReportDelivered(bindingId: string, reportId: string): void {
    // delivered_at is written once (coalesce) so redelivery never rewrites the
    // first successful delivery timestamp. An early-acked report (processed)
    // keeps its processed state and still gains delivered_at if missing.
    this.db.prepare(
      `UPDATE reports SET
         delivery_state = CASE WHEN delivery_state = 'processed' THEN 'processed' ELSE 'delivered' END,
         delivered_at = COALESCE(delivered_at, ?),
         delivery_error = NULL
       WHERE binding_id = ? AND report_id = ?`,
    ).run(now(), bindingId, reportId);
  }

  markReportRejected(bindingId: string, reportId: string, error: string): void {
    // Terminal: the report can never be applied (e.g. it contradicts its
    // binding), so redelivery skips it and the reason stays on record.
    this.db.prepare(
      `UPDATE reports SET delivery_state = 'rejected', delivery_error = ?
       WHERE binding_id = ? AND report_id = ? AND delivery_state <> 'processed'`,
    ).run(error.slice(0, 1024), bindingId, reportId);
  }

  ackReport(bindingId: string, reportId: string): { ok: boolean; error?: string } {
    // processed_at is written once (coalesce) and a missing delivered_at is
    // backfilled, since an ack implies the report reached its destination.
    const res = this.db.prepare(
      `UPDATE reports SET
         delivery_state = 'processed',
         processed_at = COALESCE(processed_at, ?),
         delivered_at = COALESCE(delivered_at, ?),
         delivery_error = NULL
       WHERE binding_id = ? AND report_id = ?`,
    ).run(now(), now(), bindingId, reportId);
    if (Number(res.changes) !== 1) return { ok: false, error: `unknown report ${reportId}` };
    return { ok: true };
  }

}

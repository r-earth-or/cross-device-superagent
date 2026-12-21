import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./store/schema.js";
import { MetaStore, type StoredProjectSummary } from "./store/meta.js";
import { WorkerStore } from "./store/workers.js";
import { TaskStore } from "./store/tasks.js";
import { ExecutionStore } from "./store/execution.js";
import { DialogueStore } from "./store/dialogue.js";
import { RouterInboxStore } from "./store/router-inbox.js";
import { CoordinationGraphStore } from "./store/graphs.js";
import type { DispatchRow, PlannedStepStatus, StoreContext } from "./store/types.js";
import type { RunActivity, RunProgressBody, RunProgressEntry } from "../protocol/worker-ws.js";
import type { TaskStatus } from "./dispatch-state.js";

export interface StoredProgressEntry extends RunProgressEntry {
  seq: number;
  receivedAt: string;
}

const PROGRESS_MAX_ENTRIES = 50;
const PROGRESS_MAX_DISPATCHES = 256;

export {
  MAIN_DIALOGUE_KEY,
  WORKER_CANCELLED_SUMMARY,
  type BindingRow,
  type DispatchRow,
  type ReportRow,
  type RouterEventRow,
  type TaskRow,
  type WorkerRow,
} from "./store/types.js";
export type { StoredProjectSummary } from "./store/meta.js";

/**
 * The center's SQLite persistence facade. The public surface is unchanged
 * from the original single-class store; internally each domain module owns
 * one group of tables:
 *
 * - store/schema.ts — DDL
 * - store/meta.ts — meta key-values, plugin disable flags, device catalog
 * - store/workers.ts — worker registrations and presence
 * - store/tasks.ts — task rows, filtering, archival
 * - store/execution.ts — the consistency core: dispatches, push acks,
 *   bindings, reports
 * - store/dialogue.ts — console dialogue streams and the request ledger
 * - store/router-inbox.ts — the main agent's persisted inbox
 * - store/graphs.ts — coordination graph persistence and the session tree
 *
 * Transaction boundaries are unchanged: transaction() still serializes every
 * write through BEGIN IMMEDIATE with savepoints for nesting, and domains
 * compose inside the same transaction exactly as the single class did.
 */
export class CenterStore {
  /** Internal: shared with the domain modules under store/. */
  readonly db: DatabaseSync;
  private readonly openedAt = Date.now();
  private workerPresence: (workerId: string) => boolean = () => false;
  // Transient observations only. A heartbeat cannot change dispatch state or
  // prove completion. Scope every lookup to the owning worker's current socket.
  private readonly activity = new Map<string, { at: number; runs: Map<string, RunActivity> }>();

  setRunActivity(workerId: string, runs: RunActivity[]): void {
    if (!runs.length) this.activity.delete(workerId);
    else this.activity.set(workerId, { at: Date.now(), runs: new Map(runs.map(run => [run.dispatchId, run])) });
  }

  runActivity(dispatch: Pick<DispatchRow, "dispatchId" | "workerId" | "status">) {
    if (!dispatch.workerId || !["claimed", "started"].includes(dispatch.status)) return undefined;
    const snapshot = this.activity.get(dispatch.workerId);
    const run = snapshot?.runs.get(dispatch.dispatchId);
    if (!snapshot || !run || Date.now() - snapshot.at > 90_000) return undefined;
    return { ...run, observedAt: new Date(snapshot.at).toISOString() };
  }

  /**
   * Persist one progress batch. Batches are ordered per epoch (one execution
   * attempt); a Worker that re-attaches after a restart starts a new epoch at
   * seq 0, so its progress is not mistaken for a replay.
   */
  appendRunProgress(workerId: string, body: RunProgressBody): boolean {
    const dispatch = this.getDispatch(body.dispatchId);
    if (!dispatch || dispatch.claimedBy !== workerId || !["claimed", "started"].includes(dispatch.status)) {
      return false;
    }
    const accepted = this.transaction(() => {
      const last = this.db.prepare(
        "SELECT MAX(seq) AS seq FROM run_progress WHERE dispatch_id = ? AND epoch = ?",
      ).get(body.dispatchId, body.epoch) as { seq: number | null } | undefined;
      if (last?.seq !== null && last?.seq !== undefined && body.seq <= last.seq) return false;
      const receivedAt = new Date().toISOString();
      const insert = this.db.prepare(
        "INSERT INTO run_progress (dispatch_id, epoch, seq, entry, received_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const entry of body.entries) {
        insert.run(body.dispatchId, body.epoch, body.seq, JSON.stringify(entry), receivedAt);
      }
      this.db.prepare(`DELETE FROM run_progress WHERE dispatch_id = ? AND id NOT IN (
        SELECT id FROM run_progress WHERE dispatch_id = ? ORDER BY id DESC LIMIT ${PROGRESS_MAX_ENTRIES})`)
        .run(body.dispatchId, body.dispatchId);
      return true;
    });
    if (!accepted) return false;
    this.pruneRunProgress();
    const snapshot = this.activity.get(workerId);
    const run = snapshot?.runs.get(body.dispatchId);
    if (snapshot && run) {
      snapshot.at = Date.now();
      if (body.activeTool !== undefined) run.activeTool = body.activeTool;
      else delete run.activeTool;
      if (body.elapsedMs !== undefined) run.elapsedMs = body.elapsedMs;
      if (body.leaseRemainingMs !== undefined) run.leaseRemainingMs = body.leaseRemainingMs;
    }
    return true;
  }

  private progressPrunedAt = 0;

  /** Keep progress for the most recent dispatches only (checked at most once a minute). */
  private pruneRunProgress(): void {
    if (Date.now() - this.progressPrunedAt < 60_000) return;
    this.progressPrunedAt = Date.now();
    this.db.prepare(`DELETE FROM run_progress WHERE dispatch_id NOT IN (
      SELECT dispatch_id FROM run_progress GROUP BY dispatch_id ORDER BY MAX(id) DESC LIMIT ${PROGRESS_MAX_DISPATCHES})`).run();
  }

  private progressRows(dispatchId: string, afterId: number): (StoredProgressEntry & { id: number })[] {
    const rows = this.db.prepare(
      "SELECT id, seq, entry, received_at FROM run_progress WHERE dispatch_id = ? AND id > ? ORDER BY id",
    ).all(dispatchId, afterId) as { id: number; seq: number; entry: string; received_at: string }[];
    return rows.map(row => ({
      ...(JSON.parse(row.entry) as RunProgressEntry), seq: row.seq, receivedAt: row.received_at, id: row.id,
    }));
  }

  runProgress(dispatchId: string): StoredProgressEntry[] {
    return this.progressRows(dispatchId, 0).map(({ id: _id, ...entry }) => entry);
  }

  /** Progress received after `afterCursor`; pass the returned cursor next time. */
  runProgressSince(dispatchId: string, afterCursor: number): { entries: StoredProgressEntry[]; cursor: number } {
    const rows = this.progressRows(dispatchId, afterCursor);
    return {
      entries: rows.map(({ id: _id, ...entry }) => entry),
      cursor: rows.length ? rows[rows.length - 1]!.id : afterCursor,
    };
  }

  private readonly metaStore: MetaStore;
  private readonly workerStore: WorkerStore;
  private readonly taskStore: TaskStore;
  private readonly executionStore: ExecutionStore;
  private readonly dialogueStore: DialogueStore;
  private readonly routerInboxStore: RouterInboxStore;
  private readonly graphStore: CoordinationGraphStore;

  constructor(stateDir: string) {
    this.db = openDatabase(stateDir);
    const ctx: StoreContext = { db: this.db, store: this };
    this.metaStore = new MetaStore(ctx);
    this.workerStore = new WorkerStore(ctx);
    this.taskStore = new TaskStore(ctx);
    this.executionStore = new ExecutionStore(ctx);
    this.dialogueStore = new DialogueStore(ctx);
    this.routerInboxStore = new RouterInboxStore(ctx);
    this.graphStore = new CoordinationGraphStore(ctx);
  }

  setWorkerPresence(isOnline: (workerId: string) => boolean): void {
    this.workerPresence = isOnline;
  }

  /** Internal: presence probe shared with the workers domain. */
  workerOnline(workerId: string): boolean {
    return this.workerPresence(workerId);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  transaction<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? "SAVEPOINT center_write" : "BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec(nested ? "RELEASE center_write" : "COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec(nested ? "ROLLBACK TO center_write; RELEASE center_write" : "ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  // --- meta, plugin disable flags, catalog ---
  getMeta(key: string) { return this.metaStore.getMeta(key); }
  setMeta(key: string, value: string) { return this.metaStore.setMeta(key, value); }
  deleteMeta(key: string) { return this.metaStore.deleteMeta(key); }
  isPluginDisabled(workerId: string, pluginId: string) { return this.metaStore.isPluginDisabled(workerId, pluginId); }
  setPluginDisabled(workerId: string, pluginId: string, disabled: boolean) {
    return this.metaStore.setPluginDisabled(workerId, pluginId, disabled);
  }
  getDeviceName(workerId: string) { return this.metaStore.getDeviceName(workerId); }
  getDeviceNames() { return this.metaStore.getDeviceNames(); }
  setDeviceName(workerId: string, name: string | null) { return this.metaStore.setDeviceName(workerId, name); }
  getDeviceNote(workerId: string) { return this.metaStore.getDeviceNote(workerId); }
  setDeviceNote(workerId: string, note: string | null) { return this.metaStore.setDeviceNote(workerId, note); }
  getProjectNames() { return this.metaStore.getProjectNames(); }
  setProjectName(workerId: string, workspacePath: string, name: string | null) {
    return this.metaStore.setProjectName(workerId, workspacePath, name);
  }
  getProjectSummary(workerId: string, workspacePath: string) { return this.metaStore.getProjectSummary(workerId, workspacePath); }
  listProjectSummaries(workerId: string) { return this.metaStore.listProjectSummaries(workerId); }
  upsertProjectSummary(workerId: string, workspacePath: string, summary: StoredProjectSummary) {
    return this.metaStore.upsertProjectSummary(workerId, workspacePath, summary);
  }
  deleteProjectSummary(workerId: string, workspacePath: string) { return this.metaStore.deleteProjectSummary(workerId, workspacePath); }
  failInterruptedProjectSummaries() { return this.metaStore.failInterruptedProjectSummaries(); }
  catalog() { return this.metaStore.catalog(); }

  // --- workers ---
  upsertWorker(reg: Parameters<WorkerStore["upsertWorker"]>[0]) { return this.workerStore.upsertWorker(reg); }
  listWorkers() { return this.workerStore.listWorkers(); }
  getWorker(workerId: string) { return this.workerStore.getWorker(workerId); }
  touchWorker(workerId: string) { return this.workerStore.touchWorker(workerId); }
  hasActiveDispatchesForWorker(workerId: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM dispatches WHERE (worker_id = ? OR claimed_by = ?) AND status IN ('claimed', 'started') LIMIT 1",
    ).get(workerId, workerId));
  }
  deleteWorker(workerId: string): boolean {
    const removed = this.transaction(() => this.workerStore.deleteWorker(workerId));
    this.activity.delete(workerId);
    return removed;
  }

  // --- tasks ---
  createTask(text: string, rootId?: string) { return this.taskStore.createTask(text, rootId); }
  getTask(taskId: string) { return this.taskStore.getTask(taskId); }
  listTasks() { return this.taskStore.listTasks(); }
  listRootTasks() { return this.taskStore.listRootTasks(); }
  setArchived(taskId: string, archived: boolean) { return this.taskStore.setArchived(taskId, archived); }
  listTasksFiltered(filter: { status?: string; archived?: boolean; q?: string }) {
    return this.taskStore.listTasksFiltered(filter);
  }
  /** Shared status mutation used across domains. */
  updateTaskStatus(taskId: string, status: TaskStatus, summary?: string | null) {
    return this.taskStore.updateTaskStatus(taskId, status, summary);
  }

  // --- execution core: dispatches, push acks, bindings, reports ---
  sweepStaleInFlight() { return this.executionStore.sweepStaleInFlight(this.openedAt); }
  revisePlannedTask(taskId: string, status: PlannedStepStatus, allowCancellingWaiting = false) {
    return this.executionStore.revisePlannedTask(taskId, status, allowCancellingWaiting);
  }
  /** Planned-step dispatch status update. */
  setUnpushedDispatchStatus(dispatchId: string, status: PlannedStepStatus) {
    return this.executionStore.setUnpushedDispatchStatus(dispatchId, status);
  }
  requestDispatchCancel(dispatchId: string) { return this.executionStore.requestDispatchCancel(dispatchId); }
  pendingCancels(workerId: string) { return this.executionStore.pendingCancels(workerId); }
  getDispatch(dispatchId: string) { return this.executionStore.getDispatch(dispatchId); }
  dispatchesForTask(taskId: string) { return this.executionStore.dispatchesForTask(taskId); }
  activeInFlightDispatches() { return this.executionStore.activeInFlightDispatches(); }
  createDispatch(input: Parameters<ExecutionStore["createDispatch"]>[0]) { return this.executionStore.createDispatch(input); }
  pendingPush(workerId: string) { return this.executionStore.pendingPush(workerId); }
  reservePush(workerId: string, dispatchId: string) { return this.executionStore.reservePush(workerId, dispatchId); }
  acknowledgePush(workerId: string, dispatchId: string) { return this.executionStore.acknowledgePush(workerId, dispatchId); }
  pushAcknowledgedAt(dispatchId: string) { return this.executionStore.pushAcknowledgedAt(dispatchId); }
  pushAcknowledgedMap(dispatchIds: string[]) { return this.executionStore.pushAcknowledgedMap(dispatchIds); }
  pushesToReconcile(workerId: string, journalEpoch?: string) {
    return this.executionStore.pushesToReconcile(workerId, journalEpoch);
  }
  markPushUncertain(workerId: string, dispatchId: string) { return this.executionStore.markPushUncertain(workerId, dispatchId); }
  markStarted(workerId: string, input: Parameters<ExecutionStore["markStarted"]>[1]) {
    return this.executionStore.markStarted(workerId, input);
  }
  markResult(workerId: string, input: Parameters<ExecutionStore["markResult"]>[1]) {
    return this.executionStore.markResult(workerId, input);
  }
  getBinding(bindingId: string) { return this.executionStore.getBinding(bindingId); }
  bindingsForTask(taskId: string) { return this.executionStore.bindingsForTask(taskId); }
  dispatchesForSession(workerId: string, pluginId: string, sessionId: string) {
    return this.executionStore.dispatchesForSession(workerId, pluginId, sessionId);
  }
  saveReport(report: Parameters<ExecutionStore["saveReport"]>[0], workerId: string) {
    return this.executionStore.saveReport(report, workerId);
  }
  reportsForTask(taskId: string) { return this.executionStore.reportsForTask(taskId); }
  markReportDelivered(bindingId: string, reportId: string) {
    return this.executionStore.markReportDelivered(bindingId, reportId);
  }
  markReportRejected(bindingId: string, reportId: string, error: string) {
    return this.executionStore.markReportRejected(bindingId, reportId, error);
  }
  ackReport(bindingId: string, reportId: string) { return this.executionStore.ackReport(bindingId, reportId); }

  // --- console dialogue and request ledger ---
  saveDialogue(taskId: string | null, entries: Parameters<DialogueStore["saveDialogue"]>[1]) {
    return this.dialogueStore.saveDialogue(taskId, entries);
  }
  dialogueSequence(taskId: string | null, entryId: string) { return this.dialogueStore.dialogueSequence(taskId, entryId); }
  consoleHistory(query: Parameters<DialogueStore["consoleHistory"]>[0]) { return this.dialogueStore.consoleHistory(query); }
  getConsoleRequest(requestId: string) { return this.dialogueStore.getConsoleRequest(requestId); }
  saveConsoleRequest(requestId: string, payload: string, taskId: string) {
    return this.dialogueStore.saveConsoleRequest(requestId, payload, taskId);
  }

  // --- main-agent persisted inbox ---
  saveRouterEvent(id: string, kind: string, body: unknown) { return this.routerInboxStore.saveRouterEvent(id, kind, body); }
  getRouterEvent(id: string) { return this.routerInboxStore.getRouterEvent(id); }
  nextRouterEvent() { return this.routerInboxStore.nextRouterEvent(); }
  routerInboxBoundary() { return this.routerInboxStore.routerInboxBoundary(); }
  markProgressReportsProcessed(boundary: number) { return this.routerInboxStore.markProgressReportsProcessed(boundary); }
  markRouterEventProcessed(id: string) { return this.routerInboxStore.markRouterEventProcessed(id); }
  pendingRouterReports() { return this.routerInboxStore.pendingRouterReports(); }
  routerEventsSince(limit?: number) { return this.routerInboxStore.routerEventsSince(limit); }

  // --- coordination graph persistence ---
  readCoordination(taskId: string) { return this.graphStore.readCoordination(taskId); }
  saveCoordination(rootId: string, state: string) { return this.graphStore.saveCoordination(rootId, state); }
  coordinationRoots() { return this.graphStore.coordinationRoots(); }
  childTaskIds(rootId: string) { return this.graphStore.childTaskIds(rootId); }
  isChildTask(taskId: string) { return this.graphStore.isChildTask(taskId); }
  sessionsForRootTask(rootId: string) { return this.graphStore.sessionsForRootTask(rootId); }
}

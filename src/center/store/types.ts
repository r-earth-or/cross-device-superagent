import type { DatabaseSync } from "node:sqlite";
import type { DispatchAttachment, Register, WorkerRuntime, WorkBrief } from "../../protocol/index.js";
import type { DispatchStatus, TaskStatus } from "../dispatch-state.js";
import type { CenterStore } from "../store.js";

export interface WorkerRow {
  workerId: string;
  hostname: string;
  plugins: Register["plugins"];
  protocolVersion: number;
  registeredAt: string;
  lastSeenAt: string;
  online: boolean;
  /** Worker build and platform from its last registration. */
  runtime: WorkerRuntime | null;
}

export interface TaskRow {
  taskId: string;
  text: string;
  status: TaskStatus;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface DispatchRow {
  dispatchId: string;
  taskId: string;
  workerId: string | null;
  claimedBy: string | null;
  pluginId: string;
  goal: string;
  brief: WorkBrief | null;
  resumeBindingId: string | null;
  nativeSessionId?: string;
  /** User attachments the worker pulls before running; null when none. */
  attachments: DispatchAttachment[] | null;
  status: DispatchStatus;
  cancelRequestedAt: string | null;
  createdAt: string;
  claimedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  resultSummary: string | null;
  waitingReportId: string | null;
  uncertaintyConfirmedAt: string | null;
}

export interface BindingRow {
  bindingId: string;
  dispatchId: string;
  taskId: string;
  harnessSessionRef: string;
  createdAt: string;
}

export interface ReportRow {
  reportId: string;
  bindingId: string;
  harnessSessionRef: string;
  dispatchId: string | null;
  taskId: string | null;
  kind: string;
  body: unknown;
  receivedAt: string;
  deliveryState: string;
  deliveredAt: string | null;
  processedAt: string | null;
  deliveryError: string | null;
}

export interface RouterEventRow {
  id: string;
  kind: string;
  body: unknown;
  createdAt: string;
  processedAt: string | null;
}

export type PushOutcome =
  | { ok: true; taskId: string; duplicate?: boolean }
  | { ok: false; error: string };

export const ONLINE_WINDOW_MS = 60_000;
export const UNVERIFIED_WORKER_OUTCOME = "worker cannot verify the outcome of this dispatch";
export const WORKER_CANCELLED_SUMMARY = "cancelled by user";
export const PLANNED_STEP_REASONS = { held: "Paused for task revision", cancelled: "Cancelled by coordinator" } as const;
export type PlannedStepStatus = keyof typeof PLANNED_STEP_REASONS;

/**
 * The main conversation is one global stream keyed by this sentinel instead of
 * NULL: UNIQUE(task_id, entry_id) treats real NULLs as distinct, which would
 * break the per-entry dedupe the stream relies on.
 */
export const MAIN_DIALOGUE_KEY = "";

export function now(): string {
  return new Date().toISOString();
}

/**
 * The context every store domain shares: the raw database handle plus the
 * facade, for the few operations that genuinely span domains (a dispatch
 * receipt updates its task row; a catalog entry layers center-side disable
 * flags over worker declarations). Domains never reach into each other
 * directly, so the facade stays the single composition point.
 */
export interface StoreContext {
  db: DatabaseSync;
  store: CenterStore;
}

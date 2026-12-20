import type { Result, Started } from "../protocol/index.js";

type ExecutionStatus = Result["status"] | "execution_unknown" | "held" | "cancelled";
export type TaskStatus = "pending" | "planning_failed" | "dispatched" | "running" | "coordination_stalled" | ExecutionStatus;
export type DispatchStatus = "pending" | "claimed" | "started" | ExecutionStatus;

interface DispatchState {
  status: DispatchStatus;
  resultSummary: string | null;
  waitingReportId: string | null;
}

interface BoundSession {
  bindingId: string;
  harnessSessionRef: string;
}

export function decideStart(status: DispatchStatus, existing: BoundSession | undefined, input: Started):
  { action: "apply" | "duplicate" } | { action: "reject"; error: string } {
  if (existing) {
    return existing.bindingId === input.bindingId && existing.harnessSessionRef === input.harnessSessionRef
      ? { action: "duplicate" }
      : { action: "reject", error: "dispatch already has a different binding" };
  }
  if (status !== "claimed" && status !== "started" && status !== "execution_unknown") {
    return { action: "reject", error: `dispatch is ${status}` };
  }
  return { action: "apply" };
}

export function decideResult(dispatch: DispatchState, result: Result, verifiedBinding: boolean):
  { action: "apply" | "duplicate" } | { action: "reject"; error: string } {
  if (dispatch.status === "completed" || dispatch.status === "failed" || dispatch.status === "waiting" || dispatch.status === "cancelled") {
    if (dispatch.status === result.status && dispatch.resultSummary === result.summary &&
        dispatch.waitingReportId === (result.status === "waiting" ? result.reportId : null)) {
      return { action: "duplicate" };
    }
    return { action: "reject", error: `dispatch already ${dispatch.status} with a different result` };
  }
  if (dispatch.status !== "claimed" && dispatch.status !== "started" && dispatch.status !== "execution_unknown") {
    return { action: "reject", error: `dispatch already ${dispatch.status}` };
  }
  // Setup can fail or cancel before a binding has been published.
  if (result.status !== "failed" && result.status !== "cancelled" && !verifiedBinding) {
    const error = result.status === "waiting"
      ? "waiting result requires an observed native start"
      : "dispatch not started; cannot accept a completed result";
    return { action: "reject", error };
  }
  return { action: "apply" };
}

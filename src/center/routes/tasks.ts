import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { submitSchema, taskReplySchema } from "../../protocol/index.js";
import type { CenterStore } from "../store.js";
import type { PiBridge } from "../pi.js";
import { json, readBody } from "../http-helpers.js";

export interface TaskRouteContext {
  store: CenterStore;
  pi: PiBridge;
}

/**
 * The CLI task endpoints: submit (a user message for the router), question
 * replies, and the task detail audit view shared between the bare CLI route
 * and /console/tasks/:id. Authentication is enforced by the server bootstrap.
 * Returns true when the request was handled.
 */
export async function handleTaskRoutes(
  ctx: TaskRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
): Promise<boolean> {
  const { store, pi } = ctx;

  // POST /tasks — CLI submit. The text is a user message for the
  // main agent, not a pre-planned task; the router decides what it becomes.
  if (method === "POST" && segments.length === 1 && segments[0] === "tasks") {
    const body = await readBody(req);
    const parsed = submitSchema.safeParse(body);
    if (!parsed.success) {
      json(res, 400, { error: "invalid submit body", issues: parsed.error.issues });
      return true;
    }
    const requestId = randomUUID();
    const receipt = pi.postMessage({ requestId, text: parsed.data.text, source: "cli-submit", newTask: true });
    if (!receipt.ok) {
      json(res, receipt.status, { error: receipt.error });
      return true;
    }
    // Routing is asynchronous: no task exists yet. The event id lets a
    // script correlate the submission with what the router creates; the
    // task appears in the task list (`superagent tasks`) once established.
    json(res, 202, {
      requestId,
      eventId: `user_message:${requestId}`,
      accepted: true,
      routing: "the main agent creates the task asynchronously; list it with `superagent tasks`",
    });
    return true;
  }

  // POST /tasks/:id/reply — CLI answer to a pending question. Routed through
  // the console message path so the reply reaches the task's watcher.
  if (method === "POST" && segments.length === 3 && segments[0] === "tasks" && segments[2] === "reply") {
    const parsed = taskReplySchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid reply body" });
      return true;
    }
    const taskId = segments[1];
    if (!store.getTask(taskId)) {
      json(res, 404, { error: "unknown task" });
      return true;
    }
    const { text, requestId, questionId } = parsed.data;
    // An unspecified questionId resolves to the task's single pending
    // question, preserving the CLI's original reply ergonomics. Resolution
    // must stay stable across replays: the first answer consumes the
    // question, so a duplicate requestId is resolved against the question
    // it originally answered (found by its reply event id) rather than
    // failing the pending-count check.
    let resolvedQuestionId = questionId;
    if (!resolvedQuestionId) {
      const questions = pi.dialogue(taskId).questions;
      const pending = questions.filter(question => !question.replyPending);
      const answered = pi.snapshot(taskId)?.events
        .find(event => event.id === `reply:${requestId}` && event.kind === "user_reply");
      const answeredId = (answered?.body as { questionId?: string } | undefined)?.questionId;
      if (answeredId && questions.some(question => question.id === answeredId)) {
        resolvedQuestionId = answeredId;
      } else if (pending.length === 1) {
        resolvedQuestionId = pending[0].id;
      } else {
        json(res, 409, { error: "choose one pending questionId from this task" });
        return true;
      }
    }
    const receipt = pi.postMessage({ requestId, text, taskId, questionId: resolvedQuestionId, source: "cli" });
    if (!receipt.ok) {
      json(res, 409, { error: receipt.error });
      return true;
    }
    json(res, 202, { taskId: receipt.taskId, requestId });
    return true;
  }

  return false;
}

/**
 * GET /tasks/:id and GET /console/tasks/:id — the task audit view: status,
 * dispatches, bindings, reports, the coordination snapshot and the task flow.
 */
export function handleTaskDetail(
  ctx: TaskRouteContext,
  res: ServerResponse,
  taskId: string,
): boolean {
  const { store, pi } = ctx;
  const task = store.getTask(taskId);
  if (!task) {
    json(res, 404, { error: `unknown task ${taskId}` });
    return true;
  }
  const coordination = pi.snapshot(taskId);
  const taskIds = [taskId, ...store.childTaskIds(taskId)];
  const rawDispatches = taskIds.flatMap(id => store.dispatchesForTask(id));
  const ackMap = store.pushAcknowledgedMap(rawDispatches.map(d => d.dispatchId));
  const dispatches = rawDispatches.map(d => ({
    dispatchId: d.dispatchId,
    taskId: d.taskId,
    workerId: d.workerId,
    claimedBy: d.claimedBy,
    pluginId: d.pluginId,
    status: d.status,
    workerOnline: d.workerId ? store.workerOnline(d.workerId) : undefined,
    activity: store.runActivity(d),
    progress: store.runProgress(d.dispatchId),
    createdAt: d.createdAt,
    claimedAt: d.claimedAt,
    acknowledgedAt: ackMap.get(d.dispatchId) ?? null,
    startedAt: d.startedAt,
    finishedAt: d.finishedAt,
    resultSummary: d.resultSummary,
    waitingReportId: d.waitingReportId,
    uncertaintyConfirmedAt: d.uncertaintyConfirmedAt,
  }));
  const dispatchById = new Map(dispatches.map(dispatch => [dispatch.dispatchId, dispatch]));
  const bindings = taskIds.flatMap(id => store.bindingsForTask(id)).map(b => ({
    taskId: b.taskId,
    bindingId: b.bindingId,
    dispatchId: b.dispatchId,
    workerId: dispatchById.get(b.dispatchId)?.workerId,
    pluginId: dispatchById.get(b.dispatchId)?.pluginId,
    harnessSessionRef: b.harnessSessionRef,
    createdAt: b.createdAt,
  }));
  const reports = taskIds.flatMap(id => store.reportsForTask(id)).map(r => ({
    taskId: r.taskId,
    dispatchId: r.dispatchId,
    reportId: r.reportId,
    bindingId: r.bindingId,
    harnessSessionRef: r.harnessSessionRef,
    kind: r.kind,
    body: r.body,
    receivedAt: r.receivedAt,
    deliveryState: r.deliveryState,
    deliveredAt: r.deliveredAt,
    processedAt: r.processedAt,
    deliveryError: r.deliveryError,
  }));
  const step = coordination?.rootId !== taskId ? coordination?.steps.find(item => item.childId === taskId) : undefined;
  const status = step?.evidence || step?.cancelled || step?.held ? step.state : task.status;
  const summary = step?.dispatchStatus === "waiting" && step.evidence ? step.evidence : task.summary;
  json(res, 200, {
    taskId: task.taskId,
    text: task.text,
    status,
    summary,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    archived: task.archivedAt !== null,
    dispatches,
    bindings,
    reports,
    coordination,
    conversation: store.consoleHistory({ taskId: coordination?.rootId ?? taskId, limit: 100 }).messages,
    questions: pi.dialogue(taskId).questions.map(({ sequence: _sequence, ...question }) => question),
    watcher: pi.watcherStatus(taskId),
    pi: {
      ready: pi.ready,
      sessionId: pi.sessionId,
      sessionFile: pi.sessionFile,
      unavailableReason: pi.unavailableReason,
    },
  });
  return true;
}

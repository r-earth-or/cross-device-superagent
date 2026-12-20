import { randomUUID } from "node:crypto";
import { QUIET_REPORT_KINDS } from "../../protocol/index.js";
import type { CatalogSessionAppend, MessageAttachment, ResolvedConsoleMessage } from "../../protocol/console.js";
import type { CenterStore, ReportRow, StoredProgressEntry } from "../store.js";
import {
  appendEvent, nextEvent, readGraph, reopenGraph, updateRootStatus, writeGraph,
} from "./graph-io.js";
import { buildDialogue, ensureConversation, logMessage } from "./views.js";
import { inFlightWorkers, resolveUncertainty } from "./steps.js";
import { hasText, ReplyConflict, type ConsoleReceipt, type Graph, type LiveQuestionBody, type Waiting, type WatcherReport } from "./types.js";
import type { RunQuestionBody } from "../../protocol/worker-ws.js";
import { clearWatcherFailureKeys } from "../pi/watchers.js";

export function appendNativeSession(store: CenterStore, input: CatalogSessionAppend & { sessionId: string; title?: string | null }) {
  const { requestId, workerId, pluginId, workspace, sessionId, text } = input;
  const payload = JSON.stringify({ source: "native-append", workerId, pluginId, workspace, sessionId, text });
  try {
    return store.transaction(() => {
      const receipt = store.getConsoleRequest(requestId);
      if (receipt) {
        if (receipt.payload !== payload) throw new ReplyConflict("此请求已用于另一条消息");
        return { ok: true as const, taskId: receipt.taskId, requestId, duplicate: true };
      }
      const history = store.dispatchesForSession(workerId, pluginId, sessionId);
      if (history.some(item => ["pending", "claimed", "started", "execution_unknown"].includes(item.status))) {
        throw new ReplyConflict("此会话正在执行或有待确认的派工");
      }
      if (history[0]?.status === "waiting") throw new ReplyConflict("此会话有待答复的问题，请从任务问题卡片回复");
      const previous = history.find(item => item.bindingId && item.status === "completed");
      const priorGraph = previous && readGraph(store, previous.taskId);
      const resume = priorGraph && !store.getMeta(`watcher.${priorGraph.rootId}.failed`) &&
        priorGraph.steps.length < 64 && priorGraph.steps.some(step => step.childId === previous.taskId);
      const title = `续聊 · ${input.title?.split("\n")[0]?.trim().slice(0, 100) || sessionId.slice(0, 8)}`;
      const root: Graph = resume ? priorGraph : {
        rootId: store.createTask(title).taskId, steps: [], events: [], conversation: [],
      };
      reopenGraph(root);
      const task = store.createTask(text, root.rootId);
      const resumeBindingId = resume ? previous.bindingId ?? undefined : undefined;
      const brief = { operation: "reply" as const, workspace, scope: "用户选中的原生会话",
        completion: "处理追加的用户消息", evidence: "原生会话的回复或结果" };
      const dispatch = store.createDispatch({ taskId: task.taskId, workerId, pluginId, goal: text, brief,
        ...(resumeBindingId ? { resumeBindingId } : { nativeSessionId: sessionId }) });
      if (!dispatch.ok) throw new ReplyConflict(dispatch.error);
      root.steps.push({ id: `append-${requestId}`, workerId, pluginId, goal: text, brief, dependsOn: [],
        ...(resumeBindingId ? { resumeBindingId } : { nativeSessionId: sessionId }), childId: task.taskId, cancelled: false, held: false });
      const message = { id: `native-append:${requestId}`, role: "user" as const, kind: "message" as const,
        text, source: "web", createdAt: new Date().toISOString() };
      logMessage(store, root, message);
      store.saveDialogue(null, [message]);
      updateRootStatus(store, root);
      writeGraph(store, root);
      store.saveConsoleRequest(requestId, payload, root.rootId);
      return { ok: true as const, taskId: root.rootId, requestId, duplicate: false };
    });
  } catch (error) {
    if (error instanceof ReplyConflict) return { ok: false as const, error: error.message };
    throw error;
  }
}

/**
 * Event intake: everything that appends events to a coordination graph or the
 * main inbox — console user messages, router-driven operations (create task,
 * forward, answer question, cancel), worker reports and dispatch results.
 * All persistence keeps the original ordering: events are persisted inside
 * one transaction before any wake happens outside it.
 */

export function stallTask(store: CenterStore, rootId: string, eventId: string, attempts: number, reason: string): void {
  store.transaction(() => {
    const graph = readGraph(store, rootId);
    if (!graph || nextEvent(graph)?.id !== eventId) return;
    const since = graph.stalled?.eventId === eventId ? graph.stalled.since : new Date().toISOString();
    graph.stalled = { eventId, attempts, reason, since };
    updateRootStatus(store, graph);
    writeGraph(store, graph);
  });
}

export function beginGraph(store: CenterStore, taskId: string, brief: unknown, eventId = "submit"): string | null {
  const graph = readGraph(store, taskId);
  if (graph) return graph.rootId;
  const task = store.getTask(taskId);
  if (!task || task.status !== "pending" || store.dispatchesForTask(taskId).length) return null;
  writeGraph(store, {
    rootId: taskId,
    steps: [],
    events: [{ id: eventId, kind: "brief", body: brief, wake: true, processed: false }],
  });
  return taskId;
}

/**
 * Every free-text console message goes to the main agent's
 * persisted inbox; the router alone decides whether it is conversation or
 * task work. A message carrying a questionId is the explicit structured
 * answer to a question card and goes straight to the owning task's watcher
 * as user_reply (a copy is logged into the main stream for context).
 * Persisted before any wake; the requestId ledger keeps replays idempotent.
 */
export function postMessage(store: CenterStore, input: ResolvedConsoleMessage): ConsoleReceipt {
  const source = input.source ?? "console";
  const attachments = input.attachments?.length ? input.attachments : undefined;
  const payload = JSON.stringify([input.taskId ?? null, input.questionId ?? null, source, input.text, !!input.newTask,
    ...(attachments ? [attachments.map(attachment => attachment.id)] : [])]);
  return store.transaction(() => {
    const previous = store.getConsoleRequest(input.requestId);
    if (previous) {
      if (previous.payload !== payload) return { ok: false as const, status: 409 as const, error: "requestId already used with a different message" };
      return {
        ok: true as const, requestId: input.requestId, duplicate: true,
        ...(previous.taskId && { taskId: previous.taskId }),
      };
    }
    // The receipt taskId is a client-sequencing hint. It is absent whenever
    // the message carries no task hint; routing is async, so no task id
    // exists to report yet.
    const receiptTaskId = input.taskId || undefined;
    if (input.questionId) {
      const rootId = input.taskId!;
      const task = store.getTask(rootId);
      const graph = readGraph(store, rootId);
      if (!task || !graph || graph.rootId !== rootId || store.isChildTask(rootId)) {
        return { ok: false as const, status: 404 as const, error: "unknown root task" };
      }
      if (store.getMeta(`watcher.${rootId}.failed`)) {
        // The watcher is terminally failed: accepting the answer would queue
        // it into a graph nobody processes. Refuse honestly instead.
        return { ok: false as const, status: 409 as const, error: "the task's watcher has failed terminally; the question can no longer be answered" };
      }
      const view = buildDialogue(store, rootId);
      const question = view.questions.find(question => question.id === input.questionId);
      if (!question) {
        const known = view.conversation.some(message => message.kind === "question" && message.questionId === input.questionId);
        return { ok: false as const, status: (known ? 409 : 404) as 409 | 404, error: known ? "question is no longer pending" : "unknown question" };
      }
      if (question.replyPending) return { ok: false as const, status: 409 as const, error: "an answer is already queued for this question" };
      try {
        replyToTask(store, rootId, input.text, input.requestId, input.questionId, source, attachments);
      } catch (error) {
        if (error instanceof ReplyConflict) return { ok: false as const, status: 409 as const, error: error.message };
        throw error;
      }
      // The main agent sees the answer in passing the next time it wakes.
      store.saveDialogue(null, [{ id: `answer-note:${input.requestId}`, role: "user", kind: "message",
        text: input.text, createdAt: new Date().toISOString(), source, requestId: input.requestId,
        questionId: input.questionId }]);
    } else {
      if (input.taskId) {
        const task = store.getTask(input.taskId);
        const graph = readGraph(store, input.taskId);
        if (!task || store.isChildTask(input.taskId) || (graph && graph.rootId !== input.taskId)) {
          return { ok: false as const, status: 404 as const, error: "unknown root task" };
        }
      }
      // Persist first, wake after: a crash before processing replays the event.
      store.saveRouterEvent(`user_message:${input.requestId}`, "user_message", {
        text: input.text,
        source,
        requestId: input.requestId,
        taskHint: input.taskId ?? null,
        supplement: source === "supplement",
        newTask: !!input.newTask,
        ...(attachments && { attachments }),
      });
      store.saveDialogue(null, [{ id: `message:${input.requestId}`, role: "user", kind: "message",
        text: input.text, createdAt: new Date().toISOString(), source, requestId: input.requestId,
        ...(attachments && { attachments }) }]);
    }
    store.saveConsoleRequest(input.requestId, payload, receiptTaskId ?? "");
    return {
      ok: true as const, requestId: input.requestId, duplicate: false,
      ...(receiptTaskId && { taskId: receiptTaskId }),
    };
  });
}

/**
 * Router decision: create one root task plus its coordination graph in the
 * same transaction. The brief event carries the structured brief and the
 * user's verbatim message; creation is keyed by the router event id so a
 * replayed decision can never create a second task.
 */
export function createTaskFromRoute(store: CenterStore, eventId: string, input: {
  title: string; brief: unknown; userText?: string; source?: string; attachments?: MessageAttachment[];
}):
  { ok: true; taskId: string; duplicate: boolean } | { ok: false; error: string } {
  return store.transaction(() => {
    const dedupeKey = `router.created.${eventId}`;
    const existing = store.getMeta(dedupeKey);
    if (existing) {
      const task = store.getTask(existing);
      if (task) return { ok: true as const, taskId: existing, duplicate: true };
    }
    const rootId = store.createTask(input.title).taskId;
    beginGraph(store, rootId, {
      brief: input.brief,
      title: input.title,
      userText: input.userText ?? null,
      source: input.source ?? "console",
      ...(input.attachments?.length && { attachments: input.attachments }),
    }, `brief:${eventId}`);
    store.setMeta(dedupeKey, rootId);
    return { ok: true as const, taskId: rootId, duplicate: false };
  });
}

/** A watcher decision's user-visible output becomes an inbox report. */
export function recordWatcherReport(store: CenterStore, report: WatcherReport): void {
  store.saveRouterEvent(`watcher_report:${report.taskId}:${randomUUID()}`, "watcher_report", report);
}

/**
 * Router decision: forward the user's verbatim message into one task's
 * coordination graph as a user_message event for the watcher. The event id
 * is keyed by the router event so a replayed decision appends nothing twice.
 */
export function forwardUserMessage(store: CenterStore, rootId: string, routerEventId: string, input: {
  text: string; note?: string; source?: string; attachments?: MessageAttachment[];
}):
  { ok: true } | { ok: false; error: string } {
  return store.transaction(() => {
    const graph = readGraph(store, rootId);
    const task = store.getTask(rootId);
    if (!graph || !task || graph.rootId !== rootId || store.isChildTask(rootId)) {
      return { ok: false as const, error: `unknown root task ${rootId}` };
    }
    // A cancelled or stalled-failed graph can be revived by forwarding a user message.
    clearWatcherFailureKeys(store, rootId);
    ensureConversation(store, graph);
    reopenGraph(graph);
    const attachments = input.attachments?.length ? input.attachments : undefined;
    appendEvent(store, graph, {
      id: `forward:${routerEventId}`, kind: "user_message",
      body: { text: input.text, note: input.note ?? null, source: input.source ?? "console", ...(attachments && { attachments }) },
      wake: true, processed: false,
    });
    logMessage(store, graph, { id: `forward:${routerEventId}`, role: "user", kind: "message",
      text: input.text, source: input.source ?? "console", ...(attachments && { attachments }) });
    if (!graph.stalled) updateRootStatus(store, graph);
    writeGraph(store, graph);
    return { ok: true as const };
  });
}

function appendQuestionReply(
  store: CenterStore,
  graph: Graph,
  input: { eventId: string; text: string; source: string; requestId?: string; questionId?: string; attachments?: MessageAttachment[]; taskIdForMatch?: string },
): { ok: true } | { ok: false; error: string } {
  if (graph.events.some(event => event.id === input.eventId)) return { ok: true };
  if (graph.cancelled) return { ok: false, error: `task ${graph.rootId} is cancelled; its questions are closed` };
  if (store.getMeta(`watcher.${graph.rootId}.failed`)) {
    return { ok: false, error: `the watcher of task ${graph.rootId} has failed terminally; the user can resubmit the request as a new task` };
  }
  if (!graph.waiting || graph.finished) return { ok: false, error: "task is not waiting for a reply" };
  const candidates = [graph.waiting, ...(graph.queuedQuestions ?? [])].filter(question => {
    if (input.questionId && question.questionId !== input.questionId) return false;
    return !input.taskIdForMatch || input.taskIdForMatch === graph.rootId ||
      (question.bindingId && store.getBinding(question.bindingId)?.taskId === input.taskIdForMatch);
  });
  if (candidates.length !== 1) return { ok: false, error: "choose one pending questionId from this task" };
  const question = candidates[0];
  if (graph.events.some(event => event.kind === "user_reply" && !event.processed &&
      (event.body as Waiting).questionId === question.questionId)) {
    return { ok: false, error: "an answer is already queued for this question" };
  }
  const attachments = input.attachments?.length ? input.attachments : undefined;
  ensureConversation(store, graph);
  appendEvent(store, graph, {
    id: input.eventId, kind: "user_reply",
    body: { text: input.text, source: input.source, requestId: input.requestId, ...(attachments && { attachments }), ...question },
    wake: true, processed: false,
  });
  logMessage(store, graph, {
    id: input.eventId, role: input.source === "router" ? "assistant" : "user", kind: "message", text: input.text,
    source: input.source, requestId: input.requestId, questionId: question.questionId,
    bindingId: question.bindingId, ...(attachments && { attachments }),
  });
  writeGraph(store, graph);
  return { ok: true };
}

/**
 * Router decision: answer one pending question with the user's verbatim message
 * or the main agent's reply on the user's behalf (`source: "router"`).
 * The reply event is keyed by the router event, so a replay is a no-op.
 */
export function answerQuestionFromRoute(
  store: CenterStore,
  rootId: string,
  questionId: string,
  routerEventId: string,
  input: { text: string; source?: string; requestId?: string; attachments?: MessageAttachment[] },
): { ok: true } | { ok: false; error: string } {
  return store.transaction(() => {
    const graph = readGraph(store, rootId);
    if (!graph || graph.rootId !== rootId) return { ok: false as const, error: `unknown root task ${rootId}` };
    return appendQuestionReply(store, graph, {
      eventId: `reply:${routerEventId}`,
      text: input.text,
      source: input.source ?? "console",
      requestId: input.requestId,
      questionId,
      attachments: input.attachments,
    });
  });
}

/**
 * User-initiated cancellation of a root task. Everything the center can
 * settle itself is settled inside this one transaction; dispatches already
 * claimed or started by a Worker keep their state and only gain the durable
 * cancel_requested_at flag — the caller must notify those Workers over the
 * socket after commit, and the final disposition lands when the Worker's
 * receipt arrives.
 */
export function cancelTask(store: CenterStore, rootId: string): { ok: true; alreadyCancelled: boolean; notify: string[] } | { ok: false; status: 404 | 409; error: string } {
  const NOTIFY_SUMMARY = "Cancelled by user";
  return store.transaction(() => {
    const task = store.getTask(rootId);
    if (!task) return { ok: false as const, status: 404 as const, error: "unknown task" };
    if (store.isChildTask(rootId)) {
      return { ok: false as const, status: 404 as const, error: "only root tasks can be cancelled" };
    }
    const graph = readGraph(store, rootId);
    if (graph?.finished || (!graph && ["completed", "failed"].includes(task.status))) {
      return { ok: false as const, status: 409 as const, error: `task is already ${graph?.finished?.status ?? task.status}` };
    }
    if (graph?.cancelled || (!graph && task.status === "cancelled")) {
      // Idempotent replay: recompute the in-flight workers so the caller can
      // re-push cancel notifications without mutating any state.
      return { ok: true as const, alreadyCancelled: true, notify: inFlightWorkers(store, rootId, graph) };
    }
    if (graph) {
      for (const step of graph.steps) {
        if (step.cancelled) continue;
        const dispatch = store.dispatchesForTask(step.childId)[0];
        if (!dispatch) {
          // Never dispatched: the planned child task alone is cancelled.
          if (store.revisePlannedTask(step.childId, "cancelled")) {
            step.cancelled = true;
            step.held = false;
          }
        } else if (["pending", "held", "cancelled"].includes(dispatch.status)) {
          if (store.revisePlannedTask(step.childId, "cancelled")) {
            step.cancelled = true;
            step.held = false;
          } else {
            // revisePlannedTask refused: the dispatch moved past planning.
            store.requestDispatchCancel(dispatch.dispatchId);
          }
        } else if (["claimed", "started", "execution_unknown"].includes(dispatch.status)) {
          // The Worker owns this execution until its receipt arrives.
          store.requestDispatchCancel(dispatch.dispatchId);
        } else if (dispatch.status === "waiting" && store.revisePlannedTask(step.childId, "cancelled", true)) {
          step.cancelled = true;
          step.held = false;
        }
        // completed/failed dispatches are terminal and recorded honestly.
      }
      delete graph.waiting;
      delete graph.queuedQuestions;
      delete graph.stalled;
      graph.cancelled = { at: new Date().toISOString(), summary: NOTIFY_SUMMARY };
      updateRootStatus(store, graph);
      writeGraph(store, graph);
    } else {
      // A root whose coordination graph has not begun: settle what the center owns.
      const dispatch = store.dispatchesForTask(rootId)[0];
      if (!dispatch || ["pending", "held"].includes(dispatch.status)) {
        store.revisePlannedTask(rootId, "cancelled");
      } else if (["claimed", "started", "execution_unknown"].includes(dispatch.status)) {
        // The Worker owns this execution until its receipt arrives.
        store.requestDispatchCancel(dispatch.dispatchId);
      } else if (dispatch.status === "waiting") {
        store.revisePlannedTask(rootId, "cancelled", true);
      }
      if (store.getTask(rootId)?.status !== "cancelled") {
        // Even with an in-flight execution the user's intent is visible now;
        // the worker receipt lands the same terminal state later.
        store.updateTaskStatus(rootId, "cancelled", NOTIFY_SUMMARY);
      }
    }
    return { ok: true as const, alreadyCancelled: false, notify: inFlightWorkers(store, rootId, graph) };
  });
}

/** A report that can never be applied; it is parked as rejected, not retried. */
export class ReportRejected extends Error {}

export function recordReport(store: CenterStore, row: ReportRow): string | null {
  if (!row.taskId) return null;
  const binding = store.getBinding(row.bindingId);
  if (!binding || binding.taskId !== row.taskId || binding.dispatchId !== row.dispatchId ||
      binding.harnessSessionRef !== row.harnessSessionRef) throw new ReportRejected("report binding mismatch");
  const dispatch = store.getDispatch(binding.dispatchId);
  const graph = readGraph(store, row.taskId);
  const wake = !QUIET_REPORT_KINDS.includes(row.kind);
  if (!graph) return null;
  const root = graph;
  const id = `report:${row.bindingId}:${row.reportId}`;
  return store.transaction(() => {
    if (row.kind === "user_change") ensureConversation(store, root);
    if (appendEvent(store, root, {
      id, reportId: row.reportId, kind: row.kind, body: row.body,
      source: { workerId: dispatch?.workerId ?? null, bindingId: row.bindingId,
        harnessSessionRef: row.harnessSessionRef, taskId: binding.taskId },
      wake, processed: !wake,
    })) {
      if (row.kind === "user_change") logMessage(store, root, { id, role: "user", kind: "message",
        text: (row.body as { text: string }).text, source: "native", bindingId: row.bindingId, createdAt: row.receivedAt });
      if (row.kind === "session_brief") {
        ensureConversation(store, root);
        logMessage(store, root, { id, role: "assistant", kind: "message",
          text: (row.body as { text: string }).text, source: "session_brief", bindingId: row.bindingId, createdAt: row.receivedAt });
      }
      writeGraph(store, root);
    }
    if (root.events.find(event => event.id === id)?.processed) {
      store.ackReport(row.bindingId, row.reportId);
    } else {
      store.markReportDelivered(row.bindingId, row.reportId);
    }
    return root.rootId;
  });
}

export function recordResult(store: CenterStore, taskId: string): string | null {
  return store.transaction(() => {
    const graph = readGraph(store, taskId);
    const step = graph?.steps.find(step => step.childId === taskId);
    const dispatch = step && store.dispatchesForTask(step.childId)[0];
    // A cancelled graph never gains new work events: the result that settles
    // the cancellation is already recorded on the dispatch row itself, and
    // replaying it as a coordination event would resurrect cancelled work.
    if (!graph || !!graph.cancelled || !step || !dispatch) return null;
    if (dispatch.status === "cancelled" && step.cancelled) return graph.rootId;
    if (!["completed", "failed", "waiting", "execution_unknown"].includes(dispatch.status)) return null;
    // A late receipt resolves any earlier uncertainty from the heartbeat sweep.
    const resolved = dispatch.status !== "execution_unknown" && resolveUncertainty(store, graph, dispatch.dispatchId);
    // The question or blocked report already woke Pi; waiting just frees the
    // binding for the planned reply after the native process exits.
    const added = dispatch.status !== "waiting" && !step.held && !step.cancelled && appendEvent(store, graph, {
      id: `result:${dispatch.dispatchId}:${dispatch.status}`,
      kind: dispatch.status,
      body: { stepId: step.id, summary: dispatch.resultSummary, bindings: store.bindingsForTask(taskId) },
      wake: true, processed: !!graph.finished,
    });
    if (resolved || added) writeGraph(store, graph);
    return graph.rootId;
  });
}

export function recordStepCheck(
  store: CenterStore,
  dispatchId: string,
  checkPayload: {
    elapsedMs: number;
    leaseRemainingMs?: number;
    workerOnline: boolean;
    recentProgress: StoredProgressEntry[];
    undelivered?: string[];
  },
): string | null {
  return store.transaction(() => {
    const dispatch = store.getDispatch(dispatchId);
    if (!dispatch || !["claimed", "started"].includes(dispatch.status)) return null;
    const graph = readGraph(store, dispatch.taskId);
    if (!graph || graph.finished || graph.cancelled) return null;
    const step = graph.steps.find(item => item.childId === dispatch.taskId);
    if (!step || step.cancelled || step.held) return null;
    const pending = graph.events.some(event =>
      event.kind === "step_check" && !event.processed &&
      (event.body as { dispatchId?: string } | null)?.dispatchId === dispatchId,
    );
    if (pending) return null;
    appendEvent(store, graph, {
      id: `step_check:${dispatchId}:${Date.now()}:${randomUUID().slice(0, 8)}`,
      kind: "step_check",
      body: { stepId: step.id, dispatchId, ...checkPayload },
      wake: true,
      processed: false,
    });
    writeGraph(store, graph);
    return graph.rootId;
  });
}

/**
 * A running native agent asked mid-turn. Returns the root to wake, plus the
 * saved answer when the Worker re-sends a question that was already answered
 * (its answer frame was lost in a disconnect).
 */
export function recordLiveQuestion(
  store: CenterStore,
  workerId: string,
  body: RunQuestionBody,
): { rootId: string | null; answer?: LiveQuestionBody["answer"] } | null {
  return store.transaction(() => {
    const dispatch = store.getDispatch(body.dispatchId);
    if (!dispatch || dispatch.claimedBy !== workerId || !["claimed", "started"].includes(dispatch.status)) return null;
    const graph = readGraph(store, dispatch.taskId);
    if (!graph || graph.finished || graph.cancelled) return null;
    const step = graph.steps.find(item => item.childId === dispatch.taskId);
    if (!step || step.cancelled) return null;
    const eventId = `live_question:${body.questionId}`;
    const previous = graph.events.find(event => event.id === eventId);
    if (previous) {
      const saved = previous.body as LiveQuestionBody;
      if (saved.dispatchId !== body.dispatchId) return null;
      return { rootId: null, ...(saved.answer && { answer: saved.answer }) };
    }
    const question: LiveQuestionBody = {
      stepId: step.id, dispatchId: body.dispatchId, questionId: body.questionId, kind: body.kind, text: body.text,
      ...(body.options?.length && { options: body.options }),
    };
    appendEvent(store, graph, { id: eventId, kind: "live_question", body: question, wake: true, processed: false });
    ensureConversation(store, graph);
    logMessage(store, graph, {
      id: eventId, role: "assistant", kind: "message", source: "watcher_steer",
      text: `[${body.kind === "plan_approval" ? "执行端提交计划，等待批准" : "执行端提问"} → ${step.id}] ${body.text}`,
    });
    writeGraph(store, graph);
    return { rootId: graph.rootId };
  });
}

export function replyToTask(
  store: CenterStore,
  taskId: string,
  text: string,
  requestId: string,
  questionId?: string,
  source = "cli",
  attachments?: MessageAttachment[],
): string {
  const graph = readGraph(store, taskId);
  if (!graph || (!attachments?.length && !hasText(text, 32_768)) || text.length > 32_768 || !hasText(requestId, 128)) {
    throw new ReplyConflict("unknown task or invalid reply");
  }
  const eventId = `reply:${requestId}`;
  const previous = graph.events.find(event => event.id === eventId);
  if (previous) {
    const saved = previous.body as Waiting & { text: string; source?: string };
    if (saved.text !== text || (saved.source ?? "cli") !== source || (questionId && saved.questionId !== questionId)) {
      throw new ReplyConflict("reply ID already used with different text or question");
    }
    return graph.rootId;
  }
  const outcome = appendQuestionReply(store, graph, {
    eventId,
    text,
    source,
    requestId,
    questionId,
    attachments,
    taskIdForMatch: taskId,
  });
  if (!outcome.ok) throw new ReplyConflict(outcome.error);
  return graph.rootId;
}

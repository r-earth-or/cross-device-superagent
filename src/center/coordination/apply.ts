import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { QuestionOption } from "../../protocol/console.js";
import type { CenterStore } from "../store.js";
import {
  nextEvent, processEvent, readGraph, reopenGraph, updateRootStatus, writeGraph,
} from "./graph-io.js";
import { completionEvidence, dispatchOf, ensureConversation, logMessage } from "./views.js";
import { bindingTarget, normalizeStep, replyHasCircularDependency, sourceStep } from "./steps.js";
import {
  hasText, sessionKey, type Decision, type DecisionActions, type LiveQuestionBody, type QuestionOptionInput,
  type WatcherReport, type Waiting,
} from "./types.js";

const DEFAULT_PLAN_APPROVAL_OPTIONS: QuestionOption[] = [
  { label: "批准", description: "按当前计划继续执行" },
  { label: "拒绝", description: "退回计划，可在下方补充修改意见" },
];

function normalizeQuestionOptions(raw: QuestionOptionInput[] | undefined): QuestionOption[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) {
    throw new Error("waiting.options may contain at most 16 options");
  }
  const seen = new Set<string>();
  const normalized: QuestionOption[] = [];
  for (const item of raw) {
    const label = typeof item === "string"
      ? item.trim()
      : (typeof item?.label === "string" ? item.label.trim() : "");
    const description = typeof item === "string"
      ? undefined
      : (typeof item?.description === "string" ? item.description.trim() : undefined);
    if (!label || label.length > 512) {
      throw new Error("each waiting option requires a non-empty label of at most 512 characters");
    }
    if (description && description.length > 1024) {
      throw new Error("waiting option description must be at most 1024 characters");
    }
    if (seen.has(label)) continue;
    seen.add(label);
    normalized.push(description ? { label, description } : { label });
  }
  return normalized.length ? normalized : undefined;
}

function normalizeEvidence(text: string): string {
  return text.replace(/[`*_~"']/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Graph state transitions: apply() commits one watcher decision against the
 * active event, release() dispatches every step whose dependencies are
 * satisfied. This is the heart of the consistency core.
 */

export function applyDecision(
  store: CenterStore,
  rootId: string,
  eventId: string,
  decision: Decision,
  onActions?: (actions: DecisionActions) => void,
): WatcherReport[] {
  const actions: DecisionActions = { renewLease: [], steer: [], answer: [], cancel: [] };
  const reports = store.transaction(() => {
    const reports: WatcherReport[] = [];
    const graph = readGraph(store, rootId);
    const event = graph && nextEvent(graph);
    if (!graph || !event || event.id !== eventId) {
      throw new Error("decision no longer matches the active event; check for new user instructions");
    }
    ensureConversation(store, graph);
    if (event.kind === "user_message") reopenGraph(graph);
    if (decision.answer !== undefined) {
      if (!hasText(decision.answer, 32_768)) throw new Error("answer must be non-empty text of at most 32768 characters");
      if (decision.finish) throw new Error("cannot include interim answer together with finish");
    }
    if (event.kind === "user_message" && !decision.answer && !decision.finish &&
        !decision.steps?.length && !decision.waiting) {
      throw new Error("answer the user, delegate work, or ask a question");
    }
    if (event.kind === "brief" && !decision.steps?.length && !decision.waiting && !decision.finish) {
      throw new Error("plan device work, ask the user a question, or finish the assignment");
    }
    if (decision.report && !hasText(decision.report.text)) {
      throw new Error("provide report text when reporting to the central router");
    }
    if (event.kind === "execution_unknown" && decision.steps?.length) {
      throw new Error("wait for reconciliation before adding work in response to an unknown execution");
    }
    // A live question is open while its event is unanswered and the run that asked it is still going.
    const liveQuestion = (questionId: string) => {
      const found = graph.events.find(item => item.kind === "live_question" &&
        (item.body as LiveQuestionBody).questionId === questionId);
      if (!found) return null;
      const body = found.body as LiveQuestionBody;
      const dispatch = store.getDispatch(body.dispatchId);
      const open = !body.answer && !!dispatch && ["claimed", "started"].includes(dispatch.status);
      return { body, dispatch, open };
    };
    if (event.kind === "live_question") {
      const asked = event.body as LiveQuestionBody;
      if (liveQuestion(asked.questionId)?.open &&
          !decision.answerQuestion?.some(item => item.questionId === asked.questionId) &&
          decision.waiting?.liveQuestionId !== asked.questionId &&
          !decision.cancel?.includes(asked.stepId)) {
        throw new Error("answer the live question with answerQuestion, ask the user with waiting.liveQuestionId, or cancel the step");
      }
    }
    if (event.kind === "user_reply") {
      const liveId = (event.body as Waiting).liveQuestionId;
      if (liveId && liveQuestion(liveId)?.open && !decision.waiting &&
          !decision.answerQuestion?.some(item => item.questionId === liveId)) {
        throw new Error("pass the user's reply to the waiting native agent with answerQuestion, or ask the user again");
      }
    }
    if (event.kind === "step_check" && !decision.renewLease?.length && !decision.steer?.length &&
        !decision.cancel?.length && !decision.accept?.length && !decision.steps?.length &&
        !decision.waiting && !decision.finish && !decision.answer && !decision.report &&
        !decision.answerQuestion?.length) {
      throw new Error("step_check requires renewLease, steer, cancel, waiting, answer, or report");
    }
    let cancelledActive = false;
    for (const id of decision.cancel ?? []) {
      const step = graph.steps.find(step => step.id === id);
      if (!step) throw new Error(`unknown step ${id}`);
      if (step.cancelled) continue;
      if (store.revisePlannedTask(step.childId, "cancelled", true)) {
        step.cancelled = true;
        step.held = false;
      } else {
        const dispatch = dispatchOf(store, step);
        if (dispatch && ["claimed", "started"].includes(dispatch.status)) {
          store.requestDispatchCancel(dispatch.dispatchId);
          actions.cancel.push({ workerId: dispatch.claimedBy ?? step.workerId, dispatchId: dispatch.dispatchId });
          step.cancelled = true;
          step.held = false;
          cancelledActive = true;
        } else {
          throw new Error(`step ${id} is already assigned`);
        }
      }
    }
    const seenRenew = new Set<string>();
    for (const id of decision.renewLease ?? []) {
      const step = graph.steps.find(step => step.id === id);
      if (!step || step.cancelled || step.held) throw new Error(`step ${id} is not active`);
      const dispatch = dispatchOf(store, step);
      if (!dispatch || !["claimed", "started"].includes(dispatch.status)) {
        throw new Error(`step ${id} is not running`);
      }
      const workerId = dispatch.claimedBy ?? step.workerId;
      if (!store.workerOnline(workerId)) {
        // Renewals are not queued: the next step_check retries if the device is back.
        throw new Error(`step ${id}: worker ${workerId} is offline, the lease cannot be renewed now; ` +
          "leave it for the next step_check, or cancel / report the step as failed");
      }
      if (!seenRenew.has(dispatch.dispatchId)) {
        seenRenew.add(dispatch.dispatchId);
        actions.renewLease.push({ workerId: dispatch.claimedBy ?? step.workerId, dispatchId: dispatch.dispatchId });
      }
    }
    for (const entry of decision.steer ?? []) {
      if (!hasText(entry.message, 16_384)) throw new Error("steer message must be non-empty text of at most 16384 characters");
      const step = graph.steps.find(step => step.id === entry.id);
      if (!step || step.cancelled || step.held) throw new Error(`step ${entry.id} is not active`);
      const dispatch = dispatchOf(store, step);
      if (!dispatch || dispatch.status !== "started") {
        throw new Error(`step ${entry.id} is not running natively yet; steer only a started step`);
      }
      const workerId = dispatch.claimedBy ?? step.workerId;
      if (!store.workerOnline(workerId)) {
        // A steer is never replayed after a reconnect: by then the run (or the
        // user) may have moved on and the correction would no longer fit.
        throw new Error(`step ${entry.id}: worker ${workerId} is offline, the steer cannot be delivered; ` +
          "wait for the next step_check, or cancel / report the step as failed");
      }
      const steerId = randomUUID();
      actions.steer.push({
        workerId: dispatch.claimedBy ?? step.workerId,
        dispatchId: dispatch.dispatchId,
        steerId,
        message: entry.message,
      });
      logMessage(store, graph, {
        id: `steer:${steerId}`,
        role: "assistant",
        kind: "message",
        text: `[Watcher 纠偏已发送 → ${entry.id}] ${entry.message}`,
        source: "watcher_steer",
      });
    }

    const seenAnswers = new Set<string>();
    for (const item of decision.answerQuestion ?? []) {
      const found = liveQuestion(item.questionId);
      if (!found) throw new Error(`unknown live question ${item.questionId}`);
      if (seenAnswers.has(item.questionId)) throw new Error(`live question ${item.questionId} answered twice`);
      seenAnswers.add(item.questionId);
      if (found.body.answer) throw new Error(`live question ${item.questionId} is already answered`);
      if (!found.open) {
        throw new Error(`the run that asked ${item.questionId} has ended; answer its question report with a bound reply instead`);
      }
      if (found.body.kind === "plan_approval" && typeof item.approved !== "boolean") {
        throw new Error("plan_approval needs approved: true or false");
      }
      if (found.body.kind === "question" && !hasText(item.text, 32_768)) {
        throw new Error("answer must be non-empty text of at most 32768 characters");
      }
      if (typeof item.text !== "string" || item.text.length > 32_768) throw new Error("answer text is too long");
      const workerId = found.dispatch!.claimedBy ?? found.dispatch!.workerId;
      if (!workerId || !store.workerOnline(workerId)) {
        throw new Error(`worker ${workerId ?? "?"} is offline; the answer cannot reach the waiting agent now`);
      }
      found.body.answer = {
        text: item.text, ...(item.approved !== undefined && { approved: item.approved }), at: new Date().toISOString(),
      };
      actions.answer.push({
        workerId, dispatchId: found.body.dispatchId, questionId: item.questionId, text: item.text,
        ...(item.approved !== undefined && { approved: item.approved }),
      });
      // The user no longer needs to answer a question the watcher settled itself.
      const settled = (question?: Waiting) => question?.liveQuestionId === item.questionId;
      graph.queuedQuestions = (graph.queuedQuestions ?? []).filter(question => !settled(question));
      if (settled(graph.waiting)) graph.waiting = graph.queuedQuestions.shift();
      const label = found.body.kind === "plan_approval"
        ? (item.approved ? "批准计划" : "退回计划")
        : "答复执行端";
      logMessage(store, graph, {
        id: `live-answer:${item.questionId}`,
        role: "assistant",
        kind: "message",
        text: `[Watcher ${label} → ${found.body.stepId}]${item.text ? ` ${item.text}` : ""}`,
        source: "watcher_steer",
      });
    }
    if (decision.waiting?.liveQuestionId && !liveQuestion(decision.waiting.liveQuestionId)?.open) {
      throw new Error("waiting.liveQuestionId must name an open live question");
    }

    for (const accepted of decision.accept ?? []) {
      const step = graph.steps.find(step => step.id === accepted.id);
      const evidence = step && completionEvidence(store, graph, step);
      if (!step || step.cancelled || step.held || !evidence?.length || !hasText(accepted.evidence)) {
        throw new Error("acceptance requires a completed dispatch and verified evidence");
      }
      const normalizedAccepted = normalizeEvidence(accepted.evidence);
      const matched = evidence.some(text => text.includes(accepted.evidence)) ||
        (normalizedAccepted.length > 0 &&
          evidence.some(text => normalizeEvidence(text).includes(normalizedAccepted)));
      if (!matched) {
        throw new Error("quote evidence from the result summary or native result report");
      }
      step.evidence = accepted.evidence;
    }

    const newSteps = decision.steps ?? [];
    const activeSteps = graph.steps.filter(step => !step.cancelled && !graph.historicalStepIds?.includes(step.id)).length;
    if (activeSteps + newSteps.length > 64) throw new Error("task exceeded 64 active steps");
    if (decision.waiting && decision.finish) throw new Error("cannot finish while requesting user input");
    if (event.kind === "user_change" && graph.steps.some(step => step.held && !step.cancelled)) {
      throw new Error("cancel or replace each held step using the updated scope");
    }
    for (const input of newSteps) {
      if (graph.steps.some(step => step.id === input.id)) throw new Error(`step ID ${input.id} already exists`);
      const step = normalizeStep(store, graph, input);
      if (event.kind === "user_reply" && step.brief.operation === "reply") {
        const reply = event.body as Waiting & { text: string };
        if (reply.bindingId && step.resumeBindingId !== reply.bindingId) {
          throw new Error("reply must return to the channel that asked");
        }
        if (reply.bindingId && !step.goal.trim()) step.goal = reply.text;
      }
      const child = store.createTask(step.goal, rootId);
      graph.steps.push({ ...step, childId: child.taskId });
    }
    if (graph.steps.slice(graph.steps.length - newSteps.length).some(step =>
      step.brief.operation === "reply" && replyHasCircularDependency(store, graph, step))) {
      throw new Error("the bound reply depends on work that requires this waiting invocation's completion evidence");
    }

    if (event.source && ["question", "blocked"].includes(event.kind) && !decision.waiting &&
        !newSteps.some(step => step.brief.operation === "reply" && step.resumeBindingId === event.source?.bindingId)) {
      throw new Error("answer the originating session or ask the user with the originating binding");
    }
    if (event.kind === "user_reply") {
      const bindingId = (event.body as Waiting).bindingId;
      const origin = bindingId ? (() => {
        const binding = store.getBinding(bindingId);
        return binding && graph.steps.find(step => step.childId === binding.taskId);
      })() : undefined;
      if (bindingId && !origin?.cancelled && !decision.waiting && !graph.steps.some(step => newSteps.some(input => input.id === step.id) &&
          step.brief.operation === "reply" && step.resumeBindingId === bindingId)) {
        throw new Error("queue a reply back to the waiting session, or ask the user again");
      }
    }
    if (graph.waiting && (event.kind === "user_reply" || event.kind === "user_change")) {
      const questions = [graph.waiting, ...(graph.queuedQuestions ?? [])];
      const remaining = event.kind === "user_reply"
        ? questions.filter(question => question.questionId !== (event.body as Waiting).questionId)
        : questions.filter(question => question.bindingId && question.bindingId !== event.source?.bindingId);
      const [first, ...rest] = remaining.filter((question): question is Waiting => !!question);
      graph.waiting = first;
      graph.queuedQuestions = rest;
    }
    let createdWaiting: Waiting | undefined;
    if (decision.waiting) {
      if (!hasText(decision.waiting.question)) throw new Error("provide a question for the user");
      if (event.source && ["question", "blocked"].includes(event.kind) && decision.waiting.bindingId !== event.source.bindingId) {
        throw new Error("preserve the binding that asked the question");
      }
      if (decision.waiting.bindingId) bindingTarget(store, graph, decision.waiting.bindingId);
      const linkedLive = decision.waiting.liveQuestionId ? liveQuestion(decision.waiting.liveQuestionId)?.body : undefined;
      const options = decision.waiting.options !== undefined
        ? normalizeQuestionOptions(decision.waiting.options)
        : linkedLive?.options?.length
          ? normalizeQuestionOptions(linkedLive.options)
          : linkedLive?.kind === "plan_approval"
            ? DEFAULT_PLAN_APPROVAL_OPTIONS.map(option => ({ ...option }))
            : undefined;
      const multiSelect = decision.waiting.multiSelect === true && Boolean(options?.length);
      const question: Waiting = {
        question: decision.waiting.question,
        ...(decision.waiting.bindingId && { bindingId: decision.waiting.bindingId }),
        ...(decision.waiting.liveQuestionId && { liveQuestionId: decision.waiting.liveQuestionId }),
        ...(options && { options }),
        ...(multiSelect && { multiSelect: true }),
        questionId: `${graph.rootId}:${event.id}`,
      };
      createdWaiting = question;
      logMessage(store, graph, { id: `question:${question.questionId}`, role: "assistant", kind: "question",
        text: question.question, questionId: question.questionId, bindingId: question.bindingId });
      if (!graph.waiting) {
        graph.waiting = question;
      } else if (!isDeepStrictEqual(graph.waiting, question)) {
        graph.queuedQuestions ??= [];
        if (!graph.queuedQuestions.some(item => isDeepStrictEqual(item, question))) {
          graph.queuedQuestions.push(question);
        }
      }
    }
    if ((decision.accept?.length || cancelledActive) && !decision.finish && !decision.waiting && !newSteps.length) {
      const remaining = graph.steps.some(step =>
        !step.cancelled && !graph.historicalStepIds?.includes(step.id) && !step.held && !step.evidence);
      if (!remaining) {
        throw new Error("no steps remain in progress; include finish, waiting, or next steps in this decision");
      }
    }
    if (decision.finish) {
      if (graph.waiting || graph.queuedQuestions?.length || !hasText(decision.finish.answer, 32_768)) throw new Error("task still needs a user answer or final response");
      if (graph.events.some(other => !other.processed && other !== event && ["question", "blocked", "user_reply"].includes(other.kind))) {
        throw new Error("handle outstanding questions and answers before finishing");
      }
      for (const step of graph.steps) {
        if (step.cancelled || graph.historicalStepIds?.includes(step.id)) continue;
        const dispatch = dispatchOf(store, step);
        const closed = !!step.evidence || (decision.finish.status === "failed" && dispatch?.status === "failed" && !step.held);
        if (!closed) throw new Error(`step ${step.id} has no accepted evidence or confirmed failure`);
      }
      graph.finished = decision.finish;
    }
    delete graph.stalled;
    updateRootStatus(store, graph);
    if (event.kind === "user_change") {
      for (const earlier of graph.events) {
        if (earlier === event) break;
        if (earlier.kind === "user_change" && !earlier.processed) processEvent(store, earlier);
      }
    }
    processEvent(store, event);
    // Everything user-facing the watcher commits becomes a report into the
    // main agent's persisted inbox; the router decides what the user hears.
    // Reports are collected here and appended by the caller after this
    // transaction commits, so a failed decision reports nothing.
    if (createdWaiting) {
      reports.push({
        taskId: rootId,
        type: "question",
        text: createdWaiting.question,
        questionId: createdWaiting.questionId,
        ...(createdWaiting.options && { options: createdWaiting.options }),
        ...(createdWaiting.multiSelect && { multiSelect: true }),
      });
    }
    if (decision.finish) {
      reports.push({ taskId: rootId, type: decision.finish.status === "completed" ? "done" : "failed", text: decision.finish.answer });
    } else if (decision.answer) {
      // A question-card reply (user_reply) bypasses the main router; unless
      // another report (waiting/escalation) already wakes it, emit an
      // escalation so the router actually replies to the user.
      const wakeRouter = event.kind === "user_reply" && !decision.waiting && decision.report?.type !== "escalation";
      reports.push({ taskId: rootId, type: wakeRouter ? "escalation" : "progress", text: decision.answer });
    }
    if (decision.report) {
      reports.push({ taskId: rootId, type: decision.report.type, text: decision.report.text });
    }
    writeGraph(store, graph);
    return reports;
  });
  onActions?.(actions);
  return reports;
}

export function releaseGraph(store: CenterStore, rootId: string, onDispatch?: (workerId?: string) => void): void {
  const graph = readGraph(store, rootId);
  if (!graph || graph.finished || graph.cancelled || nextEvent(graph)) return;
  const notify = new Set<string>();
  const occupiedSessions = new Set<string>();
  for (const step of graph.steps) {
    const dispatch = dispatchOf(store, step);
    if (!dispatch || !["pending", "claimed", "started", "execution_unknown"].includes(dispatch.status)) continue;
    if (dispatch.nativeSessionId) occupiedSessions.add(sessionKey(step, dispatch.nativeSessionId));
    for (const binding of store.bindingsForTask(step.childId)) occupiedSessions.add(sessionKey(step, binding.harnessSessionRef));
    if (step.resumeBindingId) {
      const source = store.getBinding(step.resumeBindingId);
      if (source) occupiedSessions.add(sessionKey(step, source.harnessSessionRef));
    }
  }
  const questions = graph.waiting ? [graph.waiting, ...(graph.queuedQuestions ?? [])] : [];
  const waitingOnRoot = questions.some(question => !question.bindingId);
  const waitingSessions = new Set<string>();
  for (const question of questions) {
    const binding = question.bindingId ? store.getBinding(question.bindingId) : null;
    const owner = binding && graph.steps.find(step => step.childId === binding.taskId);
    if (owner && binding) waitingSessions.add(sessionKey(owner, binding.harnessSessionRef));
  }
  for (const step of graph.steps) {
    const source = step.resumeBindingId ? store.getBinding(step.resumeBindingId) : null;
    const sessionId = source?.harnessSessionRef ?? step.nativeSessionId;
    const session = sessionId ? sessionKey(step, sessionId) : undefined;
    const preventedByQuestion = !step.resumeBindingId &&
      (waitingOnRoot || (session !== undefined && waitingSessions.has(session)));
    const replyOrigin = step.brief.operation === "reply" ? sourceStep(store, graph, step) : undefined;
    const reachedWait = replyOrigin && dispatchOf(store, replyOrigin)?.status === "waiting";
    if (step.cancelled || step.held || preventedByQuestion || step.dependsOn.some(id => {
      if (reachedWait && id === replyOrigin?.id) return false;
      return !graph.steps.find(dependency => dependency.id === id)?.evidence;
    })) continue;
    const existing = dispatchOf(store, step);
    if (existing) {
      if (existing.status === "pending") notify.add(step.workerId);
      continue;
    }
    if (session && occupiedSessions.has(session)) continue;
    // Store inserts at most once for this stable child ID; restart can recover the
    // persisted dispatch via that ID even if no push occurred before shutdown.
    const { childId: taskId, workerId, pluginId, goal, brief, resumeBindingId, nativeSessionId, attachments } = step;
    const result = store.createDispatch({ taskId, workerId, pluginId, goal, brief, resumeBindingId, nativeSessionId, attachments });
    if (result.ok) {
      notify.add(step.workerId);
      if (session) occupiedSessions.add(session);
    }
  }
  for (const workerId of notify) onDispatch?.(workerId);
}

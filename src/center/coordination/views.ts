import type { DialogueEntry } from "../../protocol/console.js";
import type { CenterStore, DispatchRow } from "../store.js";
import { activeQuestions, readGraph } from "./graph-io.js";
import type { Graph, Step, Waiting } from "./types.js";

/**
 * Read-only projections over a coordination graph: the task flow dialogue,
 * the watcher-facing snapshot and evidence chains. Nothing here mutates the
 * graph or the store.
 */

/**
 * The task flow: questions asked on this task, native user change reports
 * and the user's answers to those questions. Main-conversation entries
 * (forwarded user messages, router answers) live in the global stream, not
 * here — per the rework the task flow shows only task-bound interactions.
 */
export function deriveMessages(store: CenterStore, graph: Graph): DialogueEntry[] {
  if (graph.conversation) return graph.conversation;
  const task = store.getTask(graph.rootId)!;
  const messages: DialogueEntry[] = [];
  for (const event of graph.events) {
    if (event.kind === "user_change" && event.source) {
      const report = store.reportsForTask(event.source.taskId).find(row =>
        row.reportId === event.reportId && row.bindingId === event.source?.bindingId);
      const body = event.body as { text?: string };
      if (body.text) messages.push({ id: event.id, role: "user", kind: "message", text: body.text,
        createdAt: report?.receivedAt ?? task.updatedAt, source: "native", bindingId: event.source.bindingId });
    } else if (event.kind === "user_reply") {
      const reply = event.body as Waiting & { text: string; source?: string; requestId?: string };
      messages.push({ id: event.id, role: reply.source === "router" ? "assistant" : "user", kind: "message", text: reply.text,
        createdAt: task.updatedAt, source: reply.source ?? "cli", requestId: reply.requestId,
        questionId: reply.questionId, bindingId: reply.bindingId });
    } else if (event.kind === "user_message") {
      const body = event.body as { text?: string; source?: string };
      if (body.text) messages.push({ id: event.id, role: "user", kind: "message", text: body.text,
        createdAt: task.updatedAt, source: body.source ?? "router" });
    }
  }
  for (const question of activeQuestions(graph)) {
    const { questionId } = question;
    messages.push({ id: `question:${questionId}`, role: "assistant", kind: "question",
      text: question.question, createdAt: task.updatedAt, questionId, bindingId: question.bindingId });
  }
  if (graph.finished) {
    messages.push({ id: "watcher-finish", role: "assistant", kind: "answer",
      text: graph.finished.answer, createdAt: task.updatedAt });
  }
  return messages;
}

export function logMessage(store: CenterStore, graph: Graph, entry: Omit<DialogueEntry, "createdAt"> & { createdAt?: string }): void {
  const dialogue = graph.conversation ??= deriveMessages(store, graph);
  if (!dialogue.some(message => message.id === entry.id)) {
    dialogue.push({ ...entry, createdAt: entry.createdAt ?? new Date().toISOString() });
  }
}

export function ensureConversation(store: CenterStore, graph: Graph): void {
  graph.conversation ??= deriveMessages(store, graph);
}

export function buildDialogue(store: CenterStore, taskId: string) {
  const graph = readGraph(store, taskId);
  if (!graph) {
    const task = store.getTask(taskId);
    const conversation: DialogueEntry[] = task ? [{ id: "submit", role: "user", kind: "message",
      text: task.text, createdAt: task.createdAt, source: "cli" }] : [];
    return { conversation, questions: [] };
  }
  const questions = activeQuestions(graph).map(question => ({
    id: question.questionId, text: question.question, bindingId: question.bindingId,
    ...(question.options?.length && { options: question.options }),
    ...(question.multiSelect && { multiSelect: true }),
    sequence: store.dialogueSequence(graph.rootId, `question:${question.questionId}`),
    replyPending: graph.events.some(event => event.kind === "user_reply" && !event.processed &&
      (event.body as Waiting).questionId === question.questionId),
  }));
  return { conversation: deriveMessages(store, graph), questions };
}

export function dispatchOf(store: CenterStore, step: Step): DispatchRow | undefined {
  return store.dispatchesForTask(step.childId)[0];
}

export function evidenceFrom(graph: Graph, step: Step, dispatch: DispatchRow): string[] {
  const evidence = [dispatch.resultSummary ?? ""];
  for (const event of graph.events) {
    if (event.kind !== "result" || event.source?.taskId !== step.childId ||
        !event.body || typeof event.body !== "object") continue;
    const report = event.body as { text?: string; workDone?: string; refs?: string[] };
    evidence.push(report.text ?? "", report.workDone ?? "", ...(report.refs ?? []));
  }
  return evidence;
}

// A waiting native invocation has ended without proving the step's goal.
// Only a completed continuation on that binding can supply the missing evidence.
export function completionEvidence(store: CenterStore, graph: Graph, step: Step): string[] {
  const dispatch = dispatchOf(store, step);
  if (dispatch?.status === "completed") return evidenceFrom(graph, step, dispatch);
  if (dispatch?.status !== "waiting") return [];
  const bindings = store.bindingsForTask(step.childId);
  const continuations = graph.steps.filter(next => !next.cancelled && next.resumeBindingId &&
    bindings.some(binding => binding.bindingId === next.resumeBindingId));
  // A continuation can only reference a binding that already exists when that
  // continuation is planned. The chain is acyclic, including repeated questions.
  return continuations.flatMap(next => completionEvidence(store, graph, next));
}

export function buildSnapshot(store: CenterStore, taskId: string) {
  const graph = readGraph(store, taskId);
  if (!graph) return null;
  return {
    ...graph,
    childIds: graph.steps.map(step => step.childId).filter(childId => childId !== graph.rootId),
    steps: graph.steps.map(step => {
      const dispatch = dispatchOf(store, step);
      const activity = dispatch && store.runActivity(dispatch);
      const recentProgress = dispatch ? store.runProgress(dispatch.dispatchId).slice(-10) : [];
      return {
        ...step, dispatchId: dispatch?.dispatchId,
        state: step.cancelled ? "cancelled" : step.held ? "held" : step.evidence ? "completed" : dispatch?.status ?? "planned",
        dispatchStatus: dispatch?.status,
        ...(activity && { activity }),
        ...(recentProgress.length > 0 && { recentProgress }),
        resultSummary: dispatch?.resultSummary,
        bindings: store.bindingsForTask(step.childId),
      };
    }),
  };
}

/** Re-derive persisted task flows from the graphs after a restart. */
export function restoreDialogue(store: CenterStore): void {
  store.transaction(() => {
    for (const task of store.listRootTasks()) {
      const graph = readGraph(store, task.taskId);
      if (!graph) continue;
      for (const entry of deriveMessages(store, graph)) store.saveDialogue(task.taskId, [entry]);
    }
  });
}

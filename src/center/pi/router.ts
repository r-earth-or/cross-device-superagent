import type { CenterStore, RouterEventRow } from "../store.js";
import type { MessageAttachment } from "../../protocol/console.js";
import type { Coordination } from "../coordination.js";
import type { RouteParams } from "../watcher.js";
import type { Turn } from "./slot.js";
import { DeviceRegistry, routingDevices } from "../devices.js";

/** Abort marker: validation failures inside a route transaction roll everything back. */
export class RouteAbort extends Error {}

export function watcherLastReport(store: CenterStore, rootId: string): { lastReport?: { type: string; text: string } } {
  try {
    const raw = store.getMeta(`watcher.${rootId}.lastReport`);
    if (raw) return { lastReport: JSON.parse(raw) };
  } catch {
    // corrupt meta is ignored
  }
  return {};
}

/**
 * The router prompt is assembled here, not by the model's context: it
 * structurally cannot contain worker report bodies, result summaries,
 * evidence or binding details because those never enter the payload. The
 * payload carries the inbox event, the recent main conversation, per-task
 * summaries and a brief device list.
 */
export function routerPayload(
  store: CenterStore,
  graph: Coordination,
  event: RouterEventRow,
  devices?: DeviceRegistry,
  memory?: string,
): Record<string, unknown> {
  const conversation = store.consoleHistory({ limit: 50 }).messages
    .map(({ role, kind, text, source, createdAt, attachments }) => ({
      role, kind, text, source, createdAt,
      // Earlier attachments are context by reference only: their images are
      // not re-sent, but the paths stay readable in the workspace.
      ...(attachments?.length && { attachments: attachments.map(({ name, mime, size, path }) => ({ name, mime, size, path })) }),
    }));
  // Keep historical tasks distinct from the router's active work. A recent
  // completed task with a usable binding can still receive a related follow-up.
  const { taskHint = null, newTask, source } = event.body as { taskHint?: string | null; newTask?: boolean; source?: string };
  const roots = store.listRootTasks();
  const tasks = roots
    .filter(task => !task.archivedAt &&
      (!["completed", "failed", "cancelled"].includes(task.status) || task.taskId === taskHint))
    .map(task => {
      const snapshot = graph.snapshot(task.taskId);
      return {
        taskId: task.taskId,
        title: task.text.split("\n")[0].slice(0, 200),
        status: task.status,
        pendingQuestions: graph.dialogue(task.taskId).questions.map(question => ({
          id: question.id,
          text: question.text,
          ...(question.options?.length && { options: question.options }),
          ...(question.multiSelect && { multiSelect: true }),
        })),
        lastWatcherReport: watcherLastReport(store, task.taskId).lastReport ?? null,
        steps: snapshot ? snapshot.steps.map(step => ({ id: step.id, goal: step.goal, state: step.state })) : [],
      };
    });
  const recentTasksWithSessions = event.kind === "user_message" && source !== "system" && !newTask && !taskHint
    ? roots.filter(task => task.status === "completed" && !task.archivedAt).slice(0, 12).flatMap(task => {
      if (store.getMeta(`watcher.${task.taskId}.failed`)) return [];
      const sessions = (graph.snapshot(task.taskId)?.steps ?? []).flatMap(step => {
        if (step.cancelled || step.dispatchStatus !== "completed" ||
            !step.bindings.some(binding => binding.dispatchId === step.dispatchId)) return [];
        const worker = store.getWorker(step.workerId);
        const plugin = worker?.plugins.find(candidate => candidate.id === step.pluginId);
        if (!worker?.online || !plugin?.capabilities.includes("resume") || !plugin.capabilities.includes("reply") ||
            store.isPluginDisabled(step.workerId, step.pluginId)) return [];
        return [{ workerId: step.workerId, pluginId: step.pluginId, workspace: step.brief?.workspace ?? plugin.contexts?.[0]?.path,
          goal: step.goal.split("\n")[0]?.slice(0, 160) }];
      }).slice(-3);
      return sessions.length ? [{ taskId: task.taskId, title: task.text.split("\n")[0]?.slice(0, 200), sessions }] : [];
    }) : [];
  const workers = routingDevices(store, devices ?? new DeviceRegistry(store));
  return {
    routerEvent: { eventId: event.id, kind: event.kind, body: event.body, createdAt: event.createdAt },
    pendingProgressReports: store.pendingRouterReports(),
    conversation,
    tasks,
    ...(recentTasksWithSessions.length && { recentTasksWithSessions }),
    workers,
    ...(memory && { memory: { index: memory, topicsDir: "memory/topics" } }),
  };
}

export interface RouteOutcome {
  ok: boolean;
  message?: string;
  error?: string;
  /** Wakes and cancellations a committed route decision queued, fired once by the caller. */
  wakes?: string[];
  cancels?: string[];
}

/**
 * Apply one route decision inside a single transaction: validate the event
 * ordering, then create tasks, forward user messages, answer questions,
 * cancel tasks and write the answer. A validation failure rolls the whole
 * route back: no partial task, forward or answer is ever committed, and the
 * model can correct itself.
 */
export function applyRoute(store: CenterStore, graph: Coordination, turn: Turn, params: RouteParams): RouteOutcome {
  const event = store.getRouterEvent(params.eventId);
  if (!event) return { ok: false, error: "unknown inbox event" };
  if (event.processedAt) return { ok: false, error: "inbox event is already processed" };
  const head = store.nextRouterEvent();
  if (!head || head.id !== params.eventId) {
    return { ok: false, error: "inbox events are processed in order; this event is not next" };
  }
  const hasAction = params.answer !== undefined || !!params.createTask ||
    !!(params.forward?.length) || !!params.answerQuestion || !!(params.cancelTask?.length);
  if (!hasAction) {
    return { ok: false, error: "route requires at least one action: answer, createTask, forward, answerQuestion or cancelTask" };
  }
  if (params.answer !== undefined && (typeof params.answer !== "string" || !params.answer.trim() || params.answer.length > 32_768)) {
    return { ok: false, error: "answer must be non-empty text" };
  }
  const body = event.body as {
    text?: string; taskId?: string; type?: string; questionId?: string; source?: string; requestId?: string;
    attachments?: MessageAttachment[];
  };
  // createTask and forward (and answerQuestion without text) build on the user's
  // verbatim words (and attachments): they are only meaningful for a real user
  // message. answerQuestion with explicit text lets the main router answer a
  // watcher's pending question on the user's behalf.
  const verbatim = event.kind === "user_message" && typeof body.text === "string"
    ? { text: body.text, source: typeof body.source === "string" ? body.source : undefined,
        requestId: typeof body.requestId === "string" ? body.requestId : undefined,
        attachments: Array.isArray(body.attachments) && body.attachments.length ? body.attachments : undefined }
    : null;
  let outcome: { ok: true; wakes: string[]; cancels: string[]; message: string };
  try {
    outcome = store.transaction(() => {
      const wakes = new Set<string>();
      const cancels = new Set<string>();
      const notices: string[] = [];
      const fail = (error: string): never => {
        throw new RouteAbort(error);
      };
      if (params.createTask) {
        if (!verbatim) fail("createTask is only meaningful for a user message event");
        const created = graph.createTaskFromRoute(params.eventId, {
          title: params.createTask.title,
          brief: params.createTask.brief,
          userText: verbatim!.text,
          source: verbatim!.source,
          attachments: verbatim!.attachments,
        });
        if (!created.ok) {
          fail(created.error);
        } else if (!created.duplicate) {
          wakes.add(created.taskId);
          notices.push(`task ${created.taskId} created`);
        }
      }
      for (const forward of params.forward ?? []) {
        if (!verbatim) fail("forward is only meaningful for a user message event");
        const forwarded = graph.forwardUserMessage(forward.taskId, params.eventId, {
          text: verbatim!.text, note: forward.note, source: verbatim!.source, attachments: verbatim!.attachments,
        });
        if (!forwarded.ok) fail(`cannot forward to ${forward.taskId}: ${forwarded.error}`);
        wakes.add(forward.taskId);
      }
      if (params.answerQuestion) {
        const customText = params.answerQuestion.text;
        if (customText !== undefined && (typeof customText !== "string" || !customText.trim() || customText.length > 32_768)) {
          fail("answerQuestion.text must be non-empty text of at most 32768 characters");
        }
        if (!verbatim && customText === undefined) {
          fail("answerQuestion without text is only meaningful for a user message event");
        }
        const answered = graph.answerQuestionFromRoute(params.answerQuestion.taskId, params.answerQuestion.questionId, params.eventId, {
          text: customText ?? verbatim!.text,
          source: customText !== undefined ? "router" : verbatim!.source,
          ...(customText === undefined && verbatim?.requestId && { requestId: verbatim.requestId }),
        });
        if (!answered.ok) fail(`cannot answer on ${params.answerQuestion.taskId}: ${answered.error}`);
        wakes.add(params.answerQuestion.taskId);
      }
      for (const cancelId of params.cancelTask ?? []) {
        const cancelled = graph.cancelTask(cancelId);
        if (!cancelled.ok) {
          fail(cancelled.error);
        } else if (!cancelled.alreadyCancelled) {
          cancels.add(cancelId);
          notices.push(`task ${cancelId} cancelled`);
        }
      }
      if (params.answer !== undefined) {
        store.saveDialogue(null, [{
          id: `route-answer:${params.eventId}`, role: "assistant", kind: "answer",
          text: params.answer, createdAt: new Date().toISOString(),
        }]);
      }
      store.markRouterEventProcessed(params.eventId);
      // Progress reports only ever ride along a real head event: the ones
      // this prompt carried as pending context are drained here in the same
      // transaction, so they can never block the inbox. Reports written
      // during the turn stay pending for the next wake.
      store.markProgressReportsProcessed(turn.progressBoundary ?? 0);
      return { ok: true as const, wakes: [...wakes], cancels: [...cancels], message: ["Route applied.", ...notices].join(" ") };
    });
  } catch (error) {
    if (error instanceof RouteAbort) return { ok: false, error: error.message };
    throw error;
  }
  return { ok: true, message: outcome.message, wakes: outcome.wakes, cancels: outcome.cancels };
}

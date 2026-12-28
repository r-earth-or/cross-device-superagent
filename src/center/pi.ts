import path from "node:path";
import { logError, sanitizeSecrets } from "../shared/diagnostics.js";
import type { ConsoleAssistantDraft, MessageAttachment, ResolvedConsoleMessage } from "../protocol/console.js";
import { QUIET_REPORT_KINDS } from "../protocol/index.js";
import { DEFAULT_WATCHER_CHECK_MS, type RunQuestionBody } from "../protocol/worker-ws.js";
import type { CenterStore, ReportRow } from "./store.js";
import { dialogueMessageId } from "./store/dialogue.js";
import { Coordination, type ConsoleReceipt, type Decision, type WatcherReport } from "./coordination.js";
import { ReportRejected } from "./coordination/intake.js";
import {
  MAIN_SYSTEM_PROMPT,
  ROUTE_TOOL,
  type DecideCallback,
  type DecisionParams,
  type ExtraToolSpec,
  type InspectCallback,
  type RouteCallback,
  type RouteParams,
  type SessionFactory,
  type SessionLike,
} from "./watcher.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Slot, type Turn } from "./pi/slot.js";
import { nativeSessionsTool, type WorkerContextQuery } from "./pi/native-sessions.js";
import { historyTool, projectsTool } from "./pi/routing-tools.js";
import { createSdkSessionFactory } from "./pi/session-factory.js";
import { applyRoute, routerPayload, watcherLastReport } from "./pi/router.js";
import { DeviceRegistry, inspectDevice } from "./devices.js";
import { modelImages } from "./uploads.js";
import type { ModelAccessStore } from "./models.js";
import type { SessionIndex } from "./sessions.js";
import {
  MAIN_SESSION_KEY,
  WatcherManager,
  watcherFailedKey,
  watcherFileKey,
  watcherRebuiltKey,
  watcherReportKey,
} from "./pi/watchers.js";

export interface WatcherStatus {
  state: "active" | "rebuilt" | "failed";
  busy: boolean;
  lastReport?: { type: string; text: string };
}

export interface PiBridge {
  readonly ready: boolean;
  readonly busy: boolean;
  readonly sessionId: string | null;
  readonly sessionFile: string | null;
  readonly unavailableReason: string | null;
  readonly tools: string[];
  init(): Promise<void>;
  interruptMain(): Promise<{ interrupted: boolean }>;
  deliverReport(row: ReportRow): Promise<void>;
  onDispatchStarted(dispatchId: string): void;
  /** A running native agent asked mid-turn (run_question). */
  onRunQuestion(workerId: string, body: RunQuestionBody): void;
  onResult(taskId: string): Promise<void>;
  postMessage(input: ResolvedConsoleMessage): ConsoleReceipt;
  cancelTask(rootId: string): ReturnType<Coordination["cancelTask"]>;
  /** Dispose the task's watcher session slot; it is re-created on the next event. */
  retireWatcher(rootId: string): Promise<void>;
  dialogue(taskId: string): ReturnType<Coordination["dialogue"]>;
  snapshot(taskId: string): ReturnType<Coordination["snapshot"]>;
  watcherStatus(taskId: string): WatcherStatus | null;
  workerOnline(): void;
  redeliverPending(): void;
  /** Start an isolated background session (dream or project summary) with explicit tools. */
  createIsolatedSession(input: {
    role?: "dream";
    systemPrompt: string;
    sessionDir: string;
    extraTools: ExtraToolSpec[];
  }): Promise<SessionLike | null>;
  /** Synchronize dynamic model providers into the Pi runtime. */
  syncModels(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * The bridge factory: wires the coordination graph, the router inbox and the
 * per-task watcher manager into one PiBridge. The implementation is split
 * under pi/ by responsibility:
 *
 * - pi/slot.ts — one agent session slot with its serialized prompt mutex and
 *   active-turn binding
 * - pi/session-factory.ts — the production Pi SDK session factory
 * - pi/router.ts — router prompt payload assembly and route application
 * - pi/watchers.ts — the per-task watcher manager (slots, scheduling,
 *   rebuild/stall, retirement, cancellation settling)
 *
 * This file keeps only the wiring: the main slot, the router inbox loop, the
 * decide/route tool bindings and the report plumbing between watchers and the
 * router.
 */
export function createPiBridge(
  store: CenterStore,
  options: {
    stateDir: string;
    cwd: string;
    workspaceDir?: string;
    onDispatch?(workerId?: string): void;
    onCancel?(workerId: string, dispatchId: string): void;
    /** Each returns false when the Worker was not connected. */
    onLeaseRenew?(workerId: string, dispatchId: string): boolean;
    onSteer?(workerId: string, dispatchId: string, steerId: string, message: string): boolean;
    onQuestionAnswer?(workerId: string, dispatchId: string, questionId: string, text: string, approved?: boolean): boolean;
    watcherCheckIntervalMs?: number;
    onVisibleChange?(): void;
    onAssistantDraft?(draft: ConsoleAssistantDraft | null): void;
    sessionFactory?: SessionFactory;
    outputTool?: ExtraToolSpec;
    devices?: DeviceRegistry;
    sessionIndex?: SessionIndex;
    queryContext?: WorkerContextQuery;
    models?: ModelAccessStore;
    /** Optional reader returning condensed MEMORY.md for main router and watcher context. */
    dreamMemory?: () => string | null;
  },
): PiBridge {
  const graph = new Coordination(store, options.onDispatch);
  const devices = options.devices ?? new DeviceRegistry(store);
  graph.restoreDialogue();
  let disposed = false;
  let initFlight: Promise<void> | null = null;
  let runtimeFailure: string | null = null;
  let runtimePromise: Promise<ModelRuntime> | null = null;
  let factoryPromise: Promise<SessionFactory | null> | null = null;
  let routerChain: Promise<void> = Promise.resolve();
  let routerWorking = false;
  const checkIntervalMs = options.watcherCheckIntervalMs ?? DEFAULT_WATCHER_CHECK_MS;
  const checkTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; lastSeq: number }>();
  // Supervision frames that found the Worker disconnected; the next step_check reports them.
  const undelivered = new Map<string, string[]>();

  function noteUndelivered(dispatchId: string, note: string): void {
    const list = undelivered.get(dispatchId) ?? [];
    list.push(note);
    undelivered.set(dispatchId, list.slice(-10));
  }

  function clearCheckTimer(dispatchId: string): void {
    undelivered.delete(dispatchId);
    const entry = checkTimers.get(dispatchId);
    if (!entry) return;
    clearTimeout(entry.timer);
    checkTimers.delete(dispatchId);
  }

  function clearCheckTimersForRoot(rootId: string): void {
    for (const taskId of [rootId, ...store.childTaskIds(rootId)]) {
      for (const dispatch of store.dispatchesForTask(taskId)) clearCheckTimer(dispatch.dispatchId);
    }
  }

  function scheduleDispatchCheck(dispatchId: string, delayMs = checkIntervalMs): void {
    if (disposed || checkTimers.has(dispatchId)) return;
    const entry = { timer: undefined as unknown as ReturnType<typeof setTimeout>, lastSeq: 0 };
    const fire = () => {
      if (disposed || checkTimers.get(dispatchId) !== entry) return;
      const dispatch = store.getDispatch(dispatchId);
      if (!dispatch || !["claimed", "started"].includes(dispatch.status)) {
        clearCheckTimer(dispatchId);
        return;
      }
      const startedMs = Date.parse(dispatch.startedAt ?? dispatch.claimedAt ?? dispatch.createdAt);
      const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
      const activity = store.runActivity(dispatch);
      const workerOnline = dispatch.claimedBy ? store.workerOnline(dispatch.claimedBy) : false;
      const { entries, cursor } = store.runProgressSince(dispatchId, entry.lastSeq);
      const rootId = graph.recordStepCheck(dispatchId, {
        elapsedMs,
        ...(activity?.leaseRemainingMs !== undefined && { leaseRemainingMs: activity.leaseRemainingMs }),
        workerOnline,
        recentProgress: entries,
        ...(undelivered.get(dispatchId)?.length && { undelivered: undelivered.get(dispatchId) }),
      });
      // Only progress a step_check actually carried counts as delivered.
      if (rootId) {
        entry.lastSeq = cursor;
        undelivered.delete(dispatchId);
        void watchers.schedule(rootId);
      }
      entry.timer = setTimeout(fire, checkIntervalMs);
      entry.timer.unref();
    };
    entry.timer = setTimeout(fire, Math.max(10, delayMs));
    entry.timer.unref();
    checkTimers.set(dispatchId, entry);
  }

  function runtime(): Promise<ModelRuntime> {
    if (!runtimePromise) {
      runtimePromise = ModelRuntime.create().then(rt => {
        options.models?.syncToRuntime(rt);
        return rt;
      }).catch(error => {
        runtimePromise = null;
        throw error;
      });
    }
    return runtimePromise;
  }

  async function factory(): Promise<SessionFactory | null> {
    if (options.sessionFactory) return options.sessionFactory;
    if (!factoryPromise) {
      factoryPromise = (async () => {
        const candidates = options.models?.resolveCandidates("main") ?? [];
        const provider = process.env.SUPERAGENT_PI_PROVIDER || "";
        const modelId = process.env.SUPERAGENT_PI_MODEL || "";
        if (!candidates.length && (!provider || !modelId)) {
          runtimeFailure = "SUPERAGENT_PI_PROVIDER/SUPERAGENT_PI_MODEL not configured";
          return null;
        }
        try {
          const rt = await runtime();
          const hasConfigured = candidates.some(c => Boolean(rt.getModel(c.provider, c.model))) ||
            (Boolean(provider && modelId) && Boolean(rt.getModel(provider, modelId)));
          if (!hasConfigured) {
            const label = candidates[0] ? `${candidates[0].provider}/${candidates[0].model}` : `${provider}/${modelId}`;
            logError("pi model lookup", `unknown model ${label}`);
            runtimeFailure = "configured pi model not available";
            return null;
          }
          runtimeFailure = null;
        } catch (err) {
          logError("pi runtime initialization", err);
          runtimeFailure = "pi initialization failed";
          factoryPromise = null;
          return null;
        }
        return createSdkSessionFactory({
          cwd: options.cwd,
          workspaceDir: options.workspaceDir,
          stateDir: options.stateDir,
          runtime,
          models: options.models,
        });
      })();
    }
    return factoryPromise;
  }

  function makeDecide(slot: Slot): DecideCallback {
    return (params: DecisionParams) => {
      try {
        const active = slot.active;
        if (disposed || !active || active.applied || active.taskId !== params.taskId || active.eventId !== params.eventId) {
          throw new Error("decision must match the active task and event exactly once");
        }
        // Reports are committed to the inbox only after the decision itself
        // committed; a rejected decision reports nothing.
        const reports = graph.apply(active.taskId!, active.eventId, params as Decision, actions => {
          for (const item of actions.renewLease) {
            if (options.onLeaseRenew && !options.onLeaseRenew(item.workerId, item.dispatchId)) {
              noteUndelivered(item.dispatchId, "续租未送达（设备刚断开）");
            }
          }
          for (const item of actions.steer) {
            if (options.onSteer && !options.onSteer(item.workerId, item.dispatchId, item.steerId, item.message)) {
              noteUndelivered(item.dispatchId, `纠偏未送达（设备刚断开），不会补发：${item.message.slice(0, 500)}`);
            }
          }
          for (const item of actions.answer) {
            // Not resent here: the Worker re-asks after reconnecting and gets the saved answer.
            if (options.onQuestionAnswer &&
                !options.onQuestionAnswer(item.workerId, item.dispatchId, item.questionId, item.text, item.approved)) {
              noteUndelivered(item.dispatchId, "答复暂未送达（设备刚断开），设备重连后会自动补发");
            }
          }
          for (const item of actions.cancel) {
            clearCheckTimer(item.dispatchId);
            options.onCancel?.(item.workerId, item.dispatchId);
          }
        });
        active.applied = true;
        postWatcherReports(reports);
        options.onVisibleChange?.();
        return { ok: true, message: "Decision saved." };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    };
  }

  function makeRoute(slot: Slot): RouteCallback {
    return (params: RouteParams) => {
      try {
        const active = slot.active;
        if (disposed || !active || active.applied || active.eventId !== params.eventId) {
          throw new Error("route decision must match the active inbox event exactly once");
        }
        const outcome = applyRoute(store, graph, active, params);
        if (!outcome.ok) throw new Error(outcome.error);
        active.applied = true;
        if (params.answer !== undefined) active.answered = true;
        // Wakes fire after the transaction committed, when the router turn ends.
        routeWakes.set(params.eventId, { wakes: outcome.wakes ?? [], cancels: outcome.cancels ?? [] });
        options.onVisibleChange?.();
        return { ok: true, message: outcome.message! };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    };
  }

  // Level two of progressive device routing, read-only, for both roles.
  const inspect: InspectCallback = ({ workerId }) => {
    const detail = inspectDevice(store, devices, workerId, options.sessionIndex);
    return detail
      ? { ok: true, message: JSON.stringify(detail) }
      : { ok: false, message: `unknown worker ${workerId}` };
  };

  const extraTools = [projectsTool(store, devices)];
  if (options.queryContext) extraTools.push(nativeSessionsTool(store, options.queryContext));
  const watchers = new WatcherManager({
    store,
    devices,
    graph,
    stateDir: options.stateDir,
    factory,
    isDisposed: () => disposed,
    makeDecide,
    inspect,
    extraTools,
    dreamMemory: options.dreamMemory,
    onVisibleChange: options.onVisibleChange,
    onCancel: options.onCancel,
    postFailureReport(rootId) {
      postWatcherReports([{ taskId: rootId, type: "failed", text: "任务 watcher 连续失败，已停滞；需要用户关注" }]);
    },
  });

  const mainSlot = new Slot("main", null, {
    systemPrompt: MAIN_SYSTEM_PROMPT,
    sessionDir: path.join(options.stateDir, "pi-sessions"),
    savedFile: () => store.getMeta(MAIN_SESSION_KEY),
    factory,
    route: makeRoute,
    inspect,
    extraTools: [...extraTools, historyTool(store), ...(options.outputTool ? [options.outputTool] : [])],
    onSessionFile: file => store.setMeta(MAIN_SESSION_KEY, file),
    onActivityChange: () => options.onVisibleChange?.(),
  });

  function init(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (!initFlight) {
      initFlight = mainSlot.ensure().then(() => undefined).finally(() => {
        initFlight = null;
        options.onVisibleChange?.();
      });
    }
    return initFlight;
  }

  // --- watcher reports into the main inbox ---

  function postWatcherReports(reports: WatcherReport[]): void {
    store.transaction(() => {
      for (const report of reports) {
        graph.recordWatcherReport(report);
        if (report.type !== "progress") {
          store.setMeta(watcherReportKey(report.taskId), JSON.stringify({ type: report.type, text: report.text }));
        }
      }
    });
    if (reports.some(report => report.type !== "progress")) void scheduleRouter();
  }

  // --- router inbox processing ---

  // Wakes and cancellations queued by a committed route decision, keyed so
  // each is fired once.
  const routeWakes = new Map<string, { wakes: string[]; cancels: string[] }>();

  function fireRouteWakes(eventId: string): void {
    const queued = routeWakes.get(eventId);
    routeWakes.delete(eventId);
    if (!queued) return;
    for (const rootId of queued.wakes) void watchers.schedule(rootId);
    for (const rootId of queued.cancels) void watchers.settleCancellation(rootId);
  }

  async function coordinateRouter(): Promise<void> {
    if (disposed) return;
    const event = store.nextRouterEvent();
    if (!event) return;
    routerWorking = true;
    options.onVisibleChange?.();
    const turn: Turn = { taskId: null, eventId: event.id, applied: false };
    const replyId = `route-answer:${event.id}`;
    // The user's own images ride along inline so the model sees them; other
    // attachments (and oversized images) are readable by path from the payload.
    const attached = event.kind === "user_message"
      ? (event.body as { attachments?: MessageAttachment[] }).attachments
      : undefined;
    const images = options.workspaceDir ? modelImages(options.workspaceDir, attached) : [];
    const settleInterrupted = (): boolean => {
      if (!turn.interrupted) return false;
      const committed = store.transaction(() => {
        if (store.nextRouterEvent()?.id !== event.id) return false;
        store.markRouterEventProcessed(event.id);
        store.markProgressReportsProcessed(turn.progressBoundary ?? 0);
        return true;
      });
      if (committed) {
        turn.applied = true;
        options.onVisibleChange?.();
      }
      return true;
    };
    let unsubscribeDraft: (() => void) | undefined;
    const publishDraft = options.onAssistantDraft;
    try {
      if (publishDraft && event.kind === "user_message" && (event.body as { source?: string }).source !== "system") {
        const session = await mainSlot.ensure();
        unsubscribeDraft = session?.subscribe?.(update => {
          if (disposed || turn.interrupted || turn.answered) return;
          if (update.type === "message_start" && update.message.role === "assistant") publishDraft(null);
          if (update.type !== "message_update" || update.message.role !== "assistant") return;
          const delta = update.assistantMessageEvent;
          if (delta.type !== "text_delta" && delta.type !== "toolcall_start" &&
              delta.type !== "toolcall_delta" && delta.type !== "toolcall_end") return;
          const content = delta.partial.content;
          const calls = content.filter(part => part.type === "toolCall");
          const route = calls.find(call => call.name === ROUTE_TOOL);
          const text = calls.length
            ? (typeof route?.arguments?.answer === "string" ? route.arguments.answer : "")
            : content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
          publishDraft(text.trim() ? { id: dialogueMessageId(null, replyId), text: text.slice(0, 32_768) } : null);
        });
      }
      let attempts = 0;
      let lastPromptError: string | null = null;
      while (attempts < 2 && !turn.applied && !turn.interrupted && !disposed) {
        if (store.nextRouterEvent()?.id !== event.id) break;
        attempts++;
        publishDraft?.(null);
        try {
          const payload = routerPayload(store, graph, event, devices, options.dreamMemory?.() ?? undefined);
          // The drain at apply time covers exactly the reports this payload
          // carries: the boundary is captured with the payload, and anything a
          // watcher writes during the turn outlives it.
          turn.progressBoundary = store.routerInboxBoundary();
          const result = await mainSlot.prompt(JSON.stringify({
            ...payload,
            ...(attempts > 1 && { retry: "The previous turn committed no route decision. Re-read the event and use superagent_route." }),
          }), turn, images.length ? { images } : undefined);
          if (settleInterrupted()) break;
          if (!result.prompted) break;
          const reply = mainSlot.session?.getLastAssistantText?.()?.trim();
          if (reply) {
            const answerText = reply.slice(0, 32_768);
            if (!turn.applied) {
              const committed = store.transaction(() => {
                if (store.nextRouterEvent()?.id !== event.id) return false;
                store.saveDialogue(null, [{
                  id: replyId, role: "assistant", kind: "answer",
                  text: answerText, createdAt: new Date().toISOString(),
                }]);
                store.markRouterEventProcessed(event.id);
                store.markProgressReportsProcessed(turn.progressBoundary ?? 0);
                return true;
              });
              if (committed) {
                turn.applied = true;
                turn.answered = true;
                mainSlot.unavailableReason = null;
                options.onVisibleChange?.();
              }
            } else if (!turn.answered) {
              store.saveDialogue(null, [{
                id: replyId, role: "assistant", kind: "answer",
                text: answerText, createdAt: new Date().toISOString(),
              }]);
              turn.answered = true;
              options.onVisibleChange?.();
            }
          }
        } catch (error) {
          if (settleInterrupted()) break;
          lastPromptError = error instanceof Error ? error.message : String(error);
          logError("Pi router turn", error);
          if (!mainSlot.session) break;
        }
      }
      if (disposed) return;
      if (turn.applied) mainSlot.unavailableReason = null;
      if (!turn.applied) {
        if (store.nextRouterEvent()?.id !== event.id) {
          void scheduleRouter();
          return;
        }
        // The event stays in the inbox, unprocessed: the interface reports the
        // main agent as unavailable and the event is retried on the next wake.
        if (lastPromptError) {
          mainSlot.unavailableReason = sanitizeSecrets(lastPromptError).slice(0, 300);
        }
        logError("Pi router turn", `no route decision committed for ${event.id}; retained in inbox`);
        options.onVisibleChange?.();
        return;
      }
    } finally {
      unsubscribeDraft?.();
      publishDraft?.(null);
      routerWorking = false;
      options.onVisibleChange?.();
    }
    fireRouteWakes(event.id);
    if (store.nextRouterEvent()) void scheduleRouter();
  }

  function scheduleRouter(): Promise<void> {
    if (disposed) return Promise.resolve();
    const run = routerChain.then(() => coordinateRouter());
    routerChain = run.catch(error => logError("Pi router", error));
    return run;
  }

  return {
    get ready() { return mainSlot.session !== null; },
    get busy() { return routerWorking || mainSlot.active !== null; },
    get sessionId() { return mainSlot.session?.sessionId ? String(mainSlot.session.sessionId) : null; },
    get sessionFile() { return mainSlot.session?.sessionFile ? String(mainSlot.session.sessionFile) : null; },
    get unavailableReason() { return runtimeFailure ?? mainSlot.unavailableReason; },
    get tools() { return mainSlot.session?.getActiveToolNames?.() ?? []; },
    init,
    async interruptMain() {
      const active = mainSlot.active;
      if (!active || disposed) return { interrupted: false };
      active.interrupted = true;
      options.onAssistantDraft?.(null);
      try {
        await mainSlot.session?.abort?.();
      } catch (error) {
        logError("interrupting main Pi session", error);
      }
      options.onVisibleChange?.();
      return { interrupted: true };
    },
    deliverReport(row) {
      let rootId: string | null;
      try {
        if (row.kind === "session_brief") {
          // Session briefs exist only with the device's consent (deploy option).
          const workerId = row.dispatchId ? store.getDispatch(row.dispatchId)?.workerId : undefined;
          if (workerId && devices.options(workerId)?.allowBrief === false) {
            throw new ReportRejected("session briefs are disabled for this device");
          }
        }
        rootId = graph.recordReport(row);
      } catch (error) {
        if (!(error instanceof ReportRejected)) throw error;
        store.markReportRejected(row.bindingId, row.reportId, error.message);
        return Promise.resolve();
      }
      if (!rootId) store.ackReport(row.bindingId, row.reportId);
      if (rootId) options.onVisibleChange?.();
      return QUIET_REPORT_KINDS.includes(row.kind) ? Promise.resolve() : watchers.schedule(rootId);
    },
    onDispatchStarted(dispatchId) {
      scheduleDispatchCheck(dispatchId);
    },
    onRunQuestion(workerId, body) {
      const recorded = graph.recordLiveQuestion(workerId, body);
      if (!recorded) return;
      // A re-sent question that was already answered: the answer frame was lost.
      if (recorded.answer) {
        options.onQuestionAnswer?.(workerId, body.dispatchId, body.questionId, recorded.answer.text, recorded.answer.approved);
        return;
      }
      if (recorded.rootId) {
        options.onVisibleChange?.();
        void watchers.schedule(recorded.rootId);
      }
    },
    onResult(taskId) {
      for (const dispatch of store.dispatchesForTask(taskId)) {
        if (!["claimed", "started"].includes(dispatch.status)) clearCheckTimer(dispatch.dispatchId);
      }
      return watchers.schedule(graph.recordResult(taskId));
    },
    postMessage(input) {
      const receipt = graph.postMessage(input);
      if (receipt.ok && !receipt.duplicate) {
        options.onVisibleChange?.();
        if (input.questionId) void watchers.schedule(receipt.taskId ?? null);
        else void scheduleRouter();
      }
      return receipt;
    },
    cancelTask(rootId) {
      const outcome = graph.cancelTask(rootId);
      if (outcome.ok) {
        clearCheckTimersForRoot(rootId);
        options.onVisibleChange?.();
        // The cancel intent is durable before any notification; delivery is
        // best-effort through the same path the router uses, and replays on
        // worker re-registration.
        if (!outcome.alreadyCancelled) void watchers.settleCancellation(rootId);
      }
      return outcome;
    },
    dialogue(taskId) { return graph.dialogue(taskId); },
    snapshot(taskId) { return graph.snapshot(taskId); },
    retireWatcher(rootId) {
      // Archive hides the task without stopping it: the session file persists
      // and the watcher is re-created from it when the next event arrives, so
      // retiring here loses nothing and keeps idle sessions from accumulating.
      return watchers.retireWatcher(rootId);
    },
    watcherStatus(taskId) {
      const rootId = graph.snapshot(taskId)?.rootId ?? taskId;
      if (store.getMeta(watcherFailedKey(rootId))) {
        return { state: "failed", busy: false, ...watcherLastReport(store, rootId) };
      }
      if (!store.getMeta(watcherFileKey(rootId)) && !watchers.has(rootId) && !graph.snapshot(rootId)) return null;
      return {
        state: store.getMeta(watcherRebuiltKey(rootId)) ? "rebuilt" : "active",
        busy: watchers.isBusy(rootId),
        ...watcherLastReport(store, rootId),
      };
    },
    workerOnline() {
      for (const rootId of graph.roots()) graph.release(rootId);
    },
    redeliverPending() {
      const tasks = store.listTasks();
      const remainingReports = tasks.flatMap(task => store.reportsForTask(task.taskId))
        .filter(row => row.deliveryState !== "processed" && row.deliveryState !== "rejected")
        .sort((left, right) => left.receivedAt.localeCompare(right.receivedAt));
      // Rebuild the persisted user-input fence before recovering any results or
      // releasing a dispatch.
      for (const row of remainingReports) {
        try {
          if (!graph.recordReport(row)) store.ackReport(row.bindingId, row.reportId);
        } catch (error) {
          if (error instanceof ReportRejected) store.markReportRejected(row.bindingId, row.reportId, error.message);
          else logError(`recovering report ${row.reportId}`, error);
        }
      }
      for (const task of tasks) {
        if (graph.snapshot(task.taskId)) graph.recordResult(task.taskId);
      }
      for (const rootId of graph.roots()) void watchers.schedule(rootId);
      for (const dispatch of store.activeInFlightDispatches()) {
        const startedMs = Date.parse(dispatch.startedAt ?? dispatch.claimedAt ?? dispatch.createdAt);
        const elapsed = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
        const remainder = checkIntervalMs - (elapsed % checkIntervalMs);
        scheduleDispatchCheck(dispatch.dispatchId, remainder > 0 ? remainder : checkIntervalMs);
      }
      // Unprocessed inbox events survive a restart; resume routing.
      if (store.nextRouterEvent()) void scheduleRouter();
    },
    async syncModels() {
      if (disposed) return;
      if (!mainSlot.session) {
        factoryPromise = null;
      }
      runtimeFailure = null;
      mainSlot.unavailableReason = null;
      if (runtimePromise) {
        const rt = await runtime();
        options.models?.syncToRuntime(rt);
      }
      options.onVisibleChange?.();
      if (store.nextRouterEvent()) void scheduleRouter();
    },
    async createIsolatedSession(input) {
      if (disposed) return null;
      const create = await factory();
      if (!create || disposed) return null;
      return create({
        role: input.role ?? "dream",
        rootId: null,
        systemPrompt: input.systemPrompt,
        sessionDir: input.sessionDir,
        savedFile: null,
        extraTools: input.extraTools,
      });
    },
    async dispose() {
      disposed = true;
      for (const dispatchId of [...checkTimers.keys()]) clearCheckTimer(dispatchId);
      await initFlight;
      await Promise.all([mainSlot.dispose(), watchers.dispose()]);
      await routerChain;
    },
  };
}

import path from "node:path";
import { routingDevices, type DeviceRegistry } from "../devices.js";
import { logError } from "../../shared/diagnostics.js";
import type { CenterStore } from "../store.js";
import type { Coordination } from "../coordination.js";
import { WATCHER_SYSTEM_PROMPT, type DecideCallback, type ExtraToolSpec, type InspectCallback, type SessionFactory } from "../watcher.js";
import { Slot, type Turn } from "./slot.js";

export const MAIN_SESSION_KEY = "pi.sessionFile";
export const watcherFileKey = (rootId: string) => `watcher.${rootId}`;
export const watcherRebuiltKey = (rootId: string) => `watcher.${rootId}.rebuilt`;
export const watcherFailedKey = (rootId: string) => `watcher.${rootId}.failed`;
export const watcherReportKey = (rootId: string) => `watcher.${rootId}.lastReport`;

export function clearWatcherFailureKeys(store: CenterStore, rootId: string): void {
  store.deleteMeta(watcherFailedKey(rootId));
  store.deleteMeta(watcherRebuiltKey(rootId));
}

export interface WatcherManagerDeps {
  store: CenterStore;
  devices: DeviceRegistry;
  graph: Coordination;
  stateDir: string;
  factory(): Promise<SessionFactory | null>;
  isDisposed(): boolean;
  makeDecide(slot: Slot): DecideCallback;
  inspect?: InspectCallback;
  extraTools?: ExtraToolSpec[];
  /** Optional reader returning condensed MEMORY.md for watcher context. */
  dreamMemory?: () => string | null;
  onVisibleChange?(): void;
  onCancel?(workerId: string, dispatchId: string): void;
  /** Reports a watcher committed are posted to the main inbox by the bridge. */
  postFailureReport(rootId: string): void;
}

/**
 * The watcher manager: one Pi session slot per root task, each driven by the
 * events of its own coordination graph. Owns the per-task scheduling queues,
 * the rebuild/stall failure budget, watcher retirement and cancellation
 * settling.
 */
export class WatcherManager {
  private readonly watchers = new Map<string, Slot>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly watcherDir: string;

  constructor(private readonly deps: WatcherManagerDeps) {
    this.watcherDir = path.join(deps.stateDir, "pi-sessions", "watchers");
  }

  watcherSlot(rootId: string): Slot {
    let slot = this.watchers.get(rootId);
    if (!slot) {
      const deps = this.deps;
      slot = new Slot("watcher", rootId, {
        systemPrompt: WATCHER_SYSTEM_PROMPT,
        sessionDir: this.watcherDir,
        savedFile: () => deps.store.getMeta(watcherFileKey(rootId)) || null,
        factory: () => deps.factory(),
        decide: slot => deps.makeDecide(slot),
        ...(deps.inspect && { inspect: deps.inspect }),
        ...(deps.extraTools && { extraTools: deps.extraTools }),
        onSessionFile: file => deps.store.setMeta(watcherFileKey(rootId), file),
        onActivityChange: () => deps.onVisibleChange?.(),
      });
      this.watchers.set(rootId, slot);
    }
    return slot;
  }

  has(rootId: string): boolean {
    return this.watchers.has(rootId);
  }

  isBusy(rootId: string): boolean {
    return Boolean(this.watchers.get(rootId)?.active);
  }

  async retireWatcher(rootId: string): Promise<void> {
    const slot = this.watchers.get(rootId);
    this.watchers.delete(rootId);
    if (slot) await slot.dispose();
  }

  /**
   * The rebuild budget is per failure episode: a successfully committed
   * decision clears it, so one bad event cannot burn the rebuild for an
   * unrelated later one. The terminal failed state is different — once a
   * watcher failed within one episode the task stalls and the router is told;
   * recovery is restarting the center or resubmitting the request as a new task.
   */
  private clearRebuildBudget(rootId: string): void {
    this.deps.store.deleteMeta(watcherRebuiltKey(rootId));
  }

  async coordinate(rootId: string): Promise<void> {
    const { store, graph } = this.deps;
    if (this.deps.isDisposed()) return;
    const event = graph.next(rootId);
    if (!event) {
      graph.release(rootId);
      // Nothing left to do: a terminal task's watcher session is retired so Pi
      // sessions do not leak. Live watchers stay: they wait for new events.
      const snapshot = graph.snapshot(rootId);
      if (!snapshot) return;
      const terminal = snapshot.finished || snapshot.cancelled ||
        !store.getTask(rootId) || !!store.getTask(rootId)!.archivedAt;
      if (terminal && this.watchers.has(rootId)) await this.retireWatcher(rootId);
      return;
    }
    if (store.getMeta(watcherFailedKey(rootId))) {
      // A terminally failed watcher never comes back; the task is already
      // stalled and the router has been told.
      return;
    }
    const outcome = await this.runWatcherTurn(rootId, event);
    if (this.deps.isDisposed()) return;
    if (outcome === "applied") {
      this.clearRebuildBudget(rootId);
      if (graph.next(rootId)) {
        void this.schedule(rootId);
      } else {
        graph.release(rootId);
        const snapshot = graph.snapshot(rootId);
        if (snapshot?.finished || snapshot?.cancelled) await this.retireWatcher(rootId);
      }
      return;
    }
    if (outcome === "moved") {
      void this.schedule(rootId);
      return;
    }
    if (outcome === "cancelled") {
      // The watcher turn was aborted by a user cancellation. The event still
      // belongs to a cancelled graph; dropping the watcher here is not a
      // failure and must not consume the rebuild budget.
      await this.retireWatcher(rootId);
      return;
    }
    // The watcher could not commit a decision: rebuild once with a fresh
    // session file, then stall the task and report the failure to the router.
    const rebuilt = store.getMeta(watcherRebuiltKey(rootId));
    if (!rebuilt) {
      store.setMeta(watcherRebuiltKey(rootId), new Date().toISOString());
      store.setMeta(watcherFileKey(rootId), "");
      logError(`watcher for ${rootId}`, "rebuilding with a fresh session file after a failed turn");
      await this.retireWatcher(rootId);
      if (!this.deps.isDisposed()) void this.schedule(rootId);
      return;
    }
    store.transaction(() => {
      graph.stall(rootId, event.id, 2, "watcher failed twice; task needs attention");
      if (!store.getMeta(watcherFailedKey(rootId))) {
        store.setMeta(watcherFailedKey(rootId), "watcher failed after one rebuild");
      }
    });
    this.deps.postFailureReport(rootId);
    await this.retireWatcher(rootId);
    this.deps.onVisibleChange?.();
  }

  private async runWatcherTurn(rootId: string, event: NonNullable<ReturnType<Coordination["next"]>>): Promise<"applied" | "moved" | "cancelled" | "failed"> {
    const { store, graph } = this.deps;
    const slot = this.watcherSlot(rootId);
    const turn: Turn = { taskId: rootId, eventId: event.id, applied: false };
    let attempts = 0;
    while (attempts < 2 && !turn.applied && !this.deps.isDisposed()) {
      if (graph.next(rootId)?.id !== event.id) return "moved";
      attempts++;
      try {
        const memory = this.deps.dreamMemory?.() ?? undefined;
        const result = await slot.prompt(JSON.stringify({
          coordination: { taskId: rootId, eventId: event.id, trigger: event },
          task: graph.snapshot(rootId),
          workers: routingDevices(store, this.deps.devices),
          ...(memory && { memory }),
          ...(attempts > 1 && { retry: "The previous turn committed no decision. Re-read recent events and use the coordination tool." }),
        }), turn);
        if (!result.prompted) break;
      } catch (error) {
        logError(`Pi coordination ${rootId}`, error);
        if (!slot.session) break;
      }
    }
    if (turn.applied) return "applied";
    if (graph.next(rootId)?.id !== event.id) return "moved";
    // The watcher slot was retired mid-turn (a user cancellation aborts the
    // turn). That is not a watcher failure: it must not consume the rebuild
    // budget or stall the task.
    if (!this.watchers.has(rootId)) return "cancelled";
    return "failed";
  }

  schedule(rootId: string | null): Promise<void> {
    if (!rootId || this.deps.isDisposed()) return Promise.resolve();
    const previous = this.queues.get(rootId) ?? Promise.resolve();
    const run = previous.then(() => this.coordinate(rootId));
    const tail = run.catch(error => logError(`Pi coordination ${rootId}`, error));
    this.queues.set(rootId, tail);
    void tail.finally(() => {
      if (this.queues.get(rootId) === tail) this.queues.delete(rootId);
    });
    return run;
  }

  /**
   * Best-effort cancel delivery after the durable intent committed: push the
   * cancel frame to every in-flight worker and stop the task's watcher turn.
   * A reconnecting worker replays outstanding cancels on registration, so a
   * missed push here is not lost. This is the single delivery path for every
   * cancellation entry point (HTTP cancel, router cancelTask).
   */
  async settleCancellation(rootId: string): Promise<void> {
    const { store, graph } = this.deps;
    const outcome = graph.cancelTask(rootId);
    if (outcome.ok) {
      for (const workerId of outcome.notify) {
        for (const row of store.pendingCancels(workerId)) this.deps.onCancel?.(workerId, row.dispatchId);
      }
    }
    const slot = this.watchers.get(rootId);
    if (!slot) return;
    if (slot.active && slot.session) {
      // Stop the cancelled task's in-flight watcher turn. Even if the model
      // commits before the abort lands, the decision is rejected against the
      // cancelled graph; retiring the slot afterwards keeps that rejection from
      // being misread as a watcher failure (see coordinate's "cancelled" path).
      try {
        await slot.session.abort?.();
      } catch (error) {
        logError(`aborting watcher turn for cancelled task ${rootId}`, error);
      }
    }
    await this.retireWatcher(rootId);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.watchers.keys()].map(rootId => this.retireWatcher(rootId)));
    await Promise.all([...this.queues.values()]);
  }
}

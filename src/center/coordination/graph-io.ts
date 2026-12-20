import type { CenterStore } from "../store.js";
import type { CoordinationEvent, Graph, Waiting } from "./types.js";

/**
 * Graph persistence primitives: read/normalize, write, event append/process
 * and the root task status projection. Everything here is a pure function of
 * the store plus the plain serialized graph object, so intake, apply and view
 * code share exactly one implementation of the state machine's atoms.
 */

export function readGraph(store: CenterStore, taskId: string): Graph | null {
  const state = store.readCoordination(taskId);
  if (state === null) return null;
  return JSON.parse(state) as Graph;
}

export function writeGraph(store: CenterStore, graph: Graph): void {
  store.transaction(() => {
    store.saveCoordination(graph.rootId, JSON.stringify(graph));
    if (graph.conversation) store.saveDialogue(graph.rootId, graph.conversation);
  });
}

export function updateRootStatus(store: CenterStore, graph: Graph): void {
  if (graph.cancelled) {
    store.updateTaskStatus(graph.rootId, "cancelled", graph.cancelled.summary);
  } else if (graph.finished) {
    store.updateTaskStatus(graph.rootId, graph.finished.status, graph.finished.answer);
  } else if (graph.stalled) {
    store.updateTaskStatus(graph.rootId, "coordination_stalled", graph.stalled.reason);
  } else {
    store.updateTaskStatus(graph.rootId, graph.waiting ? "waiting" : "running", graph.waiting?.question ?? null);
  }
}

/** Questions on screen; every recorded question carries its questionId. */
export function activeQuestions(graph: Graph): Array<Waiting & { questionId: string }> {
  return (graph.waiting ? [graph.waiting, ...(graph.queuedQuestions ?? [])] : []) as Array<Waiting & { questionId: string }>;
}

export function reopenGraph(graph: Graph): void {
  if (graph.finished) {
    graph.historicalStepIds = graph.steps.map(step => step.id);
    delete graph.finished;
  }
  // A user supplement revives a cancelled coordination: new messages must
  // reach Pi again, and release() resumes work on the surviving steps.
  delete graph.cancelled;
}

export function appendEvent(store: CenterStore, graph: Graph, event: CoordinationEvent): boolean {
  if (graph.events.some(previous => previous.id === event.id)) return false;
  graph.events.push(event);
  if (event.wake && event.reportId && graph.finished) {
    reopenGraph(graph);
    updateRootStatus(store, graph);
  }
  if (event.kind === "user_change") {
    for (const step of graph.steps) {
      if (!step.cancelled && !step.held && store.revisePlannedTask(step.childId, "held")) {
        step.held = true;
      }
    }
  }
  return true;
}

export function processEvent(store: CenterStore, event: CoordinationEvent): void {
  event.processed = true;
  if (event.reportId && event.source) store.ackReport(event.source.bindingId, event.reportId);
}

export function nextEvent(graph: Graph): CoordinationEvent | undefined {
  if (graph.cancelled) return undefined;
  if (graph.finished) {
    // A finished root's watcher still answers forwarded user messages and
    // native reverse-sync changes; both reopen the graph on arrival.
    return graph.events.findLast(event => event.kind === "user_change" && !event.processed) ??
      graph.events.find(event => event.kind === "user_message" && !event.processed);
  }
  return graph.events.findLast(event => event.kind === "user_change" && !event.processed) ??
    graph.events.find(event => event.wake && !event.processed);
}

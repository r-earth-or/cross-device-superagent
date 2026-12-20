import type { CenterStore, ReportRow } from "./store.js";
import { nextEvent, readGraph } from "./coordination/graph-io.js";
import { buildDialogue, buildSnapshot, restoreDialogue } from "./coordination/views.js";
import { applyDecision, releaseGraph } from "./coordination/apply.js";
import {
  answerQuestionFromRoute,
  cancelTask,
  createTaskFromRoute,
  forwardUserMessage,
  postMessage,
  recordReport,
  recordResult,
  recordStepCheck,
  recordLiveQuestion,
  recordWatcherReport,
  stallTask,
} from "./coordination/intake.js";

export type {
  ConsoleReceipt,
  CoordinationEvent,
  Decision,
  DecisionActions,
  StepInput,
  WatcherReport,
} from "./coordination/types.js";

/**
 * The coordination facade. The implementation is split by responsibility
 * under coordination/ and this class only wires the modules together:
 *
 * - coordination/types.ts — graph, event and decision shapes
 * - coordination/graph-io.ts — graph persistence atoms (read/normalize/write,
 *   event append/process, the root status projection)
 * - coordination/views.ts — read-only projections (dialogue, snapshot,
 *   evidence chains, restart restoration)
 * - coordination/steps.ts — step validation: dependencies, eligibility,
 *   binding ownership, circular-reply guard
 * - coordination/intake.ts — event intake: console messages, router-driven
 *   operations, worker reports/results, cancellation
 * - coordination/apply.ts — decision application and dispatch release
 *
 * The consistency core keeps its validation rules, SQL statements and
 * transaction boundaries in one place.
 */
export class Coordination {
  constructor(private readonly store: CenterStore, private readonly onDispatch?: (workerId?: string) => void) {}

  stall(rootId: string, eventId: string, attempts: number, reason: string): void {
    stallTask(this.store, rootId, eventId, attempts, reason);
  }

  dialogue(taskId: string) {
    return buildDialogue(this.store, taskId);
  }

  restoreDialogue(): void {
    restoreDialogue(this.store);
  }

  postMessage(input: Parameters<typeof postMessage>[1]): ReturnType<typeof postMessage> {
    return postMessage(this.store, input);
  }

  createTaskFromRoute(eventId: string, input: Parameters<typeof createTaskFromRoute>[2]) {
    return createTaskFromRoute(this.store, eventId, input);
  }

  recordWatcherReport(report: Parameters<typeof recordWatcherReport>[1]): void {
    recordWatcherReport(this.store, report);
  }

  forwardUserMessage(rootId: string, routerEventId: string, input: Parameters<typeof forwardUserMessage>[3]) {
    return forwardUserMessage(this.store, rootId, routerEventId, input);
  }

  answerQuestionFromRoute(rootId: string, questionId: string, routerEventId: string, input: Parameters<typeof answerQuestionFromRoute>[4]) {
    return answerQuestionFromRoute(this.store, rootId, questionId, routerEventId, input);
  }

  cancelTask(rootId: string) {
    return cancelTask(this.store, rootId);
  }

  snapshot(taskId: string) {
    return buildSnapshot(this.store, taskId);
  }

  roots(): string[] {
    return this.store.coordinationRoots();
  }

  next(rootId: string) {
    const graph = readGraph(this.store, rootId);
    return graph ? nextEvent(graph) : undefined;
  }

  recordReport(row: ReportRow): string | null {
    return recordReport(this.store, row);
  }

  recordResult(taskId: string): string | null {
    return recordResult(this.store, taskId);
  }

  recordLiveQuestion(workerId: string, body: Parameters<typeof recordLiveQuestion>[2]) {
    return recordLiveQuestion(this.store, workerId, body);
  }

  recordStepCheck(
    dispatchId: string,
    checkPayload: Parameters<typeof recordStepCheck>[2],
  ): string | null {
    return recordStepCheck(this.store, dispatchId, checkPayload);
  }

  apply(
    rootId: string,
    eventId: string,
    decision: Parameters<typeof applyDecision>[3],
    onActions?: Parameters<typeof applyDecision>[4],
  ) {
    return applyDecision(this.store, rootId, eventId, decision, onActions);
  }

  release(rootId: string): void {
    releaseGraph(this.store, rootId, this.onDispatch);
  }
}

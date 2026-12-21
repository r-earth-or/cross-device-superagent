import type { DispatchAttachment, WorkBrief } from "../../protocol/index.js";
import type { DialogueEntry, QuestionOption } from "../../protocol/console.js";

export type QuestionOptionInput = string | QuestionOption;

export interface StepInput {
  id: string;
  goal: string;
  workerId?: string;
  pluginId?: string;
  brief: WorkBrief;
  dependsOn: string[];
  resumeBindingId?: string;
  nativeSessionId?: string;
  /** Ids of the task's user attachments this step must deliver to the worker. */
  attachments?: string[];
}

export interface Step extends Omit<StepInput, "workerId" | "pluginId" | "attachments"> {
  workerId: string;
  pluginId: string;
  /** Resolved deliveries; the worker pulls and verifies each before running. */
  attachments?: DispatchAttachment[];
  childId: string;
  cancelled: boolean;
  held: boolean;
  evidence?: string;
}

export interface Waiting {
  question: string;
  bindingId?: string;
  questionId?: string;
  /** The live_question this user question is about. */
  liveQuestionId?: string;
  /** Optional structured choices shown alongside free-text reply. */
  options?: QuestionOption[];
  /** True when the user may select multiple options. */
  multiSelect?: boolean;
}

/** Body of a live_question event: a running native agent asking mid-turn. */
export interface LiveQuestionBody {
  stepId: string;
  dispatchId: string;
  questionId: string;
  kind: "question" | "plan_approval";
  text: string;
  options?: string[];
  answer?: { text: string; approved?: boolean; at: string };
}

export interface CoordinationEvent {
  id: string;
  kind: string;
  body: unknown;
  source?: { workerId: string | null; bindingId: string; harnessSessionRef: string; taskId: string };
  wake: boolean;
  processed: boolean;
  reportId?: string;
}

export type ConsoleReceipt =
  // taskId is only a client-sequencing hint: absent when routing has not tied
  // the message to any task. It is never a routing decision.
  | { ok: true; taskId?: string; requestId: string; duplicate: boolean }
  | { ok: false; status: 404 | 409; error: string };

export interface Graph {
  conversation?: DialogueEntry[];
  historicalStepIds?: string[];
  rootId: string;
  steps: Step[];
  events: CoordinationEvent[];
  waiting?: Waiting;
  queuedQuestions?: Waiting[];
  stalled?: { eventId: string; attempts: number; reason: string; since: string };
  finished?: { status: "completed" | "failed"; answer: string };
  cancelled?: { at: string; summary: string };
}

export interface Decision {
  answer?: string;
  steps?: StepInput[];
  cancel?: string[];
  renewLease?: string[];
  steer?: { id: string; message: string }[];
  answerQuestion?: { questionId: string; text: string; approved?: boolean }[];
  accept?: { id: string; evidence: string }[];
  waiting?: Omit<Waiting, "options"> & { options?: QuestionOptionInput[] };
  finish?: { status: "completed" | "failed"; answer: string };
  report?: { type: "progress" | "escalation"; text: string };
}

export interface DecisionActions {
  renewLease: { workerId: string; dispatchId: string }[];
  steer: { workerId: string; dispatchId: string; steerId: string; message: string }[];
  answer: { workerId: string; dispatchId: string; questionId: string; text: string; approved?: boolean }[];
  cancel: { workerId: string; dispatchId: string }[];
}

export interface WatcherReport {
  taskId: string;
  type: "progress" | "question" | "done" | "failed" | "escalation";
  text: string;
  questionId?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
}

export class ReplyConflict extends Error {}

export function hasText(value: string, max = 4096): boolean {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

export function sessionKey(step: Step, nativeRef: string): string {
  return `${step.workerId}/${step.pluginId}/${nativeRef}`;
}

import type { CenterStore } from "../store.js";
import { DISPATCH_ATTACHMENT_LIMIT, nativeSessionIdSchema, type DispatchAttachment } from "../../protocol/index.js";
import type { MessageAttachment } from "../../protocol/console.js";
import { SESSION_APPEND_CAPABILITY } from "../../protocol/worker-ws.js";
import { updateRootStatus } from "./graph-io.js";
import { dispatchOf } from "./views.js";
import type { Graph, Step, StepInput } from "./types.js";

/**
 * Decision validation for steps: dependency shape, worker/plugin eligibility,
 * binding ownership and the circular-dependency guard for bound replies.
 * Every function throws with user-facing guidance; nothing mutates state.
 */

export function bindingTarget(store: CenterStore, graph: Graph, bindingId: string) {
  const binding = store.getBinding(bindingId);
  const owner = binding && graph.steps.find(step => step.childId === binding.taskId);
  const dispatch = binding && store.getDispatch(binding.dispatchId);
  if (!owner || !dispatch || dispatch.workerId !== owner.workerId || dispatch.pluginId !== owner.pluginId ||
      dispatch.claimedBy !== owner.workerId || dispatch.status === "execution_unknown") {
    throw new Error("binding does not belong to a known execution on this task");
  }
  return owner;
}

/** Every user attachment this task received: the brief's and each forwarded message's. */
export function taskAttachments(graph: Graph): MessageAttachment[] {
  const seen = new Map<string, MessageAttachment>();
  for (const event of graph.events) {
    const list = (event.body as { attachments?: unknown } | null)?.attachments;
    if (!Array.isArray(list)) continue;
    for (const attachment of list as MessageAttachment[]) {
      if (attachment && typeof attachment.id === "string" && !seen.has(attachment.id)) seen.set(attachment.id, attachment);
    }
  }
  return [...seen.values()];
}

/** Resolve a step's attachment ids against the files the user gave this task. */
function stepAttachments(graph: Graph, ids: string[] | undefined): DispatchAttachment[] | undefined {
  if (!ids?.length) return undefined;
  if (new Set(ids).size !== ids.length) throw new Error("list each attachment once per step");
  if (ids.length > DISPATCH_ATTACHMENT_LIMIT) throw new Error(`a step delivers at most ${DISPATCH_ATTACHMENT_LIMIT} attachments`);
  const known = new Map(taskAttachments(graph).map(attachment => [attachment.id, attachment]));
  return ids.map(id => {
    const attachment = known.get(id);
    if (!attachment) {
      throw new Error(`unknown attachment ${id}; deliver only attachment ids this task received (${[...known.keys()].join(", ") || "none"})`);
    }
    if (!attachment.sha256) throw new Error(`attachment ${attachment.name} predates file delivery; ask the user to upload it again`);
    const { name, mime, size, sha256 } = attachment;
    return { id, name, mime, size, sha256 };
  });
}

function validateSessionAppendEligibility(
  store: CenterStore,
  graph: Graph,
  workerId: string,
  plugin: { id: string; capabilities: string[]; contexts?: Array<{ path: string; resumable: boolean }> },
  workspace: string | undefined,
  nativeSessionId: string,
): void {
  if (!plugin.capabilities.includes(SESSION_APPEND_CAPABILITY) ||
      !workspace || !plugin.contexts?.some(context => context.path === workspace && context.resumable)) {
    throw new Error("choose a plugin and declared resumable workspace that support existing-session append");
  }
  const history = store.dispatchesForSession(workerId, plugin.id, nativeSessionId);
  if (history.some(item => ["pending", "claimed", "started", "execution_unknown"].includes(item.status)) ||
      history[0]?.status === "waiting") {
    throw new Error("the selected session has active work, unresolved execution or a pending question");
  }
  if (history.some(item => item.bindingId && graph.steps.some(step => step.childId === item.taskId))) {
    throw new Error("choose the recorded resumeBindingId for a session already bound to this task");
  }
}

export function normalizeStep(store: CenterStore, graph: Graph, input: StepInput): Omit<Step, "childId"> {
  if (new Set(input.dependsOn).size !== input.dependsOn.length ||
      input.dependsOn.some(id => id === input.id || !graph.steps.some(step => step.id === id && !step.cancelled && !step.held))) {
    throw new Error("dependencies must reference earlier active steps");
  }
  if (input.brief.operation === "reply" && !input.resumeBindingId && !input.nativeSessionId) {
    throw new Error("reply requires a resumeBindingId or a nativeSessionId from superagent_sessions");
  }
  if (input.nativeSessionId !== undefined && (!nativeSessionIdSchema.safeParse(input.nativeSessionId).success ||
      input.resumeBindingId || !input.brief.workspace)) {
    throw new Error("a nativeSessionId requires an explicit workspace and no resumeBindingId");
  }
  const host = input.resumeBindingId ? bindingTarget(store, graph, input.resumeBindingId) : null;
  if (host && ((input.workerId && host.workerId !== input.workerId) ||
      (input.pluginId && host.pluginId !== input.pluginId))) {
    throw new Error("target does not match the bound worker and plugin");
  }
  const workerId = host?.workerId ?? input.workerId;
  const worker = workerId && store.getWorker(workerId);
  if (!worker || !workerId) throw new Error("choose a registered worker");
  const chosen = host?.pluginId ?? input.pluginId;
  // A user-disabled plugin is never a candidate. Name it so the model re-plans.
  if (chosen && store.isPluginDisabled(workerId, chosen)) {
    throw new Error(`plugin ${chosen} on worker ${workerId} is disabled by user; choose another worker or plugin`);
  }
  const eligible = worker.plugins.filter(plugin => plugin.capabilities.includes(input.brief.operation) &&
    (!input.brief.planFirst || plugin.capabilities.includes("plan_first")) &&
    (!(host || input.nativeSessionId) || plugin.capabilities.includes("resume")) && !store.isPluginDisabled(workerId, plugin.id));
  const pluginId = chosen ?? (eligible.length === 1 ? eligible[0].id : undefined);
  if (!pluginId) {
    throw new Error(`name the plugin (harness) for this step; worker ${workerId} offers: ${eligible.map(plugin => plugin.id).join(", ") || "none"}`);
  }
  const plugin = eligible.find(plugin => plugin.id === pluginId);
  if (!plugin) throw new Error("choose a plugin with the required capabilities");
  if (input.nativeSessionId) {
    validateSessionAppendEligibility(store, graph, workerId, plugin, input.brief.workspace, input.nativeSessionId);
  }
  const { attachments: ids, ...rest } = input;
  const attachments = stepAttachments(graph, ids);
  return { ...rest, workerId, pluginId, cancelled: false, held: false, ...(attachments && { attachments }) };
}

export function sourceStep(store: CenterStore, graph: Graph, step: Step): Step | undefined {
  const binding = step.resumeBindingId && store.getBinding(step.resumeBindingId);
  return binding ? graph.steps.find(owner => owner.childId === binding.taskId) : undefined;
}

export function replyHasCircularDependency(store: CenterStore, graph: Graph, reply: Step): boolean {
  const origin = sourceStep(store, graph, reply);
  const status = origin && dispatchOf(store, origin)?.status;
  if (!origin || (status !== "waiting" && status !== "started")) return false;
  const seen = new Set<string>();
  const reachesOrigin = (step: Step): boolean => {
    if (step.evidence || seen.has(step.id)) return false;
    if (step === origin) return true;
    seen.add(step.id);
    return step.dependsOn.some(id => {
      const dependency = graph.steps.find(item => item.id === id);
      return dependency !== undefined && reachesOrigin(dependency);
    });
  };
  return reply.dependsOn.some(id => {
    const dependency = graph.steps.find(item => item.id === id);
    // The original invocation only needs to reach its waiting checkpoint.
    return dependency !== undefined && dependency !== origin && reachesOrigin(dependency);
  });
}

export function inFlightWorkers(store: CenterStore, rootId: string, graph: Graph | null): string[] {
  const workers = new Set<string>();
  const scan = (taskId: string) => {
    for (const dispatch of store.dispatchesForTask(taskId)) {
      if (["claimed", "started"].includes(dispatch.status) && dispatch.cancelRequestedAt && dispatch.claimedBy) {
        workers.add(dispatch.claimedBy);
      }
    }
  };
  scan(rootId);
  for (const childId of graph ? graph.steps.map(step => step.childId) : []) scan(childId);
  return [...workers];
}

export function resolveUncertainty(store: CenterStore, graph: Graph, dispatchId: string): boolean {
  const eventId = `result:${dispatchId}:execution_unknown`;
  const uncertainty = graph.events.find(event => event.id === eventId);
  if (!uncertainty) return false;
  const wasPending = !uncertainty.processed;
  uncertainty.processed = true;
  const questions = graph.waiting ? [graph.waiting, ...(graph.queuedQuestions ?? [])] : [];
  const remaining = questions.filter(question => question.questionId !== eventId &&
    question.questionId !== `${graph.rootId}:${eventId}`);
  const wasStalled = graph.stalled?.eventId === eventId;
  if (wasStalled) delete graph.stalled;
  if (remaining.length !== questions.length || wasStalled) {
    const [first, ...rest] = remaining;
    graph.waiting = first;
    graph.queuedQuestions = rest;
    updateRootStatus(store, graph);
    return true;
  }
  return wasPending;
}

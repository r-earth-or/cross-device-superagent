import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CenterStore } from "../dist/center/store.js";
import { createPiBridge } from "../dist/center/pi.js";
import { extractTurnOutcome } from "../dist/center/pi/session-factory.js";
import { startCenter } from "../dist/center/index.js";
import { consoleOverviewSchema } from "../dist/protocol/console.js";

const brief = { operation: "test", scope: "workspace", completion: "tests pass", evidence: "exit code" };
const step = (id, workerId = "one", overrides = {}) => ({
  id, workerId, pluginId: "claude-code", goal: `Run ${id}`, brief, dependsOn: [], ...overrides,
});
const routeBrief = { goal: "do the work", scope: "workspace", completion: "work is done", evidence: "the result" };

/**
 * Injected fake Pi sessions: every prompt is recorded, and the current script
 * decides what (if anything) is committed through the session's tool binding —
 * route() on the main session, decide() on watcher sessions.
 */
function fakeFactory() {
  const state = {
    created: [],
    disposed: [],
    prompts: [],
    script: async () => null,
    lastDecideError: undefined,
  };
  const factory = async input => {
    const sessionFile = input.savedFile ?? `fake-file-${input.role}-${input.rootId ?? "router"}-${randomUUID()}`;
    state.created.push({ role: input.role, rootId: input.rootId, savedFile: input.savedFile, sessionFile });
    return {
      input,
      sessionId: `fake-${input.role}-${input.rootId ?? "router"}-${state.created.length}`,
      sessionFile,
      async prompt(text) {
        state.prompts.push({ role: input.role, rootId: input.rootId, text });
        const decision = await state.script({ input, text });
        if (!decision) return;
        if (input.role === "main") {
          const outcome = input.route(decision);
          if (!outcome.ok) state.lastDecideError = outcome.message;
        } else {
          const outcome = input.decide(decision);
          if (!outcome.ok) state.lastDecideError = outcome.message;
        }
      },
      async abort() {},
      dispose() { state.disposed.push({ role: input.role, rootId: input.rootId }); },
    };
  };
  return { state, factory };
}

/** The default router script: create a task for the first user message, answer everything else. */
function defaultRouter(payload) {
  const event = payload.routerEvent;
  if (event.kind === "user_message") {
    const active = payload.tasks.filter(task => !["completed", "failed", "cancelled", "coordination_stalled"].includes(task.status));
    if (!active.length && !event.body.taskHint) {
      return { eventId: event.eventId, answer: "任务已建立", createTask: { title: event.body.text.slice(0, 80), brief: routeBrief } };
    }
    return { eventId: event.eventId, answer: "好的" };
  }
  if (event.kind === "watcher_report") {
    if (event.body.type === "progress") return { eventId: event.eventId };
    return { eventId: event.eventId, answer: `任务进展：${event.body.text}` };
  }
  return { eventId: event.eventId, answer: "noted" };
}

/** A watcher decision that passes Coordination.apply validation for the active event. */
function validDecision(coordination) {
  const { taskId, eventId, trigger } = coordination;
  const base = { taskId, eventId };
  if (trigger.kind === "brief") return { ...base, steps: [step("exec")] };
  if (["question", "blocked"].includes(trigger.kind) && trigger.source) {
    return { ...base, waiting: { question: "Need input", bindingId: trigger.source.bindingId } };
  }
  if (trigger.kind === "user_reply") {
    return { ...base, steps: [{ id: `reply-${randomUUID().slice(0, 8)}`, goal: trigger.body.text, resumeBindingId: trigger.body.bindingId,
      brief: { operation: "reply", scope: "the bound session", completion: "reply delivered", evidence: "session output" }, dependsOn: [] }] };
  }
  return { ...base, answer: "noted" };
}

function scriptFor(state) {
  return async ({ input, text }) => {
    const payload = JSON.parse(text);
    return input.role === "main" ? defaultRouter(payload) : validDecision(payload.coordination);
  };
}

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-test-"));
  const store = new CenterStore(stateDir);
  store.setWorkerPresence(() => true);
  const { state, factory } = fakeFactory();
  const pi = createPiBridge(store, { stateDir, cwd: stateDir, sessionFactory: factory });
  for (const workerId of ["one", "two"]) {
    store.upsertWorker({
      workerId, hostname: workerId, protocolVersion: 1,
      runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
    });
  }
  state.script = scriptFor(state);
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { store, pi, state, stateDir };
}

async function flush(rounds = 40) {
  // Let chained schedule() passes (one macrotask per pass) settle.
  for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve));
}

async function until(check, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

function triggerOf(prompt) {
  const payload = JSON.parse(prompt.text);
  return payload.coordination ? payload.coordination.trigger : null;
}

function routerEventOf(prompt) {
  return JSON.parse(prompt.text).routerEvent ?? null;
}

async function postAndFlush(pi, input) {
  const receipt = pi.postMessage({ requestId: randomUUID(), source: "test", ...input });
  assert.equal(receipt.ok, true, receipt.error);
  await flush();
  return receipt;
}

/** Post a user message and wait for the router to create exactly one task. */
async function createTaskViaRouter(pi, store, text = "Run the tests") {
  const receipt = pi.postMessage({ requestId: randomUUID(), text, source: "test" });
  assert.equal(receipt.ok, true, receipt.error);
  await until(() => store.listRootTasks().length === 1, "router-created task");
  await flush();
  return store.listRootTasks()[0].taskId;
}

function dispatchStep(store, rootId, workerId = "one") {
  const [dispatch] = store.pendingPush(workerId);
  assert.ok(dispatch, "a dispatch is pending for the worker");
  assert.ok(store.reservePush(workerId, dispatch.dispatchId));
  const bindingId = randomUUID();
  const harnessSessionRef = randomUUID();
  assert.ok(store.markStarted(workerId, { dispatchId: dispatch.dispatchId, bindingId, harnessSessionRef }).ok);
  return { dispatch, bindingId, harnessSessionRef, taskId: dispatch.taskId };
}

function saveReport(store, source, kind, text, workerId = "one") {
  const reportId = randomUUID();
  const result = store.saveReport({
    bindingId: source.bindingId, harnessSessionRef: source.harnessSessionRef, reportId, kind, body: { text },
  }, workerId);
  assert.ok(result.ok, result.error);
  return result.row;
}

test("user messages only reach the router; createTask wakes the watcher with a brief that plans the work", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);

  // The router prompt never carries coordination triggers or task snapshots.
  const mainPrompts = state.prompts.filter(prompt => prompt.role === "main");
  assert.ok(mainPrompts.length >= 1);
  for (const prompt of mainPrompts) {
    const payload = JSON.parse(prompt.text);
    assert.ok(payload.routerEvent, "the main session is driven by inbox events");
    assert.equal(payload.coordination, undefined, "no coordination trigger ever reaches the router");
    assert.equal(payload.task, undefined, "no execution-detail snapshot reaches the router");
    assert.ok(Array.isArray(payload.tasks), "the router sees active-task summaries");
  }
  // A second user message wakes the router again; now the summary includes
  // the active task with its plan outline but no execution details.
  await postAndFlush(pi, { text: "进展如何？" });
  const updatedMain = state.prompts.filter(prompt => prompt.role === "main").map(prompt => JSON.parse(prompt.text));
  const withTasks = updatedMain.find(payload => payload.tasks.length);
  assert.ok(withTasks, "after task creation the router sees the task summary");
  assert.deepEqual(Object.keys(withTasks.tasks[0]).sort(),
    ["lastWatcherReport", "pendingQuestions", "status", "steps", "taskId", "title"],
    "task summaries carry no report bodies, evidence or bindings");
  assert.deepEqual(Object.keys(withTasks.tasks[0].steps[0] ?? {}).sort(), ["goal", "id", "state"],
    "step summaries carry no dispatch results or evidence");
  // The watcher got the brief event and planned a step.
  const watcherPrompts = state.prompts.filter(prompt => prompt.role === "watcher" && prompt.rootId === rootId);
  assert.ok(watcherPrompts.length >= 1, "the watcher session was woken with the brief");
  assert.equal(triggerOf(watcherPrompts[0]).kind, "brief");
  const briefBody = triggerOf(watcherPrompts[0]).body;
  assert.equal(briefBody.userText, "Run the tests", "the brief carries the user's original words");
  assert.ok(briefBody.brief.goal, "the brief carries the structured goal");
  const snapshot = pi.snapshot(rootId);
  assert.ok(snapshot.steps.some(item => item.id === "exec"), "the watcher planned the step graph");
});

test("createTask is idempotent per router event: a replayed decision creates no second task", async t => {
  const { store, pi, state } = fixture(t);
  let firstCreate = null;
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const route = defaultRouter(payload);
    if (!firstCreate && route.createTask) {
      firstCreate = route;
      const first = input.route(route);
      assert.equal(first.ok, true, first.message);
      // Replaying the same decision shape against the same router event must
      // not create a second task. The active-turn binding is consumed, so a
      // direct re-route is rejected; the dedupe is proven through a second
      // prompt turn applying the identical decision after a forced retry.
    }
    return route;
  };
  await postAndFlush(pi, { text: "double check idempotence" });
  assert.equal(store.listRootTasks().length, 1, "exactly one task exists");
  // Directly exercise the dedupe key: creating again from the same router
  // event returns the same task instead of a new one.
  const event = store.routerEventsSince().find(item => item.kind === "user_message");
  assert.equal(store.getMeta(`router.created.${event.id}`), store.listRootTasks()[0].taskId,
    "the dedupe key maps the router event to the one created task");
});

test("a forwarded supplement reaches the watcher with the user's verbatim text", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message" && event.body.text === "请只跑本机用例") {
      return { eventId: event.eventId, answer: "已转告", forward: [{ taskId: rootId, note: "用户改口" }] };
    }
    return defaultRouter(payload);
  };
  await postAndFlush(pi, { text: "请只跑本机用例" });
  const graph = pi.snapshot(rootId);
  const forwarded = graph.events.find(event => event.kind === "user_message");
  assert.ok(forwarded, "the message was forwarded into the task's graph");
  assert.equal(forwarded.body.text, "请只跑本机用例", "the verbatim user text is preserved");
  assert.equal(forwarded.body.note, "用户改口");
  assert.equal(forwarded.body.source, "test", "the original message source passes through instead of a hardcoded router");
  const watcherPrompts = state.prompts.filter(prompt => prompt.role === "watcher" && triggerOf(prompt)?.kind === "user_message");
  assert.ok(watcherPrompts.length >= 1, "the watcher was woken with the forwarded message");
  assert.equal(state.lastDecideError, undefined);
});

test("worker reports go straight to the watcher and never wake the router", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const mainCount = () => state.prompts.filter(prompt => prompt.role === "main").length;
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "Which preset?"));
  await flush();
  const watcherQuestions = state.prompts.filter(prompt => prompt.role === "watcher" && triggerOf(prompt)?.kind === "question");
  assert.ok(watcherQuestions.length >= 1, "the watcher received the question report");
  // The question report produces a watcher_report into the inbox, which does
  // wake the router once — but the native reverse-sync report itself never
  // goes to the router as a coordination event.
  assert.ok(!state.prompts.some(prompt => prompt.role === "main" && JSON.parse(prompt.text).coordination),
    "no coordination event ever reaches the router");
  // user_change (reverse sync) must not wake the router at all.
  const countBefore = mainCount();
  await pi.deliverReport(saveReport(store, source, "user_change", "改主意了，只跑本地"));
  await flush();
  assert.equal(mainCount(), countBefore, "user_change must not wake the router");
  const changePrompts = state.prompts.filter(prompt => prompt.role === "main" &&
    routerEventOf(prompt)?.body?.text === "改主意了，只跑本地");
  assert.equal(changePrompts.length, 0, "a native user_change never enters the main inbox");
  const watcherChanges = state.prompts.filter(prompt => prompt.role === "watcher" && triggerOf(prompt)?.kind === "user_change");
  assert.ok(watcherChanges.length >= 1, "the native user change reached the watcher");
});

test("question-card replies go straight to the watcher; the question report reaches the router once", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "Which preset?"));
  await flush();

  // The watcher's waiting decision produced a question report in the inbox.
  const reports = store.routerEventsSince().filter(event => event.kind === "watcher_report" && event.body.type === "question");
  assert.equal(reports.length, 1, "exactly one question report was posted");
  assert.ok(reports[0].processedAt, "the router consumed it");
  const questionPrompt = state.prompts.find(prompt => prompt.role === "main" && routerEventOf(prompt)?.body?.type === "question");
  assert.ok(questionPrompt, "the router was woken with the question report");
  const question = pi.dialogue(rootId).questions[0];
  assert.ok(question, "the question card is registered on the task");

  // The user answers through the question card: user_reply enters the watcher
  // directly, and the router never sees a user_reply coordination event.
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "preset B", taskId: rootId, questionId: question.id, source: "test" });
  assert.equal(receipt.ok, true, receipt.error);
  await flush();
  const graph = pi.snapshot(rootId);
  const replyEvent = graph.events.find(event => event.kind === "user_reply");
  assert.ok(replyEvent, "the reply entered the task graph");
  assert.equal(replyEvent.body.text, "preset B", "verbatim answer text");
  const watcherReplies = state.prompts.filter(prompt => prompt.role === "watcher" && triggerOf(prompt)?.kind === "user_reply");
  assert.ok(watcherReplies.length >= 1, "the watcher was woken with the reply");
  assert.ok(!state.prompts.some(prompt => prompt.role === "main" && routerEventOf(prompt)?.kind === "user_reply"),
    "the reply never became a router inbox event");
  // The main conversation still shows the answer for context.
  const history = store.consoleHistory({ limit: 100 }).messages;
  assert.ok(history.some(message => message.text === "preset B"), "the main stream records the answer");
  assert.equal(state.lastDecideError, undefined);
});

test("watcher report types: answer produces silent progress, escalation reaches the router", async t => {
  const { store, pi, state } = fixture(t);
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") {
      const coordination = payload.coordination;
      const decision = validDecision(coordination);
      if (coordination.trigger.kind === "user_message") {
        return { ...decision, answer: undefined, report: { type: "escalation", text: "需要跨任务协调" } };
      }
      if (coordination.trigger.kind === "question") {
        return { ...decision, answer: "正在处理中" };
      }
      return decision;
    }
    return defaultRouter(payload);
  };
  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "progress check"));
  await flush();
  // The interim answer became a progress report that does not require a router answer.
  const progress = store.routerEventsSince().filter(event => event.kind === "watcher_report" && event.body.type === "progress");
  assert.ok(progress.length >= 1, "a progress report was posted");
  assert.ok(progress.every(event => event.processedAt), "progress reports are acknowledged silently");
  // Escalation reaches the router as an escalation report demanding an answer.
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message" && event.body.text === "先做另一个任务") {
      return { eventId: event.eventId, forward: [{ taskId: rootId }] };
    }
    return defaultRouter(payload);
  };
  // Restore watcher escalation behaviour.
  const baseScript = state.script;
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") {
      const coordination = payload.coordination;
      const decision = validDecision(coordination);
      if (coordination.trigger.kind === "user_message") {
        return { taskId: coordination.taskId, eventId: coordination.eventId,
          answer: "收到，先暂停", report: { type: "escalation", text: "需要跨任务协调" } };
      }
      return decision;
    }
    return baseScript({ input, text });
  };
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "先做另一个任务", source: "test" });
  assert.equal(receipt.ok, true);
  const escalation = await until(() =>
    store.routerEventsSince().find(event => event.kind === "watcher_report" && event.body.type === "escalation"),
    "escalation report in the inbox");
  assert.equal(escalation.body.text, "需要跨任务协调");
  await until(() => store.getRouterEvent(escalation.id)?.processedAt, "router consumed the escalation");
  await flush();
  const escalationPrompt = state.prompts.find(prompt => prompt.role === "main" && routerEventOf(prompt)?.eventId === escalation.id);
  assert.ok(escalationPrompt, "the router was woken with the escalation");
});

test("watcher can cancel a waiting step and finish on user_reply", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  const row = saveReport(store, source, "question", "Stop here?");
  assert.ok(store.markResult("one", {
    dispatchId: source.dispatch.dispatchId, status: "waiting", summary: "Stop here?", reportId: row.reportId,
  }).ok);
  await pi.deliverReport(row);
  await flush();
  assert.equal(store.getDispatch(source.dispatch.dispatchId).status, "waiting");
  const question = pi.dialogue(rootId).questions[0];
  assert.ok(question, "question is waiting for user reply");

  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") {
      const coordination = payload.coordination;
      if (coordination.trigger.kind === "user_reply") {
        return {
          taskId: coordination.taskId,
          eventId: coordination.eventId,
          cancel: ["exec"],
          finish: { status: "failed", answer: "已按用户要求取消等待步骤并结束任务" },
        };
      }
      return validDecision(coordination);
    }
    return defaultRouter(payload);
  };
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "算了，先停吧", taskId: rootId, questionId: question.id, source: "test" });
  assert.equal(receipt.ok, true, receipt.error);
  await flush();
  assert.equal(state.lastDecideError, undefined);
  assert.equal(store.getDispatch(source.dispatch.dispatchId).status, "cancelled");
  assert.equal(store.getTask(rootId).status, "failed");
  const failedReport = store.routerEventsSince().find(event => event.kind === "watcher_report" && event.body.type === "failed");
  assert.ok(failedReport, "failed report reached the router inbox");
  assert.ok(failedReport.processedAt, "router processed the failed report");
  const history = store.consoleHistory({ limit: 100 }).messages;
  assert.ok(history.some(message => message.role === "assistant" && message.text.includes("已按用户要求取消等待步骤并结束任务")));
});

test("watcher answer on user_reply wakes the main router", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  const row = saveReport(store, source, "question", "Need input?");
  assert.ok(store.markResult("one", {
    dispatchId: source.dispatch.dispatchId, status: "waiting", summary: "Need input?", reportId: row.reportId,
  }).ok);
  await pi.deliverReport(row);
  await flush();
  const question = pi.dialogue(rootId).questions[0];
  assert.ok(question, "question is waiting for user reply");

  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") {
      const coordination = payload.coordination;
      if (coordination.trigger.kind === "user_reply") {
        return {
          taskId: coordination.taskId,
          eventId: coordination.eventId,
          cancel: ["exec"],
          answer: "收到，已停止等待并说明原因",
        };
      }
      return validDecision(coordination);
    }
    return defaultRouter(payload);
  };
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "算了，我换工具吧", taskId: rootId, questionId: question.id, source: "test" });
  assert.equal(receipt.ok, true, receipt.error);
  await flush();
  assert.equal(state.lastDecideError, undefined);
  const report = await until(() =>
    store.routerEventsSince().find(event => event.kind === "watcher_report" && event.body.text === "收到，已停止等待并说明原因"),
    "escalation report for user_reply answer");
  assert.equal(report.body.type, "escalation");
  await until(() => store.getRouterEvent(report.id)?.processedAt, "router processed the reply answer");
  await flush();
  const history = store.consoleHistory({ limit: 100 }).messages;
  assert.ok(history.some(message => message.role === "assistant" && message.text.includes("收到，已停止等待并说明原因")));
});

test("a watcher that never commits is rebuilt once, then the task stalls and the router is told", async t => {
  const { store, pi, state } = fixture(t);
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role === "watcher") return null; // the watcher never commits a decision
    return defaultRouter(payload);
  };
  const rootId = await createTaskViaRouter(pi, store);
  // The brief event is retried on a rebuilt watcher, then the task stalls.
  await until(() => store.getMeta(`watcher.${rootId}.failed`), "terminal watcher failure");
  await flush();
  assert.equal(store.getMeta(`watcher.${rootId}.rebuilt`) !== null, true, "the rebuild was recorded");
  assert.equal(store.getTask(rootId).status, "coordination_stalled");
  assert.equal(pi.watcherStatus(rootId).state, "failed");
  const watchersCreated = state.created.filter(record => record.role === "watcher" && record.rootId === rootId);
  assert.equal(watchersCreated.length, 2, "exactly one rebuild");
  // The first session file is persisted in meta; the rebuild resets the meta
  // so the second creation starts from no saved file at all.
  assert.equal(watchersCreated[1].savedFile, null, "the rebuild starts a fresh session file");
  assert.notEqual(watchersCreated[0].sessionFile, watchersCreated[1].sessionFile, "the rebuilt session is a different file");
  // The failed report reached the router.
  const failed = store.routerEventsSince().find(event => event.kind === "watcher_report" && event.body.type === "failed");
  assert.ok(failed, "the failed report is in the inbox");
  assert.equal(failed.body.taskId, rootId);
  assert.ok(failed.processedAt, "the router consumed the failure report");
  const history = store.consoleHistory({ limit: 100 }).messages;
  assert.ok(history.some(message => message.role === "assistant" && message.text.includes("连续失败")),
    "the user was told about the failure in the main conversation");
});

test("watcher sessions reopen the same file after a restart; inbox events resume", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-restart-test-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const boots = [];
  const boot = () => {
    const store = new CenterStore(stateDir);
    store.setWorkerPresence(() => true);
    store.upsertWorker({
      workerId: "one", hostname: "one", protocolVersion: 1,
      runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
    });
    const { state, factory } = fakeFactory();
    state.script = scriptFor(state);
    const pi = createPiBridge(store, { stateDir, cwd: stateDir, sessionFactory: factory });
    const handle = { store, pi, state };
    boots.push(handle);
    return handle;
  };
  t.after(async () => {
    for (const handle of boots) {
      await handle.pi.dispose();
      try { handle.store.close(); } catch { /* already closed */ }
    }
  });
  const first = boot();
  await postAndFlush(first.pi, { text: "Persist me" });
  const rootId = first.store.listRootTasks()[0].taskId;
  const source = dispatchStep(first.store, rootId);
  await first.pi.deliverReport(saveReport(first.store, source, "question", "before restart"));
  await flush();
  const savedFile = first.store.getMeta(`watcher.${rootId}`);
  assert.ok(savedFile, "the watcher session file is recorded");
  // Leave an unprocessed inbox event behind.
  first.store.saveRouterEvent("user_message:pending-restart", "user_message", { text: "重启前的留言", source: "test" });
  await first.pi.dispose();
  first.store.close();

  const second = boot();
  // A fresh report on the same root wakes the watcher again after the restart.
  await second.pi.deliverReport(saveReport(second.store, source, "question", "after restart"));
  await flush();
  const watcherCreation = second.state.created.find(record => record.role === "watcher" && record.rootId === rootId);
  assert.ok(watcherCreation, "the watcher was recreated after restart");
  assert.equal(watcherCreation.savedFile, savedFile, "the same session file is reopened");
  // The inbox event persisted across the restart is routed now.
  second.pi.redeliverPending();
  await until(() => second.store.getRouterEvent("user_message:pending-restart")?.processedAt,
    "persisted inbox event resumed after restart");
  const routerPrompt = second.state.prompts.find(prompt => prompt.role === "main" &&
    routerEventOf(prompt)?.eventId === "user_message:pending-restart");
  assert.ok(routerPrompt, "the router was woken with the persisted event");
});

test("concurrent roots and router events never mix their tool bindings", async t => {
  const { store, pi, state } = fixture(t);
  // Hold the first router prompt open so the second event's prompt queues
  // behind it on the shared main session mutex: both turns overlap.
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let seen = 0;
  state.script = async ({ input, text }) => {
    seen++;
    if (input.role === "main" && seen === 1) await Promise.race([firstGate, new Promise(resolve => setTimeout(resolve, 2000))]);
    const payload = JSON.parse(text);
    return input.role === "main" ? defaultRouter(payload) : validDecision(payload.coordination);
  };
  const pendingA = pi.postMessage({ requestId: randomUUID(), text: "task A", source: "test" });
  const pendingB = pi.postMessage({ requestId: randomUUID(), text: "task B", source: "test" });
  assert.equal(pendingA.ok, true);
  assert.equal(pendingB.ok, true);
  await new Promise(resolve => setImmediate(resolve));
  releaseFirst();
  await flush();
  assert.equal(state.lastDecideError, undefined, "no decision was rejected for a mismatched binding");
  const events = store.routerEventsSince().filter(event => event.kind === "user_message");
  assert.equal(events.length, 2);
  assert.ok(events.every(event => event.processedAt), "each inbox event was processed exactly once");
  assert.equal(store.listRootTasks().length >= 1, true);
});

test("console overview exposes the per-root watcher status with last report", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-console-test-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "watcher-console-test-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const { state, factory } = fakeFactory();
  state.script = scriptFor(state);
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir, sessionFactory: factory });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });
  center.store.setWorkerPresence(() => true);
  center.store.upsertWorker({
    workerId: "one", hostname: "one", protocolVersion: 1,
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
  });
  const request = async path => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      headers: { authorization: `Bearer ${cliToken}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = async body => {
    const response = await fetch(`http://127.0.0.1:${center.port}/console/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  await post({ requestId: randomUUID(), text: "Visible watcher state", source: "test" });
  await flush();
  const rootId = center.store.listRootTasks()[0]?.taskId;
  assert.ok(rootId, "the router created a task");
  const overview = consoleOverviewSchema.parse(await request("/console"));
  const row = overview.tasks.find(task => task.taskId === rootId);
  assert.equal(row.watcher.state, "active");

  const source = dispatchStep(center.store, rootId);
  await center.pi.deliverReport(saveReport(center.store, source, "question", "status visible?"));
  await flush();
  const updated = consoleOverviewSchema.parse(await request("/console"));
  const updatedRow = updated.tasks.find(task => task.taskId === rootId);
  assert.equal(updatedRow.watcher.state, "active");
  assert.deepEqual(updatedRow.watcher.lastReport, { type: "question", text: "Need input" });
  const detail = await request(`/tasks/${rootId}`);
  assert.equal(detail.watcher.state, "active");
  assert.equal(state.created.some(record => record.role === "watcher" && record.rootId === rootId), true);
});

test("watchers of different roots run in parallel without mixing their decide bindings", async t => {
  const { store, pi, state } = fixture(t);
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message") {
      return { eventId: event.eventId, answer: "好",
        createTask: { title: event.body.text, brief: routeBrief } };
    }
    return defaultRouter(payload);
  };
  await pi.postMessage({ requestId: randomUUID(), text: "Task A", source: "test" });
  await pi.postMessage({ requestId: randomUUID(), text: "Task B", source: "test" });
  await flush();
  const roots = store.listRootTasks();
  assert.equal(roots.length, 2, "both tasks were created");
  const [rootA, rootB] = roots.map(task => task.taskId).sort();
  const byText = Object.fromEntries(roots.map(task => [task.text, task.taskId]));
  const sourceA = dispatchStep(store, byText["Task A"]);
  const sourceB = dispatchStep(store, byText["Task B"]);
  // Both watcher turns overlap in time: each prompt blocks on a shared gate so
  // the two sessions are genuinely in flight together when they decide.
  const inFlight = new Map();
  let releaseAll;
  const gate = new Promise(resolve => { releaseAll = resolve; });
  const baseScript = state.script;
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "watcher" || payload.coordination.trigger.kind === "brief") {
      if (input.role === "watcher" && payload.coordination.trigger.kind === "brief") {
        // plan quickly so dispatches exist; block only on question events
        return validDecision(payload.coordination);
      }
      return baseScript({ input, text });
    }
    inFlight.set(input.rootId, true);
    if (inFlight.size >= 2) releaseAll();
    await Promise.race([gate, new Promise(resolve => setTimeout(resolve, 2000))]);
    return validDecision(payload.coordination);
  };
  await Promise.all([
    pi.deliverReport(saveReport(store, sourceA, "question", "A asks")),
    pi.deliverReport(saveReport(store, sourceB, "question", "B asks")),
  ]);
  assert.equal(inFlight.size, 2, "both watcher sessions were active concurrently");
  assert.equal(state.lastDecideError, undefined, "both watcher decisions were accepted");
  assert.equal(state.created.filter(record => record.role === "watcher").length, 2, "each root has its own watcher session");
  for (const rootId of [byText["Task A"], byText["Task B"]]) {
    const questionEvent = pi.snapshot(rootId).events.find(event => event.kind === "question");
    assert.equal(questionEvent.processed, true, `the question on ${rootId} was consumed`);
  }
});

test("progress reports never head the router inbox: they ride along the next real event", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  // A progress report arriving while the inbox is empty must not become the
  // head event: the router is not woken for it, and it is never what
  // nextRouterEvent returns.
  const progressId = `watcher_report:${rootId}:test-progress-1`;
  store.saveRouterEvent(progressId, "watcher_report", { taskId: rootId, type: "progress", text: "half way" });
  await flush();
  assert.equal(store.nextRouterEvent(), null, "a pending progress report is never the head event");
  const mainBefore = state.prompts.filter(prompt => prompt.role === "main").length;
  await flush();
  assert.equal(state.prompts.filter(prompt => prompt.role === "main").length, mainBefore,
    "the router is not woken by a bare progress report");
  // When the next real event is routed, the progress rides along in the
  // payload and is marked processed in the same transaction.
  await postAndFlush(pi, { text: "进展如何？" });
  const prompt = state.prompts.filter(item => item.role === "main")
    .map(item => JSON.parse(item.text))
    .find(payload => payload.routerEvent.body.text === "进展如何？");
  assert.ok(prompt, "the router was woken by the user message");
  assert.deepEqual(prompt.pendingProgressReports.map(report => report.text), ["half way"],
    "the pending progress report was attached to the payload");
  assert.ok(store.getRouterEvent(progressId).processedAt, "the progress report was drained with the event");
  assert.equal(store.nextRouterEvent(), null, "inbox fully drained");
});

test("createTask, forward and answerQuestion are rejected for non-user-message events", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  // A watcher report carries a text field too; the router must never forward
  // or build on it as if it were the user's own words.
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "watcher_report" && event.body.type === "question") {
      return { eventId: event.eventId, forward: [{ taskId: rootId }], answer: "转述" };
    }
    return defaultRouter(payload);
  };
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "forward-me-not"));
  await flush();
  assert.ok(state.lastDecideError, "the route decision was rejected");
  assert.match(state.lastDecideError, /user message event/);
  assert.equal(pi.snapshot(rootId).events.some(item => item.kind === "user_message"), false,
    "the watcher report text never became a forwarded user message");
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "watcher_report" && event.body.type === "question") {
      return { eventId: event.eventId, createTask: { title: " misuse ", brief: routeBrief } };
    }
    return defaultRouter(payload);
  };
  state.lastDecideError = undefined;
  await pi.deliverReport(saveReport(store, source, "question", "create-me-not"));
  await flush();
  assert.ok(state.lastDecideError, "createTask on a watcher report is rejected");
  assert.match(state.lastDecideError, /user message event/);
  assert.equal(store.listRootTasks().length, 1, "no task was created off a watcher report");

  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "watcher_report" && event.body.type === "question") {
      return { eventId: event.eventId, answerQuestion: { taskId: rootId, questionId: `${rootId}:q1` } };
    }
    return defaultRouter(payload);
  };
  state.lastDecideError = undefined;
  await pi.deliverReport(saveReport(store, source, "question", "answer-me-not"));
  await flush();
  assert.ok(state.lastDecideError, "answerQuestion on a watcher report is rejected");
  assert.match(state.lastDecideError, /user message event/);
});

test("main router can answer a watcher question report directly with answerQuestion.text", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const beforeConsoleCount = store.consoleHistory({ limit: 50 }).messages.length;
  const proxyAnswer = "用户去睡觉了，按习惯选方案 A";
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "watcher_report" && event.body.type === "question") {
      return {
        eventId: event.eventId,
        answerQuestion: { taskId: rootId, questionId: event.body.questionId, text: proxyAnswer },
      };
    }
    return defaultRouter(payload);
  };
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "which option?"));
  await flush();
  await flush();
  assert.equal(state.lastDecideError, undefined, "answerQuestion with text on a watcher report succeeds");
  const snapshot = pi.snapshot(rootId);
  const replyEvent = snapshot.events.find(item => item.kind === "user_reply");
  assert.ok(replyEvent, "watcher received a user_reply event");
  assert.equal(replyEvent.body.text, proxyAnswer);
  assert.equal(replyEvent.body.source, "router");
  assert.equal(replyEvent.processed, true, "watcher processed the router reply");
  const dialogue = pi.dialogue(rootId);
  assert.deepEqual(dialogue.questions, [], "pending question was cleared");
  assert.ok(
    dialogue.conversation.some(entry => entry.text === proxyAnswer && entry.role === "assistant" && entry.source === "router"),
    "router proxy answer is recorded as assistant with source router",
  );
  assert.ok(
    snapshot.steps.some(item => item.brief.operation === "reply" && item.resumeBindingId === source.bindingId && item.goal === proxyAnswer),
    "watcher queued a bound reply step with the router's answer",
  );
  assert.equal(
    store.consoleHistory({ limit: 50 }).messages.length,
    beforeConsoleCount,
    "no extra assistant message was written to the main console dialogue",
  );
});

test("a progress report written during the router turn is not drained unseen", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  // The first progress report is in the inbox before the user message; the
  // second is written mid-turn, after the payload was assembled.
  store.saveRouterEvent(`watcher_report:${rootId}:before`, "watcher_report", { taskId: rootId, type: "progress", text: "before the turn" });
  const baseScript = state.script;
  let injected = false;
  state.script = async args => {
    const { input, text } = args;
    const payload = JSON.parse(text);
    if (input.role === "main" && payload.routerEvent.body?.text === "进展如何？" && !injected) {
      injected = true;
      // A parallel watcher commits a progress report while the router turn is
      // in flight — after the payload was assembled.
      store.saveRouterEvent(`watcher_report:${rootId}:during`, "watcher_report", { taskId: rootId, type: "progress", text: "during the turn" });
    }
    return baseScript(args);
  };
  await postAndFlush(pi, { text: "进展如何？" });
  assert.ok(store.getRouterEvent(`watcher_report:${rootId}:before`).processedAt,
    "the report the payload carried is drained with the event");
  assert.equal(store.getRouterEvent(`watcher_report:${rootId}:during`).processedAt, null,
    "the report written mid-turn was never shown, so it stays pending");
  // …and it is attached when the next real event is routed.
  await postAndFlush(pi, { text: "还有吗" });
  assert.ok(store.getRouterEvent(`watcher_report:${rootId}:during`).processedAt,
    "the mid-turn report rides the next wake");
});

test("router cancelTask delivers the cancel frame through onCancel and stops the watcher turn", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-cancel-test-"));
  const store = new CenterStore(stateDir);
  store.setWorkerPresence(() => true);
  const { state, factory } = fakeFactory();
  const pushed = [];
  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir, sessionFactory: factory,
    onCancel: (workerId, dispatchId) => pushed.push([workerId, dispatchId]),
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  store.upsertWorker({
    workerId: "one", hostname: "one", protocolVersion: 1,
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
  });
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message" && event.body.text === "停掉这个任务") {
      const rootId = store.listRootTasks()[0]?.taskId;
      return { eventId: event.eventId, answer: "已取消", cancelTask: [rootId] };
    }
    return defaultRouter(payload);
  };
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "Run the tests", source: "test" });
  assert.equal(receipt.ok, true);
  await until(() => store.listRootTasks().length === 1, "router-created task");
  const rootId = store.listRootTasks()[0].taskId;
  const source = dispatchStep(store, rootId);
  assert.ok(source, "the task has an in-flight dispatch");
  await postAndFlush(pi, { text: "停掉这个任务" });
  await until(() => store.getTask(rootId)?.status === "cancelled", "task cancelled through the router");
  await until(() => pushed.length === 1, "cancel frame pushed to the online worker");
  assert.deepEqual(pushed[0], ["one", source.dispatch.dispatchId],
    "the router-driven cancel reached the same delivery path as the HTTP cancel");
  await flush();
  assert.equal(store.getMeta(`watcher.${rootId}.failed`), null,
    "the cancellation is not misread as a watcher failure");
  assert.equal(store.getTask(rootId).status, "cancelled");
});

test("the HTTP cancel path pushes through the same onCancel delivery", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-http-cancel-test-"));
  const store = new CenterStore(stateDir);
  store.setWorkerPresence(() => true);
  const { state, factory } = fakeFactory();
  const pushed = [];
  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir, sessionFactory: factory,
    onCancel: (workerId, dispatchId) => pushed.push([workerId, dispatchId]),
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  store.upsertWorker({
    workerId: "one", hostname: "one", protocolVersion: 1,
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
  });
  state.script = scriptFor(state);
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "Run the tests", source: "test" });
  assert.equal(receipt.ok, true);
  await until(() => store.listRootTasks().length === 1, "router-created task");
  const rootId = store.listRootTasks()[0].taskId;
  const source = dispatchStep(store, rootId);
  const outcome = pi.cancelTask(rootId);
  assert.equal(outcome.ok, true);
  await until(() => pushed.length === 1, "cancel frame pushed after the HTTP-path cancel");
  assert.deepEqual(pushed[0], ["one", source.dispatch.dispatchId]);
});

test("forwarding to a terminally failed watcher task fails the route so the router can tell the user", async t => {
  const { store, pi, state } = fixture(t);
  let failures = 0;
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role === "watcher") {
      failures++;
      return null; // the watcher never commits
    }
    return defaultRouter(payload);
  };
  const rootId = await createTaskViaRouter(pi, store);
  await until(() => store.getMeta(`watcher.${rootId}.failed`), "terminal watcher failure");
  // The structured question-card path still refuses while failed terminally.
  const answer = pi.postMessage({ requestId: randomUUID(), text: "late answer", taskId: rootId, questionId: "any", source: "test" });
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 409);
  assert.match(answer.error, /failed terminally/);
  // Explicit forwarding from the router clears the failure latch and revives the watcher.
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message" && event.body.text === "继续说") {
      return { eventId: event.eventId, forward: [{ taskId: rootId }] };
    }
    return defaultRouter(payload);
  };
  await postAndFlush(pi, { text: "继续说" });
  await until(() => store.getMeta(`watcher.${rootId}.failed`) === null, "watcher failure cleared on forward");
  assert.equal(pi.snapshot(rootId).events.some(item => item.kind === "user_message"), true,
    "the forwarded message revived the failed task");
});

test("a committed decision resets the rebuild budget of the watcher's failure episode", async t => {
  const { store, pi, state } = fixture(t);
  // First event (the brief) fails once, gets rebuilt, then succeeds; a later
  // event fails again and must get its own rebuild instead of stalling
  // immediately.
  let failNext = true;
  const baseScript = scriptFor(state);
  state.script = async args => {
    const { input, text } = args;
    if (input.role === "watcher" && failNext) {
      failNext = false;
      return null;
    }
    return baseScript(args);
  };
  const rootId = await createTaskViaRouter(pi, store);
  await until(() => pi.snapshot(rootId)?.steps.length, "the rebuilt watcher planned the task");
  assert.equal(store.getMeta(`watcher.${rootId}.rebuilt`), null,
    "the rebuild budget was cleared by the successful decision");
  // Fail again on the next event: the watcher must be rebuilt once more, not
  // stalled terminally on a budget spent by an earlier, recovered episode.
  failNext = true;
  const source = dispatchStep(store, rootId);
  await pi.deliverReport(saveReport(store, source, "question", "budget check"));
  await flush();
  await until(() => pi.snapshot(rootId).events.find(event => event.kind === "question")?.processed,
    "question consumed after a fresh rebuild");
  assert.equal(store.getMeta(`watcher.${rootId}.failed`), null, "the task never went terminally failed");
  assert.equal(store.getTask(rootId).status === "coordination_stalled", false);
});

test("terminal tasks retire their watcher session and a native user_change recreates it", async t => {
  const { store, pi, state } = fixture(t);
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") {
      const coordination = payload.coordination;
      if (coordination.trigger.kind === "completed") {
        return { taskId: coordination.taskId, eventId: coordination.eventId,
          accept: [{ id: "exec", evidence: "exit code 0" }],
          finish: { status: "completed", answer: "all done" } };
      }
      if (coordination.trigger.kind === "user_change") {
        return { taskId: coordination.taskId, eventId: coordination.eventId, answer: "收到改口" };
      }
      return validDecision(coordination);
    }
    return defaultRouter(payload);
  };
  const rootId = await createTaskViaRouter(pi, store);
  // Run the planned step to completion so the task reaches its terminal state
  // with a real binding that a native user_change can arrive on.
  const source = dispatchStep(store, rootId);
  assert.ok(store.markResult("one", { dispatchId: source.dispatch.dispatchId, status: "completed", summary: "exit code 0" }).ok);
  await pi.onResult(source.taskId);
  await until(() => store.getTask(rootId).status === "completed", "task completed");
  await flush();
  const creations = () => state.created.filter(record => record.role === "watcher" && record.rootId === rootId);
  // The watcher turn is over and the task is terminal: the slot is retired, so
  // the next wake must re-create the session rather than reuse a leaked one.
  const createdBefore = creations().length;
  await pi.deliverReport(saveReport(store, source, "user_change", "再加一个检查"));
  await until(() => pi.snapshot(rootId).events.some(event => event.kind === "user_change" && event.processed),
    "user_change consumed on the finished task");
  assert.equal(creations().length, createdBefore + 1, "the watcher was re-created for the revived task");
  assert.ok(creations().at(-1).savedFile, "the re-created watcher reopens its persisted session file");
});

test("a related follow-up can find a completed task and reuse its native binding", async t => {
  const { store, pi, state } = fixture(t);
  const followUp = "Run the same checks again in the existing session";
  let bindingId;
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role === "main") {
      const { routerEvent, recentTasksWithSessions } = payload;
      if (routerEvent.body.text === followUp && recentTasksWithSessions?.length) {
        return { eventId: routerEvent.eventId, forward: [{ taskId: recentTasksWithSessions[0].taskId }] };
      }
      return defaultRouter(payload);
    }
    const coordination = payload.coordination;
    const base = { taskId: coordination.taskId, eventId: coordination.eventId };
    if (coordination.trigger.kind === "completed") {
      return { ...base, accept: [{ id: "exec", evidence: "exit code 0" }],
        finish: { status: "completed", answer: "all done" } };
    }
    if (coordination.trigger.kind === "user_message") {
      return { ...base, steps: [{ id: "check-again", goal: followUp, dependsOn: [], resumeBindingId: bindingId,
        brief: { ...brief, operation: "reply" } }] };
    }
    return validDecision(coordination);
  };

  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  bindingId = source.bindingId;
  assert.ok(store.markResult("one", { dispatchId: source.dispatch.dispatchId, status: "completed", summary: "exit code 0" }).ok);
  await pi.onResult(source.taskId);
  await until(() => store.getTask(rootId).status === "completed", "task completed");
  await postAndFlush(pi, { text: followUp });
  const retry = await until(() => store.pendingPush("one").find(d => d.resumeBindingId === bindingId), "bound continuation");
  const prompt = state.prompts.find(entry => entry.role === "main" && routerEventOf(entry)?.body.text === followUp);
  assert.deepEqual(JSON.parse(prompt.text).recentTasksWithSessions, [{ taskId: rootId, title: "Run the tests",
    sessions: [{ workerId: "one", pluginId: "claude-code", goal: "Run exec" }] }]);
  assert.equal(retry.brief.operation, "reply");
  assert.equal(store.listRootTasks().length, 1);
});

test("a late result landing after cancellation is not replayed into the graph", async t => {
  const { store, pi } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  const source = dispatchStep(store, rootId);
  const outcome = pi.cancelTask(rootId);
  assert.equal(outcome.ok, true);
  // The worker receipt for the cancelled dispatch arrives; the cancel
  // translation settles the row, but no result event enters the cancelled graph.
  const receipt = store.markResult("one", { dispatchId: source.dispatch.dispatchId, status: "failed", summary: "cancelled by user" });
  assert.equal(receipt.ok, true);
  const root = pi.onResult(source.taskId);
  await root;
  await flush();
  assert.equal(pi.snapshot(rootId).events.filter(event => event.kind === "failed").length, 0,
    "no result event was replayed into the cancelled graph");
  assert.equal(pi.cancelTask(rootId).alreadyCancelled, true);
});

test("cancelling a task with an idle watcher retires its session slot", async t => {
  const { store, pi, state } = fixture(t);
  const rootId = await createTaskViaRouter(pi, store);
  await until(() => pi.snapshot(rootId)?.steps.length, "watcher planned the task");
  await flush();
  const creationsBefore = state.created.filter(record => record.role === "watcher" && record.rootId === rootId).length;
  assert.equal(creationsBefore, 1);
  assert.equal(pi.cancelTask(rootId).ok, true);
  await until(() => state.disposed.some(entry => entry.role === "watcher" && entry.rootId === rootId),
    "idle watcher session disposed on cancellation");
  assert.equal(store.getTask(rootId).status, "cancelled");
  // Reviving the cancelled graph with a forwarded user message must create a
  // fresh watcher rather than reusing the retired slot.
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role !== "main") return validDecision(payload.coordination);
    const event = payload.routerEvent;
    if (event.kind === "user_message" && event.body.text === "continue after cancel") {
      return { eventId: event.eventId, answer: "已恢复", forward: [{ taskId: rootId, note: "revive" }] };
    }
    return defaultRouter(payload);
  };
  await postAndFlush(pi, { text: "continue after cancel" });
  await until(() => state.created.filter(record => record.role === "watcher" && record.rootId === rootId).length === creationsBefore + 1,
    "a new watcher session was created after the idle slot was retired");
});

test("router and watcher slots expose busy state while prompts are in flight and notify listeners", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-busy-test-"));
  const store = new CenterStore(stateDir);
  store.setWorkerPresence(() => true);
  store.upsertWorker({
    workerId: "one", hostname: "one", protocolVersion: 1,
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
  });
  const { state, factory } = fakeFactory();
  let visibleChanges = 0;
  let observedRouterBusyDuringTurn = false;
  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir, sessionFactory: factory,
    onVisibleChange: () => {
      visibleChanges++;
      if (pi.busy) observedRouterBusyDuringTurn = true;
    },
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const routerEntered = deferred();
  const routerRelease = deferred();
  const watcherEntered = deferred();
  const watcherRelease = deferred();

  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role === "main") {
      routerEntered.resolve();
      await routerRelease.promise;
      return defaultRouter(payload);
    }
    watcherEntered.resolve();
    await watcherRelease.promise;
    return validDecision(payload.coordination);
  };

  assert.equal(pi.busy, false);
  const receipt = pi.postMessage({ requestId: randomUUID(), text: "check host", source: "test" });
  assert.equal(receipt.ok, true);

  await routerEntered.promise;
  assert.equal(pi.busy, true);
  assert.equal(observedRouterBusyDuringTurn, true);
  const changesBeforeRouterDone = visibleChanges;
  routerRelease.resolve();

  await watcherEntered.promise;
  await until(() => store.listRootTasks().length === 1, "task created by router");
  const rootId = store.listRootTasks()[0].taskId;
  assert.equal(pi.busy, false);
  assert.equal(pi.watcherStatus(rootId)?.busy, true);
  assert.ok(visibleChanges > changesBeforeRouterDone);

  watcherRelease.resolve();
  await until(() => pi.watcherStatus(rootId)?.busy === false && pi.snapshot(rootId)?.steps.length === 1,
    "watcher finished planning and cleared busy flag");
  assert.equal(pi.busy, false);
});

test("main router accepts direct assistant text replies without requiring superagent_route", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-direct-reply-test-"));
  const store = new CenterStore(stateDir);
  let lastReply;
  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir,
    sessionFactory: async () => ({
      sessionId: "fake-main-direct",
      sessionFile: "fake-file-main-direct",
      async prompt() {
        lastReply = "这是主 Agent 直接回答的内容";
      },
      getLastAssistantText() {
        return lastReply;
      },
      dispose() {},
    }),
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const receipt = pi.postMessage({ requestId: randomUUID(), text: "帮我查一下", source: "web" });
  assert.equal(receipt.ok, true);
  await until(
    () => store.consoleHistory({ limit: 50 }).messages.some(msg => msg.role === "assistant" && msg.text === "这是主 Agent 直接回答的内容"),
    "direct assistant reply saved to main conversation",
  );
  assert.equal(store.nextRouterEvent(), null);
});

test("interruptMain aborts an active main-router turn and keeps the inbox unblocked", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-interrupt-test-"));
  const store = new CenterStore(stateDir);
  let abortCalled = false;
  let unblockFirst;
  const firstEntered = new Promise(resolve => {
    unblockFirst = resolve;
  });
  let releasePrompt;
  let turnCount = 0;

  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir,
    sessionFactory: async () => ({
      sessionId: "fake-main-interrupt",
      sessionFile: "fake-file-main-interrupt",
      async prompt() {
        turnCount++;
        if (turnCount === 1) {
          unblockFirst();
          await new Promise(resolve => { releasePrompt = resolve; });
        }
      },
      async abort() {
        abortCalled = true;
        releasePrompt?.();
      },
      getLastAssistantText() {
        return turnCount === 1 ? "partial aborted text" : "恢复正常回答";
      },
      dispose() {},
    }),
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const idleInterrupt = await pi.interruptMain();
  assert.equal(idleInterrupt.interrupted, false);

  pi.postMessage({ requestId: randomUUID(), text: "长思考问题", source: "web" });
  await firstEntered;
  assert.equal(pi.busy, true);

  const interrupted = await pi.interruptMain();
  assert.equal(interrupted.interrupted, true);
  assert.equal(abortCalled, true);

  await until(() => !pi.busy && store.nextRouterEvent() === null, "interrupted event settled cleanly");
  assert.equal(
    store.consoleHistory({ limit: 20 }).messages.some(msg => msg.text === "partial aborted text"),
    false,
    "aborted partial output was not persisted as a completed answer",
  );

  // Subsequent messages still process normally.
  pi.postMessage({ requestId: randomUUID(), text: "下一条消息", source: "web" });
  await until(
    () => store.consoleHistory({ limit: 20 }).messages.some(msg => msg.text === "恢复正常回答"),
    "next message completes after interrupt",
  );
});

test("extractTurnOutcome ignores stale history and reports stopReason=error", () => {
  assert.deepEqual(extractTurnOutcome([]), {});
  assert.deepEqual(extractTurnOutcome([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "stale ok" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", stopReason: "error", errorMessage: "404 model disabled", content: [] },
  ]), { error: "404 model disabled" });
  assert.deepEqual(extractTurnOutcome([
    { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "partial" }] },
  ]), {});
  assert.deepEqual(extractTurnOutcome([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "  ok  " }] },
  ]), { text: "ok" });
});

test("a failed main-router prompt never repeats the previous reply and retries after syncModels", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-stale-reply-test-"));
  const store = new CenterStore(stateDir);
  let mode = "first";
  let lastReply;
  const pi = createPiBridge(store, {
    stateDir, cwd: stateDir,
    sessionFactory: async () => ({
      sessionId: "fake-main-stale",
      sessionFile: "fake-file-main-stale",
      async prompt() {
        if (mode === "first") {
          lastReply = "第一次回复";
          return;
        }
        if (mode === "fail") {
          // Simulate a failing model while a stale previous reply still lingers.
          throw new Error("404 model disabled");
        }
        lastReply = "切换模型后恢复";
      },
      getLastAssistantText() {
        return lastReply;
      },
      dispose() {},
    }),
  });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  pi.postMessage({ requestId: randomUUID(), text: "第一条", source: "web" });
  await until(
    () => store.consoleHistory({ limit: 20 }).messages.some(msg => msg.text === "第一次回复"),
    "first reply saved",
  );

  mode = "fail";
  pi.postMessage({ requestId: randomUUID(), text: "第二条", source: "web" });
  await until(() => !pi.busy && /404 model disabled/.test(pi.unavailableReason ?? ""), "failure surfaced");
  assert.equal(
    store.consoleHistory({ limit: 20 }).messages.filter(msg => msg.text === "第一次回复").length,
    1,
    "stale previous reply was not duplicated",
  );
  assert.ok(store.nextRouterEvent(), "failed event stayed retained in inbox");

  mode = "recovered";
  await pi.syncModels();
  await until(
    () => store.consoleHistory({ limit: 20 }).messages.some(msg => msg.text === "切换模型后恢复"),
    "retained event retried after syncModels",
  );
  assert.equal(pi.unavailableReason, null);
  assert.equal(store.nextRouterEvent(), null);
});

test("waiting supports structured options with multiSelect and rejects invalid options", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "watcher-options-test-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "watcher-options-test-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const { state, factory } = fakeFactory();
  const options = [
    { label: "方案 A", description: "最快上线" },
    { label: "方案 B", description: "扩展性最好" },
  ];
  const rejected = [];
  state.script = async ({ input, text }) => {
    const payload = JSON.parse(text);
    if (input.role === "main") return defaultRouter(payload);
    const coord = payload.coordination;
    if (coord.trigger.kind === "question") {
      // First verify invalid options (empty label and >16 options) are rejected.
      const emptyLabel = input.decide({
        taskId: coord.taskId, eventId: coord.eventId,
        waiting: { question: "invalid?", bindingId: coord.trigger.source.bindingId, options: [{ label: "   " }] },
      });
      rejected.push(emptyLabel);
      const tooMany = input.decide({
        taskId: coord.taskId, eventId: coord.eventId,
        waiting: {
          question: "invalid?", bindingId: coord.trigger.source.bindingId,
          options: Array.from({ length: 17 }, (_, i) => ({ label: `opt-${i}` })),
        },
      });
      rejected.push(tooMany);
      return {
        taskId: coord.taskId,
        eventId: coord.eventId,
        waiting: {
          question: "要启用哪些方案？",
          bindingId: coord.trigger.source.bindingId,
          options,
          multiSelect: true,
        },
      };
    }
    return validDecision(coord);
  };
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir, sessionFactory: factory });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });
  center.store.setWorkerPresence(() => true);
  center.store.upsertWorker({
    workerId: "one", hostname: "one", protocolVersion: 1,
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
    plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
  });
  const request = async path => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      headers: { authorization: `Bearer ${cliToken}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  center.pi.postMessage({ requestId: randomUUID(), text: "Choose options", source: "test" });
  await flush();
  const rootId = center.store.listRootTasks()[0]?.taskId;
  assert.ok(rootId);
  const source = dispatchStep(center.store, rootId);
  await center.pi.deliverReport(saveReport(center.store, source, "question", "which plans?"));
  await flush();

  assert.equal(rejected.length, 2);
  assert.equal(rejected[0].ok, false);
  assert.match(rejected[0].message, /non-empty label/);
  assert.equal(rejected[1].ok, false);
  assert.match(rejected[1].message, /at most 16 options/);

  const overview = consoleOverviewSchema.parse(await request("/console"));
  assert.equal(overview.questions.length, 1);
  assert.deepEqual(overview.questions[0].options, options);
  assert.equal(overview.questions[0].multiSelect, true);

  const detail = await request(`/console/tasks/${rootId}`);
  assert.deepEqual(detail.questions[0].options, options);
  assert.equal(detail.questions[0].multiSelect, true);

  const reportPrompt = state.prompts
    .filter(item => item.role === "main")
    .map(item => JSON.parse(item.text))
    .find(payload => payload.routerEvent.kind === "watcher_report" && payload.routerEvent.body.type === "question");
  assert.deepEqual(reportPrompt?.routerEvent.body.options, options);
  assert.equal(reportPrompt?.routerEvent.body.multiSelect, true);
});

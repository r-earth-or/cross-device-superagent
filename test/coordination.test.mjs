import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { CenterStore } from "../dist/center/store.js";
import { Coordination } from "../dist/center/coordination.js";
import { ReportRejected, beginGraph, replyToTask } from "../dist/center/coordination/intake.js";
import { startCenter } from "../dist/center/index.js";

const brief = { operation: "test", scope: "checkout A", completion: "tests exit successfully", evidence: "test exit code and summary" };
const step = (id, workerId = "one", overrides = {}) => ({
  id, workerId, pluginId: "claude-code", goal: `Run tests for ${id}`, brief, dependsOn: [], ...overrides,
});

function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), "coordination-test-"));
  let store = new CenterStore(state);
  store.setWorkerPresence(() => true);
  t.after(() => {
    store.close();
    rmSync(state, { recursive: true, force: true });
  });
  const dispatched = [];
  for (const workerId of ["one", "two"]) {
    store.upsertWorker({
      workerId, hostname: workerId, protocolVersion: 1,
      runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review", "test", "reply", "resume"], source: { kind: "local" } }],
    });
  }
  const coordination = new Coordination(store, workerId => dispatched.push(workerId));
  const rootId = store.createTask("Work on A").taskId;
  beginGraph(store, rootId, {});
  return {
    get store() { return store; }, dispatched, coordination, rootId,
    reopen() {
      store.close();
      store = new CenterStore(state);
      store.setWorkerPresence(() => true);
      return new Coordination(store, workerId => dispatched.push(workerId));
    },
  };
}

function dispatchFor(coordination, rootId, id) {
  return coordination.snapshot(rootId).steps.find(step => step.id === id);
}

function reserve(store, workerId) {
  const [dispatch] = store.pendingPush(workerId);
  assert.ok(dispatch);
  assert.ok(store.reservePush(workerId, dispatch.dispatchId));
  return dispatch;
}

function start(store, workerId) {
  const { dispatchId, taskId } = reserve(store, workerId);
  const bindingId = randomUUID();
  const harnessSessionRef = randomUUID();
  assert.ok(store.markStarted(workerId, { dispatchId, bindingId, harnessSessionRef }).ok);
  return { dispatchId, bindingId, harnessSessionRef, taskId };
}

function report(store, source, kind, text) {
  const { bindingId, harnessSessionRef } = source;
  const workerId = store.getDispatch(source.dispatchId).claimedBy;
  const result = store.saveReport({ bindingId, harnessSessionRef, reportId: randomUUID(), kind, body: { text } }, workerId);
  assert.ok(result.ok, result.error);
  return result.row;
}

test("independent tests release together and only verified prerequisites unlock dependents", t => {
  const { store, coordination, rootId, dispatched } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a"), step("b", "two"), step("after", "one", { dependsOn: ["a", "b"] })] });
  coordination.release(rootId);
  assert.deepEqual(dispatched, ["one", "two"]);
  assert.equal(dispatchFor(coordination, rootId, "after").dispatchId, undefined);
  const a = start(store, "one");
  const b = start(store, "two");
  assert.ok(store.markResult("one", { dispatchId: a.dispatchId, status: "completed", summary: "exit code 0" }).ok);
  coordination.recordResult(a.taskId);
  assert.throws(() => coordination.apply(rootId, coordination.next(rootId).id, {
    finish: { status: "completed", answer: "done" },
  }), /no accepted evidence/);
  assert.throws(() => coordination.apply(rootId, coordination.next(rootId).id, {
    accept: [{ id: "b", evidence: "guessed" }],
  }), /completed dispatch/);
  coordination.apply(rootId, coordination.next(rootId).id, { accept: [{ id: "a", evidence: "exit code 0" }] });
  coordination.release(rootId);
  assert.equal(dispatchFor(coordination, rootId, "after").dispatchId, undefined);
  assert.ok(store.markResult("two", { dispatchId: b.dispatchId, status: "failed", summary: "exit code 1" }).ok);
  coordination.recordResult(b.taskId);
  coordination.recordResult(b.taskId);
  coordination.release(rootId);
  assert.equal(dispatchFor(coordination, rootId, "after").dispatchId, undefined);
  assert.equal(coordination.snapshot(rootId).events.filter(event => event.kind === "failed").length, 1);
  coordination.apply(rootId, coordination.next(rootId).id, {
    cancel: ["after"], finish: { status: "failed", answer: "B failed" },
  });
  assert.equal(store.getTask(rootId).status, "failed");
});

test("native user change fences pending and dependent work, persists original report, and revises the same task after restart", t => {
  const f = fixture(t);
  const { coordination, rootId } = f;
  coordination.apply(rootId, "submit", { steps: [step("active"), step("publish-check"), step("later", "two", { dependsOn: ["active"] })] });
  coordination.release(rootId);
  const active = start(f.store, "one");
  const pendingId = dispatchFor(coordination, rootId, "publish-check").dispatchId;
  const change = report(f.store, active, "user_change", "只跑测试，不发布\n保留原样 ");
  assert.equal(coordination.recordReport(change), rootId);
  coordination.recordReport(change);
  assert.equal(f.store.reportsForTask(active.taskId)[0].deliveryState, "delivered");
  assert.equal(f.store.getDispatch(pendingId).status, "held");
  assert.equal(f.store.getDispatch(pendingId).resultSummary, null);
  assert.deepEqual(f.store.pendingPush("two"), []);
  assert.equal(dispatchFor(coordination, rootId, "later").state, "held");

  const restored = f.reopen();
  const event = restored.next(rootId);
  assert.deepEqual(event.body, { text: "只跑测试，不发布\n保留原样 " });
  assert.equal(event.source.bindingId, active.bindingId);
  assert.equal(restored.snapshot(rootId).events.filter(event => event.kind === "user_change").length, 1);
  assert.throws(() => restored.apply(rootId, event.id, {
    cancel: ["publish-check", "later"], steps: [step("invalid", "unregistered-worker")],
  }), /registered worker/);
  assert.equal(f.store.getDispatch(pendingId).status, "held");
  assert.equal(f.store.getTask(dispatchFor(restored, rootId, "later").childId).status, "held");
  restored.apply(rootId, event.id, {
    cancel: ["publish-check", "later"], steps: [step("tests-only", "one", { resumeBindingId: active.bindingId })],
  });
  assert.equal(f.store.getDispatch(pendingId).status, "cancelled");
  assert.equal(f.store.getTask(dispatchFor(restored, rootId, "publish-check").childId).status, "cancelled");
  assert.equal(f.store.getTask(dispatchFor(restored, rootId, "later").childId).status, "cancelled");
  assert.equal(f.store.reportsForTask(active.taskId)[0].deliveryState, "processed");
  restored.release(rootId);
  assert.equal(dispatchFor(restored, rootId, "tests-only").dispatchId, undefined);
  assert.ok(f.store.markResult("one", { dispatchId: active.dispatchId, status: "completed", summary: "old tests passed" }).ok);
  restored.recordResult(active.taskId);
  restored.apply(rootId, restored.next(rootId).id, { accept: [{ id: "active", evidence: "old tests passed" }] });
  restored.release(rootId);
  const updated = dispatchFor(restored, rootId, "tests-only");
  assert.equal(f.store.getDispatch(updated.dispatchId).resumeBindingId, active.bindingId);
  assert.equal(restored.snapshot(updated.childId).rootId, rootId);
});

test("a pending user change invalidates an older planning decision", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(store, "one");
  coordination.recordReport(report(store, active, "question", "What now?"));
  const earlier = coordination.next(rootId);
  coordination.recordReport(report(store, active, "user_change", "Only run tests."));
  assert.throws(() => coordination.apply(rootId, earlier.id, { steps: [step("outdated")] }), /new user instructions/);
  assert.equal(coordination.next(rootId).kind, "user_change");
  coordination.apply(rootId, coordination.next(rootId).id, {});
  assert.equal(coordination.next(rootId).id, earlier.id);
  assert.equal(dispatchFor(coordination, rootId, "outdated"), undefined);
});

test("progress stays silent and a user answer returns through the exact binding", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(store, "one");
  coordination.recordReport(report(store, active, "progress", "Running"));
  assert.equal(coordination.next(rootId), undefined);
  coordination.recordReport(report(store, active, "blocked", "Which test preset?"));
  const event = coordination.next(rootId);
  assert.throws(() => coordination.apply(rootId, event.id, { waiting: { question: "Which preset?" } }), /preserve the binding/);
  coordination.apply(rootId, event.id, { waiting: { question: "Which preset?", bindingId: active.bindingId } });
  replyToTask(store, rootId, "Use the local preset", "unique-request");
  replyToTask(store, rootId, "Use the local preset", "unique-request");
  assert.throws(() => replyToTask(store, rootId, "Changed payload", "unique-request"), /different text/);
  const replyEntry = coordination.dialogue(rootId).conversation.find(entry => entry.text === "Use the local preset");
  assert.equal(replyEntry.requestId, "unique-request", "the task flow carries the user's own request id");
  const reply = coordination.next(rootId);
  assert.throws(() => coordination.apply(rootId, reply.id, {}), /queue a reply/);
  const answer = step("answer", "two", {
    goal: "Use the local preset", resumeBindingId: active.bindingId, brief: { ...brief, operation: "reply" },
  });
  assert.throws(() => coordination.apply(rootId, reply.id, { steps: [answer] }), /target does not match/);
  coordination.apply(rootId, reply.id, { steps: [{ ...answer, workerId: "one" }] });
  assert.equal(coordination.snapshot(rootId).waiting, undefined);
});

test("direct answers complete a root without dispatches", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { finish: { status: "completed", answer: "An answer" } });
  assert.deepEqual(coordination.snapshot(rootId).childIds, []);
  assert.equal(store.getTask(rootId).summary, "An answer");
});

test("a twice-failing watcher stalls the task terminally and reports the failure to the main inbox", async t => {
  const state = mkdtempSync(join(tmpdir(), "coordination-pi-test-"));
  const agentDir = join(state, "pi-agent");
  mkdirSync(agentDir);
  const requests = [];
  let allowDecision = false;
  const endpoint = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(request);
    const userIndex = request.messages.findLastIndex(message => message.role === "user");
    const userMessage = request.messages[userIndex];
    const content = typeof userMessage.content === "string" ? userMessage.content : userMessage.content[0].text;
    const payload = JSON.parse(content);
    // Router turns carry routerEvent; watcher turns carry coordination. The
    // router always routes; the watcher is the one that stalls.
    const routerTurn = !payload.coordination;
    const hasToolAnswer = request.messages.slice(userIndex + 1).some(message => message.role === "tool");
    const silent = !routerTurn && !allowDecision && !hasToolAnswer;
    const done = hasToolAnswer || silent;
    let toolCall;
    if (routerTurn) {
      const isReport = payload.routerEvent.kind === "watcher_report";
      toolCall = {
        name: "superagent_route",
        arguments: JSON.stringify(isReport
          ? { eventId: payload.routerEvent.eventId, answer: "任务失败，已停滞" }
          : {
            eventId: payload.routerEvent.eventId,
            createTask: { title: "A direct answer", brief: { goal: "answer directly", scope: "conversation", completion: "answered", evidence: "the answer text" } },
          }),
      };
    } else {
      const trigger = payload.coordination;
      toolCall = {
        name: "superagent_decide",
        arguments: JSON.stringify({
          taskId: trigger.taskId, eventId: trigger.eventId,
          finish: { status: "completed", answer: "Answered through the Pi tool." },
        }),
      };
    }
    const delta = done ? { content: "Done" } : {
      tool_calls: [{
        index: 0, id: "call_test", type: "function", function: toolCall,
      }],
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      id: "completion-test", object: "chat.completion.chunk", created: 1, model: "test-model",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: done ? "stop" : "tool_calls" }],
    })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      coordinationtest: {
        baseUrl: `http://127.0.0.1:${endpoint.address().port}/v1`,
        api: "openai-completions", apiKey: "local-test", models: [{ id: "test-model" }],
      },
    },
  }));
  const environment = {
    PI_CODING_AGENT_DIR: agentDir,
    SUPERAGENT_PI_PROVIDER: "coordinationtest",
    SUPERAGENT_PI_MODEL: "test-model",
    SUPERAGENT_CLI_TOKEN: randomUUID(),
  };
  const original = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  let center;
  t.after(async () => {
    await center?.close();
    endpoint.close();
    rmSync(state, { recursive: true, force: true });
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const boot = () => startCenter({ stateDir: state, host: "127.0.0.1", port: 0 });
  center = await boot();
  const post = body => fetch(`http://127.0.0.1:${center.port}/console/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${environment.SUPERAGENT_CLI_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await post({ requestId: randomUUID(), text: "A direct answer", source: "test" })).status, 202);
  // Wait for the router to create the task and the watcher to fail twice.
  let rootId;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    rootId = center.store.listRootTasks()[0]?.taskId;
    if (rootId && center.store.getTask(rootId)?.status === "coordination_stalled") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(rootId, "the router created the task");
  const status = async () => (await fetch(`http://127.0.0.1:${center.port}/tasks/${rootId}`, {
    headers: { Authorization: `Bearer ${environment.SUPERAGENT_CLI_TOKEN}` },
  })).json();
  assert.equal(center.pi.ready, true, center.pi.unavailableReason ?? undefined);
  const stalled = await status();
  assert.equal(stalled.status, "coordination_stalled");
  assert.equal(stalled.coordination.events[0].kind, "brief");
  assert.equal(stalled.coordination.events[0].processed, false);
  assert.ok(stalled.watcher && stalled.watcher.state === "failed", "the task is marked with a failed watcher");
  const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "result", rootId], {
    env: { ...process.env, SUPERAGENT_URL: `http://127.0.0.1:${center.port}` },
  });
  assert.equal(JSON.parse(stdout).status, "coordination_stalled");

  // The failure is reported into the main inbox and the router relays it to
  // the user in the main conversation.
  const reportDeadline = Date.now() + 8000;
  let historyPage;
  while (Date.now() < reportDeadline) {
    historyPage = await (await fetch(`http://127.0.0.1:${center.port}/console/history?limit=100`, {
      headers: { Authorization: `Bearer ${environment.SUPERAGENT_CLI_TOKEN}` },
    })).json();
    if (historyPage.messages.some(message => message.role === "assistant" && message.text === "任务失败，已停滞")) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(historyPage.messages.some(message => message.role === "assistant" && message.text === "任务失败，已停滞"),
    "the router relayed the watcher failure to the user");
  const reportEvent = center.store.routerEventsSince().find(event => event.kind === "watcher_report");
  assert.ok(reportEvent, "the failed report is persisted in the inbox");
  assert.equal(reportEvent.body.type, "failed");
  assert.ok(reportEvent.processedAt, "the router consumed the report exactly once");

  await center.close();
  allowDecision = true;
  center = await boot();
  // A terminally failed watcher never comes back: the task stays stalled even
  // though the model would now answer.
  await new Promise(resolve => setTimeout(resolve, 300));
  const afterReboot = await status();
  assert.equal(afterReboot.status, "coordination_stalled");
  assert.equal(afterReboot.watcher.state, "failed");
});

test("a native question only releases dependents after evidence returns on its bound session", t => {
  const f = fixture(t);
  let { coordination, store } = f;
  const { rootId } = f;
  coordination.apply(rootId, "submit", { steps: [
    step("ask"), step("independent", "two"), step("later", "two", { dependsOn: ["ask"] }),
  ] });
  coordination.release(rootId);
  const source = start(store, "one");
  const independent = start(store, "two");
  const question = report(store, source, "question", "Which label?");
  coordination.recordReport(question);
  assert.ok(store.markResult("one", {
    dispatchId: source.dispatchId, status: "waiting", reportId: question.reportId, summary: question.body.text,
  }).ok);
  coordination.recordResult(source.taskId);
  const event = coordination.next(rootId);
  assert.throws(() => coordination.apply(rootId, event.id, { accept: [{ id: "ask", evidence: "Which label?" }] }), /completed dispatch/);
  coordination.apply(rootId, event.id, { waiting: { bindingId: source.bindingId, question: "Which label?" } });
  assert.equal(store.getTask(rootId).status, "waiting");
  const questionId = coordination.snapshot(rootId).waiting.questionId;
  assert.throws(() => replyToTask(store, rootId, "violet", "q1", "stale-id"), /choose one/);
  replyToTask(store, rootId, "violet", "q1", questionId);
  const reply = coordination.next(rootId);
  const answerStep = (dependsOn) => step("answer", "one", {
    goal: "violet", resumeBindingId: source.bindingId, brief: { ...brief, operation: "reply" }, dependsOn,
  });
  assert.throws(() => coordination.apply(rootId, reply.id, { steps: [answerStep(["ask", "later"])] }),
    /requires this waiting invocation's completion evidence/);
  assert.equal(coordination.snapshot(rootId).waiting.questionId, questionId);
  assert.equal(coordination.next(rootId).id, reply.id);
  assert.equal(dispatchFor(coordination, rootId, "answer"), undefined);
  coordination.apply(rootId, reply.id, { steps: [answerStep(["ask", "independent"])] });

  coordination = f.reopen();
  store = f.store;
  coordination.release(rootId);
  assert.equal(dispatchFor(coordination, rootId, "answer").dispatchId, undefined);
  assert.ok(store.markResult("two", { dispatchId: independent.dispatchId, status: "completed", summary: "Independent evidence" }).ok);
  coordination.recordResult(independent.taskId);
  coordination.apply(rootId, coordination.next(rootId).id, { accept: [{ id: "independent", evidence: "Independent evidence" }] });
  coordination.release(rootId);
  assert.equal(dispatchFor(coordination, rootId, "later").dispatchId, undefined);
  const answer = reserve(store, "one");
  const started = { dispatchId: answer.dispatchId, bindingId: randomUUID(), harnessSessionRef: source.harnessSessionRef };
  assert.ok(store.markStarted("one", started).ok);
  assert.ok(store.markResult("one", { dispatchId: answer.dispatchId, status: "completed", summary: "Confirmed violet" }).ok);
  coordination.recordResult(answer.taskId);
  const answerEvent = coordination.next(rootId);
  assert.throws(() => coordination.apply(rootId, answerEvent.id, { accept: [{ id: "ask", evidence: "Which label?" }] }), /quote evidence/);
  coordination.apply(rootId, answerEvent.id, { accept: ["ask", "answer"].map(id => ({ id, evidence: "Confirmed violet" })) });
  coordination.release(rootId);
  assert.ok(dispatchFor(coordination, rootId, "later").dispatchId);
});

test("concurrent native questions can be answered by ID without exchanging recipients", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a"), step("b", "two")] });
  coordination.release(rootId);
  const a = start(store, "one");
  const b = start(store, "two");
  for (const source of [a, b]) {
    coordination.recordReport(report(store, source, "question", "Which preset?"));
    coordination.apply(rootId, coordination.next(rootId).id, { waiting: { question: "Which preset?", bindingId: source.bindingId } });
  }
  const { waiting, queuedQuestions } = coordination.snapshot(rootId);
  assert.throws(() => replyToTask(store, rootId, "quick", "request"), /choose one/);
  const secondId = queuedQuestions[0].questionId;
  assert.throws(() => replyToTask(store, a.taskId, "quick", "request", secondId), /choose one/);
  replyToTask(store, rootId, "quick", "request", secondId);
  coordination.apply(rootId, coordination.next(rootId).id, { steps: [step("reply-b", "two", {
    goal: "quick", resumeBindingId: b.bindingId, brief: { ...brief, operation: "reply" },
  })] });
  assert.deepEqual(coordination.snapshot(rootId).waiting, waiting);
});

test("waiting on one host does not block a different host with the same native UUID", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a"), step("b", "two")] });
  coordination.release(rootId);
  const a = start(store, "one");
  const second = reserve(store, "two");
  const b = { dispatchId: second.dispatchId, bindingId: randomUUID(), harnessSessionRef: a.harnessSessionRef };
  assert.ok(store.markStarted("two", b).ok);
  coordination.recordReport(report(store, a, "question", "Choose the preset for device one"));
  coordination.apply(rootId, coordination.next(rootId).id, { waiting: { question: "Which preset?", bindingId: a.bindingId } });
  assert.ok(store.markResult("two", { dispatchId: b.dispatchId, status: "completed", summary: "Device two is ready" }).ok);
  coordination.recordResult(second.taskId);
  coordination.apply(rootId, coordination.next(rootId).id, {
    accept: [{ id: "b", evidence: "Device two is ready" }],
    steps: [step("more-on-two", "two", { resumeBindingId: b.bindingId, dependsOn: ["b"] })],
  });
  coordination.release(rootId);
  assert.equal(coordination.snapshot(rootId).waiting.bindingId, a.bindingId);
  assert.ok(dispatchFor(coordination, rootId, "more-on-two").dispatchId);
});

test("an unknown result cannot trigger replacement work and a late receipt clears its pending question", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("original")] });
  coordination.release(rootId);
  const original = start(store, "one");
  assert.ok(store.markPushUncertain("one", original.dispatchId).ok);
  coordination.recordResult(original.taskId);
  const unknown = coordination.next(rootId);
  assert.equal(unknown.kind, "execution_unknown");
  assert.throws(() => coordination.apply(rootId, unknown.id, { steps: [step("duplicate")] }), /wait for reconciliation/);
  coordination.apply(rootId, unknown.id, { waiting: { question: "Did this work finish?" } });
  assert.equal(store.getTask(rootId).status, "waiting");

  assert.ok(store.markResult("one", { dispatchId: original.dispatchId, status: "completed", summary: "Verified result" }).ok);
  coordination.recordResult(original.taskId);
  assert.equal(coordination.snapshot(rootId).waiting, undefined);
  const confirmed = coordination.next(rootId);
  assert.equal(confirmed.kind, "completed");
  coordination.apply(rootId, confirmed.id, {
    accept: [{ id: "original", evidence: "Verified result" }],
    finish: { status: "completed", answer: "Original work complete" },
  });
  assert.equal(store.getTask(rootId).status, "completed");
  assert.equal(coordination.snapshot(rootId).steps.length, 1);
});

test("a report contradicting its binding is parked as rejected instead of retried forever", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(store, "one");
  const row = report(store, active, "question", "What now?");
  const forged = { ...row, harnessSessionRef: randomUUID() };
  assert.throws(() => coordination.recordReport(forged), ReportRejected);
  store.markReportRejected(row.bindingId, row.reportId, "report binding mismatch");
  const saved = store.reportsForTask(row.taskId).find(entry => entry.reportId === row.reportId);
  assert.equal(saved.deliveryState, "rejected");
  assert.equal(saved.deliveryError, "report binding mismatch");
});

test("accepting the final step without finish, waiting, or next steps is rejected so tasks cannot strand", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("only")] });
  coordination.release(rootId);
  const only = start(store, "one");
  assert.ok(store.markResult("one", { dispatchId: only.dispatchId, status: "completed", summary: "exit code 0" }).ok);
  coordination.recordResult(only.taskId);
  const completed = coordination.next(rootId);
  assert.equal(completed.kind, "completed");

  assert.throws(
    () => coordination.apply(rootId, completed.id, { accept: [{ id: "only", evidence: "exit code 0" }] }),
    /no steps remain in progress/,
  );
  // Failed apply rolled back cleanly: event stays pending and step remains unaccepted.
  assert.equal(coordination.next(rootId)?.id, completed.id);
  assert.equal(coordination.snapshot(rootId).steps[0].evidence, undefined);

  coordination.apply(rootId, completed.id, {
    accept: [{ id: "only", evidence: "exit code 0" }],
    finish: { status: "completed", answer: "done" },
  });
  assert.equal(store.getTask(rootId).status, "completed");
});

test("evidence matching normalizes whitespace and Markdown emphasis while rejecting fabricated quotes", t => {
  const { coordination, rootId, store } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("only")] });
  coordination.release(rootId);
  const only = start(store, "one");
  assert.ok(store.markResult("one", {
    dispatchId: only.dispatchId,
    status: "completed",
    summary: "Ran checks: **exit code**   `0`\nall green",
  }).ok);
  coordination.recordResult(only.taskId);
  const completed = coordination.next(rootId);

  assert.throws(
    () => coordination.apply(rootId, completed.id, {
      accept: [{ id: "only", evidence: "guessed output" }],
      finish: { status: "completed", answer: "done" },
    }),
    /quote evidence/,
  );

  coordination.apply(rootId, completed.id, {
    accept: [{ id: "only", evidence: "exit code 0 all green" }],
    finish: { status: "completed", answer: "done" },
  });
  assert.equal(store.getTask(rootId).status, "completed");
});

test("a session brief updates the task's context without waking its watcher", t => {
  const f = fixture(t);
  const { coordination, rootId } = f;
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(f.store, "one");
  assert.equal(coordination.next(rootId), undefined);
  const brief = report(f.store, active, "session_brief", "用户让我把登录页按钮改成蓝色，已改完并通过单测。");
  assert.equal(coordination.recordReport(brief), rootId);
  const events = coordination.snapshot(rootId).events.filter(event => event.kind === "session_brief");
  assert.equal(events.length, 1);
  assert.equal(events[0].processed, true, "recorded as context for the next watcher turn");
  assert.equal(events[0].source.bindingId, active.bindingId);
  assert.equal(coordination.next(rootId), undefined, "no watcher wake");
  assert.notEqual(f.store.reportsForTask(active.taskId)[0].deliveryState, "delivered", "acknowledged at once");
  const flow = coordination.dialogue(rootId).conversation;
  assert.ok(flow.some(entry => entry.source === "session_brief" && /蓝色/.test(entry.text)), "shown in the task flow");
});

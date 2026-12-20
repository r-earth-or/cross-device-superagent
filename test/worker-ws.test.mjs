import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { CenterStore } from "../dist/center/store.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";
import { sendReportToSocket } from "../dist/worker/report-socket.js";
import { loadBinding, openState } from "../dist/worker/state.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const workerId = "loopback-worker";
const token = "loopback-token";
const brief = { operation: "review", scope: "Read the fixture README", completion: "Return a final reply", evidence: "Quote the goal" };
const nativeQuestion = "  需要确认测试范围。\n请提供环境。  ";

async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function fixture(t) {
  const directory = mkdtempSync("/tmp/sa-ws-");
  const stateDir = path.join(directory, "worker");
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace);
  writeFileSync(path.join(workspace, "README.md"), "Workspace fixture evidence.");
  const native = path.join(directory, "claude.cjs");
  const nativeLog = path.join(workspace, "native.ndjson");
  writeFileSync(native, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const mode = args.includes("--resume") ? "--resume" : "--session-id";
const session = args[args.indexOf(mode) + 1];
process.stdout.on("error", () => process.exit(0));
let input = "";
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const { goal } = JSON.parse(input);
  appendFileSync("native.ndjson", JSON.stringify({ session, goal, mode }) + "\\n");
  if (goal === "fail pre-init") return;
  const begin = () => {
    console.log(JSON.stringify({
      type: "system", subtype: "init", session_id: session, permissionMode: "auto", tools: args[args.indexOf("--tools") + 1].split(","), mcp_servers: [],
    }));
    console.log(JSON.stringify({type:"user",session_id:session,message:{
      content:[{type:"tool_result",tool_use_id:"fixture-read",content:require("node:fs").readFileSync("README.md","utf8")}]
    }}));
    setTimeout(() => console.log(JSON.stringify({
      type: "result", subtype: "success", session_id: session,
      result: goal === "ask a question"
        ? JSON.stringify({ kind: "question", text: ${JSON.stringify(nativeQuestion)} })
        : "evidence: " + goal,
    })), goal.startsWith("hold") ? 1300 : 35);
  };
  if (goal === "hold before init") setTimeout(begin, 1300);
  else begin();
});
`, { mode: 0o700 });

  let server;
  let store;
  let transport;
  let child;
  let stderr;
  const wakeups = [];
  const reports = [];
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  const relayUrl = `ws://127.0.0.1:${relay.address().port}/worker/ws`;
  const blocked = new Set();
  const blockedReplies = new Set();
  const workerEvents = [];
  const registrations = [];
  const centerFrames = [];
  let repeatPush = false;
  relay.on("connection", (downstream, req) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${server.address().port}/worker/ws`, {
      headers: { Authorization: req.headers.authorization, "X-Superagent-Worker-Id": req.headers["x-superagent-worker-id"] },
    });
    const queued = [];
    downstream.on("message", data => {
      const event = JSON.parse(data.toString());
      workerEvents.push(event.type);
      if (event.type === "register") registrations.push(event.body);
      if (blocked.has(event.type)) return;
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data.toString());
      else queued.push(data.toString());
    });
    upstream.on("open", () => {
      for (const request of queued) upstream.send(request);
    });
    upstream.on("message", data => {
      const frame = data.toString();
      const event = JSON.parse(frame);
      const { type } = event;
      centerFrames.push(event);
      if (blockedReplies.has(type)) return;
      downstream.send(frame);
      if (repeatPush && type === "dispatch") downstream.send(frame);
    });
    upstream.on("close", () => downstream.terminate());
    downstream.on("close", () => upstream.terminate());
    upstream.on("error", () => downstream.terminate());
  });

  async function startCenter() {
    store = new CenterStore(path.join(directory, "center"));
    server = createServer((_request, response) => response.writeHead(404).end());
    transport = attachWorkerSockets(server, store, {
      authorize: (id, candidate) => id === workerId && candidate === token,
      onResult: (taskId, dispatchId) => wakeups.push([taskId, dispatchId]),
      onReport: report => reports.push(report),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  async function stopCenter() {
    if (!server) return;
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    server = undefined;
  }

  function startWorker(workerState = stateDir) {
    stderr = "";
    child = spawn(process.execPath, [workerEntry, "run"], {
      env: {
        ...process.env, SUPERAGENT_WS_URL: relayUrl, SUPERAGENT_WORKER_ID: workerId,
        SUPERAGENT_WORKER_TOKEN: token, SUPERAGENT_WORKSPACE: workspace,
        SUPERAGENT_STATE_DIR: workerState, SUPERAGENT_PLUGINS: "claude-code", SUPERAGENT_PLUGIN_PATHS: new URL("../node_modules/@cross-device-superagent/claude-code-worker-context", import.meta.url).pathname, SUPERAGENT_CLAUDE_BIN: native, SUPERAGENT_CLAUDE_MODE: "print",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
  }

  async function stopWorker(signal = "SIGTERM") {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "close");
    child.kill(signal);
    await closed;
  }

  function createWork(goal, resumeBindingId) {
    const task = store.createTask(goal);
    const outcome = store.createDispatch({ taskId: task.taskId, workerId, goal, brief, resumeBindingId, pluginId: "claude-code" });
    assert.equal(outcome.ok, true, outcome.error);
    transport.notify(workerId);
    return { taskId: task.taskId, dispatchId: outcome.dispatchId };
  }

  function nativeRuns() {
    if (!existsSync(nativeLog)) return [];
    return readFileSync(nativeLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  }

  t.after(async () => {
    await stopWorker("SIGKILL");
    await stopCenter();
    for (const peer of relay.clients) peer.terminate();
    await new Promise(resolve => relay.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  await startCenter();
  startWorker();
  await until(() => transport.online(workerId) || child.exitCode !== null, "WebSocket registration");
  assert.equal(child.exitCode, null, stderr);

  return {
    get store() { return store; },
    get centerPort() { return server.address().port; },
    blocked, blockedReplies, workerEvents, registrations, centerFrames, wakeups, reports, stateDir, createWork, nativeRuns,
    replacementState: path.join(directory, "replacement-worker"),
    repeatDispatches() { repeatPush = true; },
    stopCenter, startCenter, stopWorker, startWorker,
    notifyCancel(id, dispatchId) { transport.notifyCancel(id, dispatchId); },
    disconnectWorkers() { for (const peer of relay.clients) peer.terminate(); },
  };
}

test("the authenticated push transport reconciles lost ack, start and result across a center restart", async t => {
  const f = await fixture(t);
  const unauthorized = new WebSocket(`ws://127.0.0.1:${f.centerPort}/worker/ws`, {
    headers: { Authorization: `Bearer ${token}`, "X-Superagent-Worker-Id": "wrong-worker" },
  });
  const [error] = await once(unauthorized, "error");
  assert.match(error.message, /401/);

  f.disconnectWorkers();
  await until(() => !f.store.getWorker(workerId).online, "immediate offline status");
  await until(() => f.store.getWorker(workerId).online, "online status after reconnect");
  f.repeatDispatches();
  for (const event of ["ack", "started", "result"]) f.blocked.add(event);
  const dispatch = f.createWork("push without claim");
  await until(() => f.workerEvents.includes("result"), "native outcome with all acknowledgements dropped");
  assert.equal(f.nativeRuns().length, 1);
  assert.equal(f.store.getDispatch(dispatch.dispatchId).status, "claimed");
  assert.equal(f.store.bindingsForTask(dispatch.taskId).length, 0);
  assert.equal(f.store.pushAcknowledgedAt(dispatch.dispatchId), null);

  await f.stopCenter();
  f.blocked.clear();
  await f.startCenter();
  await until(() => f.store.getDispatch(dispatch.dispatchId).status === "completed", "terminal reconciliation");
  assert.equal(f.nativeRuns().length, 1);
  assert.deepEqual(f.wakeups, [[dispatch.taskId, dispatch.dispatchId]]);
  assert.ok(f.store.pushAcknowledgedAt(dispatch.dispatchId));
  const [binding] = f.store.bindingsForTask(dispatch.taskId);
  assert.equal(binding.harnessSessionRef, f.nativeRuns()[0].session);

  const localBinding = loadBinding(openState(f.stateDir), binding.bindingId);
  assert.ok(localBinding);
  const report = {
    bindingId: binding.bindingId,
    capability: localBinding.capability,
    reportId: randomUUID(),
    kind: "user_change",
    body: { text: "只跑测试，不发布" },
  };
  const reportPath = path.join(f.stateDir, "report.sock");
  f.blockedReplies.add("report_receipt");
  const reportPromise = sendReportToSocket(reportPath, report);
  await until(() => f.reports.length === 1, "saved report with receipt dropped");
  await f.stopCenter();
  f.blockedReplies.clear();
  await f.startCenter();
  assert.equal((await reportPromise).duplicate, true);
  assert.equal((await sendReportToSocket(reportPath, report)).duplicate, true);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].body.text, "只跑测试，不发布");

  const followUp = f.createWork("hold during first follow-up", binding.bindingId);
  const later = f.createWork("second follow-up", binding.bindingId);
  await until(() => f.store.getDispatch(followUp.dispatchId).status === "started", "first native resume");
  assert.equal(f.store.getDispatch(later.dispatchId).status, "claimed");
  assert.equal(f.nativeRuns().length, 2);
  await until(() => f.store.getDispatch(later.dispatchId).status === "completed", "serialized native resume");
  assert.deepEqual(f.nativeRuns().slice(1).map(run => [run.mode, run.session, run.goal]), [
    ["--resume", binding.harnessSessionRef, "hold during first follow-up"],
    ["--resume", binding.harnessSessionRef, "second follow-up"],
  ]);
});

test("a Worker restart after launching a native session keeps unverifiable execution for reconciliation", async t => {
  const f = await fixture(t);
  for (const event of ["ack", "started"]) f.blocked.add(event);
  const first = f.createWork("hold interrupted run");
  f.createWork("independent work");
  await until(() => f.nativeRuns().length === 2 && f.workerEvents.filter(type => type === "started").length === 2,
    "independent native launches while the first run is active");
  assert.notEqual(f.nativeRuns()[0].session, f.nativeRuns()[1].session);
  await f.stopWorker("SIGKILL");
  f.blocked.clear();
  f.startWorker();
  await until(() => f.store.getDispatch(first.dispatchId).status === "execution_unknown", "ambiguous execution marker");
  const [binding] = f.store.bindingsForTask(first.taskId);
  assert.equal(binding.harnessSessionRef, f.nativeRuns().find(run => run.goal === "hold interrupted run").session);
  await delay(1400);
  assert.equal(f.nativeRuns().length, 2);
  assert.equal(f.store.getDispatch(first.dispatchId).status, "execution_unknown");
});

test("an automated question survives a Worker restart after its report receipt is lost", async t => {
  const f = await fixture(t);
  f.blockedReplies.add("report_receipt");
  const dispatch = f.createWork("ask a question");
  await until(() => f.reports.length === 1, "native question persisted at center");
  assert.deepEqual(f.reports[0].body, { text: nativeQuestion });
  assert.equal(f.reports[0].kind, "question");
  assert.equal(f.workerEvents.includes("result"), false);
  const [binding] = f.store.bindingsForTask(dispatch.taskId);
  assert.equal(f.reports[0].bindingId, binding.bindingId);
  assert.equal(f.reports[0].harnessSessionRef, binding.harnessSessionRef);
  assert.equal(f.store.getDispatch(dispatch.dispatchId).status, "started");

  await f.stopWorker("SIGKILL");
  f.blockedReplies.clear();
  f.startWorker();
  await until(() => f.store.getDispatch(dispatch.dispatchId).status === "waiting", "waiting result after report acknowledgement");
  assert.equal(f.nativeRuns().length, 1);
  assert.equal(f.reports.length, 1);
  assert.deepEqual(f.wakeups, [[dispatch.taskId, dispatch.dispatchId]]);

  const reply = f.createWork("approved test environment", binding.bindingId);
  await until(() => f.store.getDispatch(reply.dispatchId).status === "completed", "answer in the waiting session");
  assert.deepEqual(f.nativeRuns()[1], {
    mode: "--resume", session: binding.harnessSessionRef, goal: "approved test environment",
  });
});

test("pre-init failure and ambiguous intent never announce a native binding", async t => {
  const f = await fixture(t);
  const failing = f.createWork("fail pre-init");
  await until(() => f.store.getDispatch(failing.dispatchId).status === "failed", "pre-init failure receipt");
  assert.equal(f.store.bindingsForTask(failing.taskId).length, 0);
  assert.equal(f.workerEvents.includes("started"), false);

  const suspended = f.createWork("hold before init");
  await until(() => f.nativeRuns().some(run => run.goal === "hold before init"), "unverified launch");
  await f.stopWorker("SIGKILL");
  f.startWorker();
  await until(() => f.store.getDispatch(suspended.dispatchId).status === "execution_unknown", "launch intent reconciliation");
  assert.equal(f.store.bindingsForTask(suspended.taskId).length, 0);
  assert.equal(f.workerEvents.includes("started"), false);
  assert.equal(f.nativeRuns().filter(run => run.goal === "hold before init").length, 1);
});

test("a brief disconnect preserves observed execution and a late unknown cannot replace a result", async t => {
  const f = await fixture(t);
  const work = f.createWork("hold through disconnect");
  await until(() => f.store.getDispatch(work.dispatchId).status === "started", "verified running native run");
  f.disconnectWorkers();
  await until(() => !f.store.getWorker(workerId).online, "disconnected worker");
  assert.equal(f.store.getDispatch(work.dispatchId).status, "started");
  const activity = () => f.store.runActivity(f.store.getDispatch(work.dispatchId));
  assert.equal(activity(), undefined);
  await until(() => f.store.getWorker(workerId).online, "reconnected worker");
  const live = await until(activity, "live status restored by the first heartbeat");
  assert.equal(live.lastEvent, "tool");
  assert.equal(live.eventCount, 2);
  assert.ok(live.observedAt && live.lastEventAt);
  assert.equal(f.store.runActivity({ ...f.store.getDispatch(work.dispatchId), workerId: "other" }), undefined);
  await until(() => f.store.getDispatch(work.dispatchId).status === "completed", "result after a short disconnect");
  assert.equal(activity(), undefined);
  assert.equal(f.nativeRuns().length, 1);
  assert.deepEqual(f.store.markPushUncertain(workerId, work.dispatchId), { ok: true, taskId: work.taskId, duplicate: true });
  assert.equal(f.store.getDispatch(work.dispatchId).status, "completed");
});

test("a push lost on an apparently open connection is accepted once by the same Worker journal", async t => {
  const f = await fixture(t);
  const original = f.registrations[0];
  f.blockedReplies.add("dispatch");
  const work = f.createWork("lost first push");
  const pushes = () => f.centerFrames.filter(frame => frame.type === "dispatch" && frame.body.dispatchId === work.dispatchId);
  await until(() => pushes().length === 1, "discarded first push");
  assert.equal(f.store.getWorker(workerId).online, true);
  assert.equal(f.store.getDispatch(work.dispatchId).status, "claimed");
  assert.equal(f.store.pushAcknowledgedAt(work.dispatchId), null);
  assert.equal(f.nativeRuns().length, 0);

  await f.stopWorker();
  await f.stopCenter();
  f.blockedReplies.delete("dispatch");
  await f.startCenter();
  f.startWorker();
  await until(() => f.store.getDispatch(work.dispatchId).status === "completed", "recovered original dispatch");
  assert.equal(f.registrations[1].journalEpoch, original.journalEpoch);
  assert.notEqual(f.registrations[1].instanceId, original.instanceId);
  assert.deepEqual(pushes().map(frame => frame.replay), [false, false]);
  assert.deepEqual(pushes()[0].body, pushes()[1].body);
  assert.equal(f.nativeRuns().length, 1);
  assert.ok(f.store.pushAcknowledgedAt(work.dispatchId));
  assert.deepEqual(f.wakeups, [[work.taskId, work.dispatchId]]);
});

test("a cancel push settles a running dispatch as cancelled and an unknown dispatch as uncertain", async t => {
  const f = await fixture(t);
  const work = f.createWork("hold through cancel");
  await until(() => f.store.getDispatch(work.dispatchId).status === "started", "native run verified started");
  // The center records intent first, then pushes the cancel notification.
  f.store.requestDispatchCancel(work.dispatchId);
  f.notifyCancel(workerId, work.dispatchId);
  await until(() => f.centerFrames.some(frame => frame.type === "cancel" && frame.dispatchId === work.dispatchId),
    "cancel frame pushed to the worker");
  // The plugin does not honor the signal yet, so the native run finishes on its
  // own; the worker then discards the outcome and reports the cancellation.
  await until(() => f.store.getDispatch(work.dispatchId).status === "cancelled", "cancelled receipt at the center");
  const dispatch = f.store.getDispatch(work.dispatchId);
  assert.equal(dispatch.resultSummary, "cancelled by user");
  assert.equal(f.store.getTask(work.taskId).status, "cancelled");

  // A cancel for a dispatch the worker journal never saw is answered as uncertain.
  const unknown = randomUUID();
  f.notifyCancel(workerId, unknown);
  await until(() => f.workerEvents.filter(type => type === "uncertain").length >= 1, "uncertain reply for unknown cancel");

  // Cancelling an already-settled dispatch is a no-op: no state rewrite.
  f.store.requestDispatchCancel(work.dispatchId);
  f.notifyCancel(workerId, work.dispatchId);
  await delay(300);
  assert.equal(f.store.getDispatch(work.dispatchId).status, "cancelled");
});

test("a cancel against an unverified crash-uncertain execution keeps it execution_unknown", async t => {
  const f = await fixture(t);
  const work = f.createWork("hold before init");
  await until(() => f.nativeRuns().some(run => run.goal === "hold before init"), "native launch observed");
  // SIGKILL freezes the run before its session init is verified: the journal
  // recovers the record as uncertain without a verified start. A cancel must
  // not fake a safe outcome for work nobody can account for.
  await f.stopWorker("SIGKILL");
  f.store.requestDispatchCancel(work.dispatchId);
  f.startWorker();
  await until(() => f.centerFrames.some(frame => frame.type === "cancel" && frame.dispatchId === work.dispatchId),
    "cancel replayed after re-registration");
  await delay(500);
  const dispatch = f.store.getDispatch(work.dispatchId);
  assert.equal(dispatch.status, "execution_unknown");
  assert.notEqual(dispatch.resultSummary, "cancelled by user");

  const postInitWork = f.createWork("hold after init");
  await until(() => f.store.getDispatch(postInitWork.dispatchId).status === "started", "post-init run started");
  await f.stopWorker("SIGKILL");
  f.store.requestDispatchCancel(postInitWork.dispatchId);
  f.startWorker();
  await until(() => f.centerFrames.some(frame => frame.type === "cancel" && frame.dispatchId === postInitWork.dispatchId),
    "post-init cancel replayed after re-registration");
  await until(() => f.store.pendingCancels(workerId).length === 0, "uncertainty acknowledged");
  const postInitDispatch = f.store.getDispatch(postInitWork.dispatchId);
  assert.equal(postInitDispatch.status, "execution_unknown");
  assert.notEqual(postInitDispatch.resultSummary, "cancelled by user");
});

test("a cancel requested while the worker is offline is replayed on registration", async t => {
  const f = await fixture(t);
  const work = f.createWork("hold for offline cancel");
  await until(() => f.store.getDispatch(work.dispatchId).status === "started", "native run started");
  // Disconnect without crashing the worker so its live execution remains
  // locally trackable while offline from the center.
  f.blocked.add("register");
  f.disconnectWorkers();
  await until(() => !f.store.getWorker(workerId).online, "worker offline");
  f.store.requestDispatchCancel(work.dispatchId);
  // No socket: nothing to push. The durable flag carries the intent.
  assert.equal(f.centerFrames.some(frame => frame.type === "cancel"), false);
  f.blocked.delete("register");
  f.disconnectWorkers();
  await until(() => f.centerFrames.some(frame => frame.type === "cancel" && frame.dispatchId === work.dispatchId),
    "cancel replayed after re-registration");
  await until(() => f.store.getDispatch(work.dispatchId).status === "cancelled", "cancelled receipt after replay");
});

test("a cancel arriving right after acceptance still settles as cancelled exactly once", async t => {
  const f = await fixture(t);
  const first = f.createWork("hold blocking work");
  await until(() => f.store.getDispatch(first.dispatchId).status === "started", "first run occupies the session queue");
  const [firstBinding] = f.store.bindingsForTask(first.taskId);
  assert.ok(firstBinding);
  const second = f.createWork("cancelled right after acceptance", firstBinding.bindingId);
  await until(() => f.workerEvents.filter(type => type === "ack").length >= 2, "second dispatch accepted");
  f.store.requestDispatchCancel(second.dispatchId);
  f.notifyCancel(workerId, second.dispatchId);
  await until(() => f.store.getDispatch(second.dispatchId).status === "cancelled", "dispatch settled as cancelled");
  assert.equal(f.store.getDispatch(second.dispatchId).resultSummary, "cancelled by user");
  // The receipt is idempotent: replaying the cancel push changes nothing.
  f.notifyCancel(workerId, second.dispatchId);
  await delay(300);
  assert.equal(f.store.getDispatch(second.dispatchId).status, "cancelled");
});

test("a changed Worker journal cannot start missing work and confirmed unknown is not pushed again", async t => {
  const f = await fixture(t);
  f.blockedReplies.add("dispatch");
  const work = f.createWork("dispatch from the previous journal");
  const pushes = () => f.centerFrames.filter(frame => frame.type === "dispatch" && frame.body.dispatchId === work.dispatchId);
  await until(() => pushes().length === 1, "discarded first push");
  await f.stopWorker();
  f.blockedReplies.delete("dispatch");
  f.startWorker(f.replacementState);
  await until(() => f.store.getDispatch(work.dispatchId).uncertaintyConfirmedAt, "Worker confirmed uncertainty");
  assert.notEqual(f.registrations[0].journalEpoch, f.registrations[1].journalEpoch);
  assert.deepEqual(pushes().map(frame => frame.replay), [false, true]);
  assert.equal(f.store.getDispatch(work.dispatchId).status, "execution_unknown");
  assert.equal(f.nativeRuns().length, 0);

  await f.stopCenter();
  await f.startCenter();
  await until(() => f.registrations.length === 3 && f.store.getWorker(workerId).online, "next registration");
  const live = f.createWork("new work for this journal");
  await until(() => f.store.getDispatch(live.dispatchId).status === "completed", "fresh dispatch after reconnect");
  assert.equal(pushes().length, 2);
  assert.equal(f.workerEvents.filter(type => type === "uncertain").length, 1);
  assert.deepEqual(f.nativeRuns().map(run => run.goal), ["new work for this journal"]);
});

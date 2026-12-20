import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CenterStore } from "../dist/center/store.js";

const worker = { protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: "desk", hostname: "desktop",
  instanceId: randomUUID(), journalEpoch: randomUUID(),
  plugins: [{ id: "claude-code", capabilities: ["start", "report"], source: { kind: "local" } }] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "m1-center-"));
  const store = new CenterStore(dir);
  store.upsertWorker(worker);
  store.setWorkerPresence(() => true);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}

function dispatch(store, options = {}) {
  const task = store.createTask("说明目录用途");
  const created = store.createDispatch({ taskId: task.taskId, workerId: worker.workerId, goal: task.text, pluginId: "claude-code", ...options });
  assert.equal(created.ok, true);
  return { task, dispatchId: created.dispatchId };
}

function bind(store) {
  const { task, dispatchId } = dispatch(store);
  assert.equal(store.reservePush(worker.workerId, dispatchId), true);
  const started = { dispatchId, bindingId: randomUUID(), harnessSessionRef: randomUUID() };
  assert.equal(store.markStarted(worker.workerId, started).ok, true);
  return { task, started };
}

test("push receipts are idempotent, bound to the Worker, and independent dispatches can overlap", t => {
  const { store } = fixture(t);
  const { started, task } = bind(store);
  assert.equal(store.markStarted(worker.workerId, started).ok, true);
  assert.equal(store.markStarted(worker.workerId, { ...started, harnessSessionRef: randomUUID() }).ok, false);
  assert.equal(store.markStarted(worker.workerId, { ...started, bindingId: randomUUID() }).ok, false);
  assert.equal(store.getBinding(started.bindingId).harnessSessionRef, started.harnessSessionRef);
  assert.equal(store.bindingsForTask(task.taskId).length, 1);
  const next = dispatch(store);
  assert.equal(store.reservePush(worker.workerId, next.dispatchId), true);
  assert.equal(store.reservePush(worker.workerId, next.dispatchId), false);
  assert.equal(store.acknowledgePush("other", next.dispatchId), false);
  assert.equal(store.acknowledgePush(worker.workerId, next.dispatchId), true);
  const ack = store.pushAcknowledgedAt(next.dispatchId);
  assert.ok(ack);
  assert.equal(store.acknowledgePush(worker.workerId, next.dispatchId), true);
  assert.equal(store.pushAcknowledgedAt(next.dispatchId), ack);
  const result = { dispatchId: started.dispatchId, status: "completed", summary: "检查完毕" };
  assert.equal(store.markResult("other", result).ok, false);
  assert.equal(store.markResult(worker.workerId, result).ok, true);
  assert.equal(store.markResult(worker.workerId, result).ok, true);
  assert.equal(store.markResult(worker.workerId, { ...result, status: "failed" }).ok, false);
  assert.equal(store.getDispatch(next.dispatchId).status, "claimed");
});

test("reservation keeps its original journal epoch and confirmed uncertainty is excluded from replays", t => {
  const { store } = fixture(t);
  const { task, dispatchId } = dispatch(store);
  assert.ok(store.reservePush(worker.workerId, dispatchId));
  store.upsertWorker({ ...worker, instanceId: randomUUID() });
  const replayOnly = epoch => store.pushesToReconcile(worker.workerId, epoch).map(row => row.replayOnly);
  assert.deepEqual(replayOnly(worker.journalEpoch), [false]);
  const otherEpoch = randomUUID();
  store.upsertWorker({ ...worker, journalEpoch: otherEpoch });
  assert.deepEqual(replayOnly(otherEpoch), [true]);
  assert.equal(store.getDispatch(dispatchId).status, "claimed");
  assert.ok(store.acknowledgePush(worker.workerId, dispatchId));
  assert.deepEqual(replayOnly(worker.journalEpoch), [true]);
  assert.deepEqual(store.markPushUncertain(worker.workerId, dispatchId), { ok: true, taskId: task.taskId, duplicate: false });
  assert.ok(store.getDispatch(dispatchId).uncertaintyConfirmedAt);
  assert.equal(store.getTask(task.taskId).status, "execution_unknown");
  assert.deepEqual(replayOnly(worker.journalEpoch), []);
  assert.equal(store.markPushUncertain(worker.workerId, dispatchId).duplicate, true);
  assert.ok(store.markStarted(worker.workerId, { dispatchId, bindingId: randomUUID(), harnessSessionRef: randomUUID() }).ok);
  assert.ok(store.markResult(worker.workerId, { dispatchId, status: "completed", summary: "Recovered receipt" }).ok);
  assert.equal(store.getTask(task.taskId).status, "completed");
});

test("only the same report on the same binding earns a duplicate receipt, including after restart", t => {
  const { store, dir } = fixture(t);
  const { task, started } = bind(store);
  const report = { reportId: randomUUID(), bindingId: started.bindingId,
    harnessSessionRef: started.harnessSessionRef, kind: "user_change", body: { text: "只跑测试" } };
  const first = store.saveReport(report, worker.workerId);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(store.saveReport({ ...report, body: { text: "换一条要求" } }, worker.workerId).ok, false);
  assert.equal(store.saveReport({ ...report, harnessSessionRef: randomUUID() }, worker.workerId).ok, false);
  assert.equal(store.saveReport({ ...report, reportId: randomUUID() }, worker.workerId).duplicate, false);
  assert.equal(store.saveReport(report, "other").ok, false);

  const reopened = new CenterStore(dir);
  try {
    reopened.setWorkerPresence(() => true);
    const replay = reopened.saveReport(report, worker.workerId);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.receivedAt, first.receivedAt);
    assert.equal(reopened.reportsForTask(task.taskId).length, 2);
    assert.equal(reopened.markResult(worker.workerId,
      { dispatchId: started.dispatchId, status: "completed", summary: "完成" }).ok, true);
    const second = bind(reopened);
    const localToOtherBinding = { ...report, bindingId: second.started.bindingId,
      harnessSessionRef: second.started.harnessSessionRef };
    assert.equal(reopened.saveReport(localToOtherBinding, worker.workerId).duplicate, false);
    assert.equal(reopened.reportsForTask(second.task.taskId).length, 1);
  } finally {
    reopened.close();
  }
});

test("startup grants a full liveness window before sweeping expired work", t => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const { store, dir } = fixture(t);
  const { task, started } = bind(store);
  const db = new DatabaseSync(join(dir, "center.db"));
  try {
    db.prepare("UPDATE workers SET last_seen_at = ?").run(new Date(0).toISOString());
  } finally {
    db.close();
  }
  assert.equal(store.getTask(task.taskId).status, "running");
  assert.equal(store.getDispatch(started.dispatchId).status, "started");
  assert.deepEqual(store.sweepStaleInFlight(), []);
  time += 59_999;
  assert.deepEqual(store.sweepStaleInFlight(), []);
  assert.equal(store.getDispatch(started.dispatchId).status, "started");
  time += 1;
  assert.deepEqual(store.sweepStaleInFlight(), [task.taskId]);
  assert.equal(store.getDispatch(started.dispatchId).status, "execution_unknown");
  assert.equal(store.getTask(task.taskId).status, "execution_unknown");
  assert.equal(store.getDispatch(started.dispatchId).uncertaintyConfirmedAt, null);
  assert.equal(store.pushesToReconcile(worker.workerId, worker.journalEpoch).length, 1);
});

test("fresh session reuse is scoped to the same Worker and plugin, exact resume still works", t => {
  const { store } = fixture(t);
  const other = { ...worker, workerId: "desk2", instanceId: randomUUID() };
  store.upsertWorker(other);
  const alt = { id: "alt-harness", capabilities: ["start", "report"], source: { kind: "local" } };
  store.upsertWorker({ ...worker, plugins: [worker.plugins[0], alt] });

  function pushStart(targetWorker, pluginId, sessionRef, resume) {
    const task = store.createTask("说明目录用途");
    const created = store.createDispatch({ taskId: task.taskId, workerId: targetWorker, pluginId, goal: task.text, resumeBindingId: resume });
    assert.equal(created.ok, true);
    assert.equal(store.reservePush(targetWorker, created.dispatchId), true);
    const start = { dispatchId: created.dispatchId, bindingId: randomUUID(), harnessSessionRef: sessionRef };
    const outcome = store.markStarted(targetWorker, start);
    return { ...outcome, bindingId: start.bindingId };
  }

  const sharedUuid = randomUUID();
  const first = pushStart(worker.workerId, worker.plugins[0].id, sharedUuid);
  assert.equal(first.ok, true);
  const otherBinding = pushStart(other.workerId, worker.plugins[0].id, sharedUuid);
  assert.equal(otherBinding.ok, true);
  const otherPluginBinding = pushStart(worker.workerId, alt.id, sharedUuid);
  assert.equal(otherPluginBinding.ok, true);

  const fresh = pushStart(worker.workerId, worker.plugins[0].id, sharedUuid);
  assert.equal(fresh.ok, false);
  assert.equal(fresh.error, "native session reference already bound");
  for (const wrongBinding of [otherBinding.bindingId, otherPluginBinding.bindingId, randomUUID()]) {
    const wrongResume = pushStart(worker.workerId, worker.plugins[0].id, sharedUuid, wrongBinding);
    assert.equal(wrongResume.ok, false);
    assert.equal(wrongResume.error, "invalid resume binding for this worker session");
  }
  assert.equal(pushStart(worker.workerId, worker.plugins[0].id, sharedUuid, first.bindingId).ok, true);
});

test("dispatch selects a registered harness and only pushes it while available", t => {
  const { store } = fixture(t);
  const second = { id: "another-harness", capabilities: ["execute"], source: { kind: "local" } };
  store.upsertWorker({ ...worker, plugins: [...worker.plugins, second] });
  const task = store.createTask("read README");
  const input = { taskId: task.taskId, workerId: worker.workerId, goal: task.text };
  assert.equal(store.createDispatch(input).ok, false);
  assert.equal(store.createDispatch({ ...input, pluginId: "missing" }).ok, false);
  assert.equal(store.createDispatch({ ...input, pluginId: second.id }).ok, true);
  store.upsertWorker(worker);
  assert.deepEqual(store.pendingPush(worker.workerId), []);
  store.upsertWorker({ ...worker, plugins: [second] });
  assert.equal(store.pendingPush(worker.workerId)[0].pluginId, second.id);
});

test("reopening the database preserves dispatches, bindings and skips redundant DDL once versioned", t => {
  const { store, dir } = fixture(t);
  const { started } = bind(store);
  assert.ok(store.markResult(worker.workerId, { dispatchId: started.dispatchId, status: "completed", summary: "Original evidence" }).ok);
  const root = store.createTask("Follow-up task");
  const followUp = store.createTask("Follow up in place", root.taskId);
  const brief = { operation: "review", scope: "README", completion: "Read available evidence", evidence: "A quote" };
  const planned = store.createDispatch({
    taskId: followUp.taskId, workerId: worker.workerId, goal: followUp.text, pluginId: "claude-code",
    brief, resumeBindingId: started.bindingId,
  });
  assert.ok(planned.ok);
  assert.ok(store.reservePush(worker.workerId, planned.dispatchId));
  const alreadyUnknown = dispatch(store);
  assert.ok(store.reservePush(worker.workerId, alreadyUnknown.dispatchId));
  assert.ok(store.markPushUncertain(worker.workerId, alreadyUnknown.dispatchId).ok);
  store.close();

  const db = new DatabaseSync(join(dir, "center.db"));
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 2);
  db.close();

  const reopened = new CenterStore(dir);
  t.after(() => reopened.close());
  const row = reopened.getDispatch(planned.dispatchId);
  assert.deepEqual(row.brief, brief);
  assert.equal(row.resumeBindingId, started.bindingId);
  assert.ok(reopened.getDispatch(alreadyUnknown.dispatchId).uncertaintyConfirmedAt);
  assert.deepEqual(reopened.pushesToReconcile(worker.workerId, worker.journalEpoch)
    .map(({ dispatchId, replayOnly }) => ({ dispatchId, replayOnly })), [{ dispatchId: planned.dispatchId, replayOnly: false }]);
  assert.ok(reopened.markStarted(worker.workerId, {
    dispatchId: planned.dispatchId, bindingId: randomUUID(), harnessSessionRef: started.harnessSessionRef,
  }).ok);
});

test("a fresh database creates console_dialogue with a nullable task_id", t => {
  const { dir } = fixture(t);
  const db = new DatabaseSync(join(dir, "center.db"));
  t.after(() => db.close());
  const columns = db.prepare("PRAGMA table_info(console_dialogue)").all();
  const taskId = columns.find(column => column.name === "task_id");
  assert.equal(Number(taskId.notnull), 0);
});

test("run progress survives a center restart and a new epoch after a Worker re-attach is not dropped", t => {
  const { store, dir } = fixture(t);
  const { started } = bind(store);
  const at = new Date().toISOString();
  const batch = (epoch, seq, text) => ({ dispatchId: started.dispatchId, epoch, seq, entries: [{ kind: "commentary", text, at }] });
  const first = randomUUID();
  assert.equal(store.appendRunProgress(worker.workerId, batch(first, 0, "a")), true);
  assert.equal(store.appendRunProgress(worker.workerId, batch(first, 1, "b")), true);
  assert.equal(store.appendRunProgress(worker.workerId, batch(first, 1, "b again")), false, "replayed seq is dropped");
  assert.equal(store.appendRunProgress("other", batch(first, 2, "x")), false, "only the claiming Worker reports");
  // The Worker restarted and re-attached: seq restarts at 0 under a new epoch.
  const second = randomUUID();
  assert.equal(store.appendRunProgress(worker.workerId, batch(second, 0, "c")), true);
  const { entries, cursor } = store.runProgressSince(started.dispatchId, 0);
  assert.deepEqual(entries.map(entry => entry.text), ["a", "b", "c"]);
  assert.deepEqual(store.runProgressSince(started.dispatchId, cursor).entries, []);
  store.close();

  const reopened = new CenterStore(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.runProgress(started.dispatchId).map(entry => entry.text), ["a", "b", "c"]);
});

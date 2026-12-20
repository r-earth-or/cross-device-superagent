import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import WebSocket from "ws";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";
import { CenterStore } from "../dist/center/store.js";

test("waiting over WebSocket requires the exact saved question from its native binding", { timeout: 5000 }, async t => {
  const stateDir = mkdtempSync("/tmp/sa-waiting-");
  const workerId = "waiting-worker";
  const callbacks = [];
  let store, transport, server, worker;
  async function close() {
    worker?.terminate();
    if (transport) await transport.close();
    if (server) await new Promise(resolve => server.close(resolve));
    store?.close();
  }
  t.after(async () => {
    await close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  async function boot() {
    store = new CenterStore(stateDir);
    server = createServer();
    transport = attachWorkerSockets(server, store, {
      authorize: (id, token) => id === workerId && token === "test-key",
      onResult: (...args) => callbacks.push(args),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    worker = new WebSocket(`ws://127.0.0.1:${server.address().port}/worker/ws`, {
      headers: { Authorization: "Bearer test-key", "x-superagent-worker-id": workerId },
    });
    await once(worker, "open");
    const response = await request({
      type: "register", body: {
        protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "test",
        plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }],
      },
    });
    assert.equal(response.type, "registered");
  }

  function nextMessage() {
    return once(worker, "message").then(([frame]) => JSON.parse(frame.toString()));
  }

  function request(event) {
    const response = nextMessage();
    worker.send(JSON.stringify(event));
    return response;
  }

  async function dispatch(goal) {
    const { taskId } = store.createTask(goal);
    const added = store.createDispatch({ workerId, taskId, goal, pluginId: "claude-code" });
    assert(added.ok, added.error);
    const notification = nextMessage();
    transport.notify(workerId);
    const dispatchId = (await notification).body.dispatchId;
    return { taskId, dispatchId, bindingId: randomUUID(), harnessSessionRef: randomUUID() };
  }

  function start({ dispatchId, bindingId, harnessSessionRef }) {
    worker.send(JSON.stringify({ type: "started", body: { dispatchId, bindingId, harnessSessionRef } }));
  }

  function report({ bindingId, harnessSessionRef }, reportId, text, kind = "question") {
    return request({
      type: "report", eventId: randomUUID(),
      body: { bindingId, harnessSessionRef, reportId, kind, body: { text } },
    });
  }

  function result(dispatchId, reportId, summary) {
    return request({ type: "result", body: { dispatchId, reportId, summary, status: "waiting" } });
  }

  await boot();
  const expected = await dispatch("main work");
  const wrong = await dispatch("parallel work");
  const reportId = randomUUID();
  const question = "Which output should I verify?";
  assert.match((await result(expected.dispatchId, reportId, question)).message, /observed native start/);
  assert.equal(store.getDispatch(expected.dispatchId).status, "claimed");

  start(expected);
  assert.match((await result(expected.dispatchId, reportId, question)).message, /matching saved question/);
  assert.equal(store.getDispatch(expected.dispatchId).status, "started");

  start(wrong);
  assert.equal((await report(wrong, reportId, question)).type, "report_receipt");
  assert.match((await result(expected.dispatchId, reportId, question)).message, /matching saved question/);
  assert.match((await report({ ...expected, harnessSessionRef: wrong.harnessSessionRef }, reportId, question)).message, /session ref mismatch/);
  const progressId = randomUUID();
  assert.equal((await report(expected, progressId, question, "progress")).type, "report_receipt");
  assert.match((await result(expected.dispatchId, progressId, question)).message, /matching saved question/);
  assert.equal((await report(expected, reportId, question)).type, "report_receipt");

  store.markPushUncertain(workerId, expected.dispatchId);
  assert.equal(store.getDispatch(expected.dispatchId).status, "execution_unknown");
  assert.equal((await result(expected.dispatchId, reportId, question)).type, "settled");
  assert.equal(store.getTask(expected.taskId).status, "waiting");
  assert.equal(store.getDispatch(expected.dispatchId).waitingReportId, reportId);
  assert.equal((await request({ type: "result", body: {
    dispatchId: wrong.dispatchId, status: "completed", summary: "Done",
  } })).type, "settled");

  await close();
  await boot();
  assert.equal(store.getDispatch(expected.dispatchId).waitingReportId, reportId);
  assert.equal((await result(expected.dispatchId, reportId, question)).type, "settled");
  assert.match((await result(expected.dispatchId, randomUUID(), question)).message, /already waiting/);
  assert.match((await request({
    type: "result", body: { dispatchId: expected.dispatchId, summary: "overwrite", status: "completed" },
  })).message, /already waiting/);
  assert.equal((await request({ type: "uncertain", body: { dispatchId: expected.dispatchId } })).type, "settled");
  assert.equal(store.getDispatch(expected.dispatchId).status, "waiting");
  assert.equal(callbacks.filter(([taskId]) => taskId === expected.taskId).length, 1);
});

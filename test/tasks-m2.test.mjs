import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CenterStore } from "../dist/center/store.js";
import { Coordination } from "../dist/center/coordination.js";
import { beginGraph } from "../dist/center/coordination/intake.js";
import { startCenter } from "../dist/center/index.js";

const brief = { operation: "test", scope: "checkout A", completion: "tests exit successfully", evidence: "test exit code and summary" };
const step = (id, workerId = "one", overrides = {}) => ({
  id, workerId, pluginId: "claude-code", goal: `Run tests for ${id}`, brief, dependsOn: [], ...overrides,
});

function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), "tasks-m2-test-"));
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
    get store() { return store; }, dispatched, coordination, rootId, state,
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

test("cancelling an undispatched plan cancels every step, pushes nothing and repeats idempotently", t => {
  const { store, coordination, rootId, dispatched } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a"), step("b", "two"), step("after", "one", { dependsOn: ["a"] })] });
  // Nothing released yet: cancel before release means no dispatch exists at all.
  const first = coordination.cancelTask(rootId);
  assert.equal(first.ok, true);
  assert.equal(first.alreadyCancelled, false);
  assert.deepEqual(first.notify, []);
  assert.equal(store.getTask(rootId).status, "cancelled");
  for (const id of ["a", "b", "after"]) {
    assert.equal(dispatchFor(coordination, rootId, id).state, "cancelled");
    assert.equal(store.getTask(dispatchFor(coordination, rootId, id).childId).status, "cancelled");
  }
  // release() short-circuits on a cancelled graph: no dispatch is ever created.
  coordination.release(rootId);
  assert.deepEqual(dispatched, []);
  assert.equal(store.pendingPush("one").length, 0);
  assert.equal(store.pendingPush("two").length, 0);
  assert.equal(coordination.next(rootId), undefined);

  const replay = coordination.cancelTask(rootId);
  assert.equal(replay.ok, true);
  assert.equal(replay.alreadyCancelled, true);
});

test("cancelling after release settles pending dispatches without worker contact", t => {
  const { store, coordination, rootId, dispatched } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a"), step("b", "two")] });
  coordination.release(rootId);
  assert.deepEqual(dispatched.sort(), ["one", "two"]);
  const pendingA = store.pendingPush("one")[0];
  assert.ok(pendingA);

  const outcome = coordination.cancelTask(rootId);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.notify, []);
  assert.equal(store.getDispatch(pendingA.dispatchId).status, "cancelled");
  assert.equal(store.pendingPush("one").length, 0);
  assert.equal(store.getTask(rootId).status, "cancelled");
});

test("cancelling a claimed or started dispatch notifies the worker and the receipt lands cancelled", t => {
  const { store, coordination, rootId } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(store, "one");

  const outcome = coordination.cancelTask(rootId);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.notify, ["one"]);
  // The in-flight dispatch keeps its state until the worker receipt arrives.
  assert.equal(store.getDispatch(active.dispatchId).status, "started");
  assert.ok(store.getDispatch(active.dispatchId).cancelRequestedAt);
  assert.equal(store.getTask(rootId).status, "cancelled");
  assert.equal(coordination.next(rootId), undefined);

  // The worker stops and reports through the ordinary result channel.
  const receipt = store.markResult("one", { dispatchId: active.dispatchId, status: "failed", summary: "cancelled by user" });
  assert.equal(receipt.ok, true);
  assert.equal(store.getDispatch(active.dispatchId).status, "cancelled");
  // Idempotent replay of the same receipt.
  assert.equal(store.markResult("one", { dispatchId: active.dispatchId, status: "failed", summary: "cancelled by user" }).duplicate, true);
  // A completed step is not silently rewritten by a late plain result: the
  // cancellation-receipt translation only applies to the exact marker summary.
  const late = store.markResult("one", { dispatchId: active.dispatchId, status: "completed", summary: "real work done" });
  assert.equal(late.ok, false);
});

test("cancel returns 409 for finished tasks and cancelled graphs can be revived by a supplement", t => {
  const { store, coordination, rootId } = fixture(t);
  coordination.apply(rootId, "submit", { finish: { status: "completed", answer: "done" } });
  const finished = coordination.cancelTask(rootId);
  assert.equal(finished.ok, false);
  assert.equal(finished.status, 409);

  // A running task cancels, then a user message forwarded by the router
  // revives the coordination.
  const second = store.createTask("Revive me").taskId;
  beginGraph(store, second, {});
  coordination.apply(second, "submit", { steps: [step("x")] });
  coordination.release(second);
  assert.equal(coordination.cancelTask(second).ok, true);
  assert.equal(coordination.next(second), undefined);
  const forwarded = coordination.forwardUserMessage(second, "router-event-1", { text: "actually, keep going", source: "supplement" });
  assert.equal(forwarded.ok, true);
  // The cancelled marker is gone: the message event wakes coordination again.
  assert.equal(coordination.snapshot(second).cancelled, undefined);
  const event = coordination.next(second);
  assert.equal(event.kind, "user_message");
  assert.notEqual(store.getTask(second).status, "cancelled");
  // A replayed forward with the same router event id is a no-op.
  assert.equal(coordination.forwardUserMessage(second, "router-event-1", { text: "actually, keep going" }).ok, true);
  assert.equal(coordination.snapshot(second).events.filter(item => item.kind === "user_message").length, 1);
});

test("supplement uses the console request idempotency ledger", t => {
  const { coordination, rootId } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("a")] });
  const requestId = randomUUID();
  const first = coordination.postMessage({ requestId, text: "more context", taskId: rootId, source: "supplement" });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const replay = coordination.postMessage({ requestId, text: "more context", taskId: rootId, source: "supplement" });
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  const conflict = coordination.postMessage({ requestId, text: "different text", taskId: rootId, source: "supplement" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
});

test("archive is idempotent, survives a store restart, and drives list filtering", t => {
  const f = fixture(t);
  const { store, rootId } = f;
  assert.equal(store.setArchived(rootId, true), true);
  const first = store.getTask(rootId).archivedAt;
  assert.ok(first);
  assert.equal(store.setArchived(rootId, true), true);
  assert.equal(store.getTask(rootId).archivedAt, first);
  assert.equal(store.setArchived("missing", true), false);

  const unarchived = store.createTask("visible").taskId;
  const activeOnly = store.listTasksFiltered({ archived: false });
  assert.ok(!activeOnly.some(task => task.taskId === rootId));
  assert.ok(activeOnly.some(task => task.taskId === unarchived));
  const archivedOnly = store.listTasksFiltered({ archived: true });
  assert.ok(archivedOnly.some(task => task.taskId === rootId));
  assert.ok(store.listTasksFiltered({ q: "visible" }).some(task => task.taskId === unarchived));
  assert.equal(store.listTasksFiltered({ q: "visible" }).length, 1);

  f.reopen();
  const row = f.store.getTask(rootId);
  assert.equal(row.archivedAt, first);
  assert.equal(f.store.setArchived(rootId, false), true);
  assert.equal(f.store.getTask(rootId).archivedAt, null);
});

test("HTTP task operations: cancel, archive, supplement, filtered list", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "tasks-m2-http-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "tasks-m2-test-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });

  const request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const missing = await request("POST", `/console/tasks/${randomUUID()}/cancel`, {});
  assert.equal(missing.status, 404);
  const unauthorized = await fetch(`http://127.0.0.1:${center.port}/console/tasks/${randomUUID()}/cancel`, { method: "POST" });
  assert.equal(unauthorized.status, 401);

  const root = center.store.createTask("HTTP cancel target");
  const cancelled = await request("POST", `/console/tasks/${root.taskId}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.cancelled, true);
  assert.equal(center.store.getTask(root.taskId).status, "cancelled");
  const replay = await request("POST", `/console/tasks/${root.taskId}/cancel`, {});
  assert.equal(replay.status, 200);
  assert.equal(replay.body.alreadyCancelled, true);

  // Archive is idempotent and visible in both the overview and the filtered list.
  assert.equal((await request("POST", `/console/tasks/${root.taskId}/archive`, {})).status, 200);
  assert.equal((await request("POST", `/console/tasks/${root.taskId}/archive`, {})).status, 200);
  const overview = await request("GET", "/console");
  assert.equal(overview.body.tasks.find(task => task.taskId === root.taskId).archived, true);
  const archivedList = await request("GET", "/console/tasks?archived=true");
  assert.ok(archivedList.body.tasks.some(task => task.taskId === root.taskId));
  const activeList = await request("GET", "/console/tasks?archived=false");
  assert.ok(!activeList.body.tasks.some(task => task.taskId === root.taskId));
  const byStatus = await request("GET", "/console/tasks?status=cancelled");
  assert.ok(byStatus.body.tasks.some(task => task.taskId === root.taskId));
  const byQuery = await request("GET", `/console/tasks?q=${encodeURIComponent("HTTP cancel")}`);
  assert.equal(byQuery.body.tasks.length, 1);
  assert.equal((await request("GET", "/console/tasks?archived=maybe")).status, 400);
  assert.equal((await request("POST", `/console/tasks/${root.taskId}/unarchive`, {})).body.archived, false);
  assert.ok(!((await request("GET", "/console/tasks?archived=true")).body.tasks.some(task => task.taskId === root.taskId)));

  // Supplement: idempotent replay and payload conflict through console_requests.
  const requestId = randomUUID();
  const supplement = await request("POST", `/console/tasks/${root.taskId}/supplement`, { requestId, text: "extra instructions" });
  assert.equal(supplement.status, 202);
  assert.equal(supplement.body.taskId, root.taskId);
  const supplementReplay = await request("POST", `/console/tasks/${root.taskId}/supplement`, { requestId, text: "extra instructions" });
  assert.equal(supplementReplay.status, 202);
  assert.equal(supplementReplay.body.duplicate, true);
  const supplementConflict = await request("POST", `/console/tasks/${root.taskId}/supplement`, { requestId, text: "different" });
  assert.equal(supplementConflict.status, 409);
  assert.equal((await request("POST", `/console/tasks/${randomUUID()}/supplement`, { requestId: randomUUID(), text: "x" })).status, 404);
  assert.equal((await request("POST", `/console/tasks/${root.taskId}/supplement`, { requestId: randomUUID(), text: "  " })).status, 400);
});

test("POST /tasks accepts the text for asynchronous routing instead of faking a task id", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "tasks-m2-submit-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "tasks-m2-submit-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });
  const response = await fetch(`http://127.0.0.1:${center.port}/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "check the workspace" }),
  });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.taskId, undefined, "no fake empty task id: routing has not created anything yet");
  assert.ok(body.requestId, "the receipt carries the submission request id");
  assert.equal(body.eventId, `user_message:${body.requestId}`, "and the inbox event correlating the submission");
  assert.equal(body.accepted, true);
  // The message is in the router inbox waiting for the main agent.
  const event = center.store.getRouterEvent(body.eventId);
  assert.ok(event, "the submission is persisted as a router inbox event");
  assert.equal(event.body.newTask, true);
});

test("malformed percent-encoding is a 400, archiving a child task is a 404", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "tasks-m2-encoding-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "tasks-m2-encoding-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir });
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
  const request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  // A malformed percent-encoded path segment is a client error, not a 500.
  assert.equal((await request("POST", "/console/plugins/%E0%A4%A/claude-code/disable", {})).status, 400);
  assert.equal((await request("GET", "/console/catalog/sessions/%E0%A4%A?workerId=one&workspace=/ws")).status, 400);
  // Archiving an internal step child is not a product operation.
  const coordination = new Coordination(center.store);
  const rootId = center.store.createTask("parent").taskId;
  beginGraph(center.store, rootId, {});
  coordination.apply(rootId, "submit", { steps: [step("a")] });
  const childId = coordination.snapshot(rootId).steps[0].childId;
  assert.equal((await request("POST", `/console/tasks/${childId}/archive`, {})).status, 404);
  assert.equal((await request("POST", `/console/tasks/${rootId}/archive`, {})).status, 200);
  // The detail response carries the archived flag.
  const detail = await request("GET", `/tasks/${rootId}`);
  assert.equal(detail.body.archived, true);
  // Internal children never appear in the product task list.
  const list = await request("GET", "/console/tasks");
  assert.ok(list.body.tasks.every(task => task.taskId !== childId), "child tasks are not product tasks");
  assert.ok(list.body.tasks.some(task => task.taskId === rootId));
});

test("a confirmed-uncertain dispatch does not re-push its cancel on every reconnect", t => {
  const { store, coordination, rootId } = fixture(t);
  coordination.apply(rootId, "submit", { steps: [step("active")] });
  coordination.release(rootId);
  const active = start(store, "one");
  store.requestDispatchCancel(active.dispatchId);
  assert.deepEqual(store.pendingCancels("one").map(row => row.dispatchId), [active.dispatchId]);
  // The worker cannot verify the execution and confirms the uncertainty; the
  // cancel becomes moot and must stop re-pushing.
  assert.ok(store.markPushUncertain("one", active.dispatchId).ok);
  assert.deepEqual(store.pendingCancels("one"), [], "a confirmed-uncertain cancel is never re-pushed");
});

test("a supplement is persisted as a router inbox event with taskHint", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "tasks-m2-revive-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  process.env.SUPERAGENT_CLI_TOKEN = "tasks-m2-revive-token";
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });
  const root = center.store.createTask("cancel then revive");
  const cancel = await fetch(`http://127.0.0.1:${center.port}/console/tasks/${root.taskId}/cancel`, {
    method: "POST", headers: { authorization: "Bearer tasks-m2-revive-token", "content-type": "application/json" }, body: "{}",
  });
  assert.equal(cancel.status, 200);
  assert.equal(center.store.getTask(root.taskId).status, "cancelled");
  const requestId = randomUUID();
  const supplement = await fetch(`http://127.0.0.1:${center.port}/console/tasks/${root.taskId}/supplement`, {
    method: "POST", headers: { authorization: "Bearer tasks-m2-revive-token", "content-type": "application/json" },
    body: JSON.stringify({ requestId, text: "revive with new scope" }),
  });
  assert.equal(supplement.status, 202);
  const inbox = center.store.getRouterEvent(`user_message:${requestId}`);
  assert.ok(inbox, "the supplement is persisted as a router inbox event");
  assert.equal(inbox.body.taskHint, root.taskId);
  assert.equal(inbox.body.supplement, true);
});

test("listTasksFiltered escapes LIKE wildcards and backslashes in q", t => {
  const { store } = fixture(t);
  const pct = store.createTask("100% pass");
  const under = store.createTask("foo_bar check");
  const slash = store.createTask("path\\to\\file");
  const plain = store.createTask("unrelated 1000 pass");
  store.createTask("fooXbar check");

  assert.deepEqual(store.listTasksFiltered({ q: "100%" }).map(row => row.taskId), [pct.taskId]);
  assert.deepEqual(store.listTasksFiltered({ q: "foo_bar" }).map(row => row.taskId), [under.taskId]);
  assert.deepEqual(store.listTasksFiltered({ q: "path\\to" }).map(row => row.taskId), [slash.taskId]);
  assert.ok(!store.listTasksFiltered({ q: "100%" }).some(row => row.taskId === plain.taskId));
});

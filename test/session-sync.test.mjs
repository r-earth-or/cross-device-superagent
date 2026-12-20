import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { sessionListDigest } from "../dist/shared/session-digest.js";
import { inspectDevice, DeviceRegistry } from "../dist/center/devices.js";
import { SessionIndex, SessionSync } from "../dist/center/sessions.js";
import { CenterStore } from "../dist/center/store.js";

async function until(check, label, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const WORKSPACE = "/tmp/project-sync";
const OTHER = "/tmp/project-new";
const session = (title, updatedAt, sizeBytes = 100) => ({ sessionId: randomUUID(), updatedAt, sizeBytes, title, resumable: true, pluginId: "claude-code" });

async function setup(t, { allowProfile = false, indexModel } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-sync-"));
  mkdirSync(join(dir, "release"));
  const cliToken = randomUUID();
  const saved = { ...process.env };
  Object.assign(process.env, { SUPERAGENT_CLI_TOKEN: cliToken, SUPERAGENT_RELEASE_DIR: join(dir, "release") });
  for (const key of ["SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL", "SUPERAGENT_WORKER_ID", "SUPERAGENT_WORKER_TOKEN", "SUPERAGENT_WORKERS_JSON"]) delete process.env[key];
  const handle = await startCenter({ host: "127.0.0.1", port: 0, stateDir: join(dir, "center"), sessionSyncReplyMs: 300, ...(indexModel && { indexModel }) });
  t.after(async () => {
    await handle.close();
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const api = async (method, path, body) => {
    const response = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${cliToken}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  const enrolled = await api("POST", "/console/devices/enroll", { deviceName: "sync-box", autoPlugins: true, allowProfile, allowBrief: false });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1];
  const workerId = enrolled.payload.workerId;

  // A fake worker: per-workspace session lists, digests on request.
  const device = { lists: new Map([[WORKSPACE, []]]), listCalls: 0 };
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/worker/ws`, {
    headers: { authorization: `Bearer ${token}`, "x-superagent-worker-id": workerId },
  });
  const messages = [];
  const digestBody = requestId => ({
    ...(requestId && { requestId }),
    workspaces: [...device.lists].map(([workspace, sessions]) => ({ workspace, hash: sessionListDigest(sessions), count: sessions.length })),
    plugins: [{ id: "claude-code", workspaces: [...device.lists.keys()] }],
  });
  ws.on("error", () => {});
  ws.on("message", raw => {
    const message = JSON.parse(raw.toString());
    messages.push(message);
    if (message.type === "sync_sessions") {
      ws.send(JSON.stringify({ type: "session_digest", body: digestBody(message.requestId) }));
    }
    if (message.type !== "context_query" || message.query.kind !== "list_sessions") return;
    device.listCalls++;
    ws.send(JSON.stringify({ type: "context_result", requestId: message.requestId,
      body: { sessions: device.lists.get(message.query.workspace) ?? [] } }));
  });
  ws.on("open", () => ws.send(JSON.stringify({ type: "register", body: {
    protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "sync-host",
    plugins: [{ id: "claude-code", capabilities: ["execute", "context"], source: { kind: "local" }, contexts: [
      { kind: "workspace", path: WORKSPACE, readable: true, resumable: true, writable: false },
    ] }],
  } })));
  t.after(() => ws.terminate());
  await until(() => messages.some(message => message.type === "registered"), "registration");
  await until(() => messages.some(message => message.type === "session_sync_config"), "sync config");
  const digest = () => ws.send(JSON.stringify({ type: "session_digest", body: digestBody() }));
  const catalogDevice = async () => (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId);
  const listed = workspace => api("GET", `/console/catalog/sessions?workerId=${workerId}&workspace=${encodeURIComponent(workspace)}`);
  return { api, workerId, device, digest, catalogDevice, listed, ws, messages };
}

test("auto sync: a changed digest fetches once, an unchanged one costs nothing, and off ignores digests", { timeout: 20000 }, async t => {
  const { api, workerId, device, digest, catalogDevice, messages } = await setup(t);
  assert.deepEqual(messages.filter(message => message.type === "session_sync_config").map(message => message.enabled), [true],
    "the device's switch is pushed right after registering");
  const initial = await catalogDevice();
  assert.deepEqual([initial.sessionSync.autoSync, initial.sessionSync.indexNewProjects], [true, false],
    "auto sync on by default; new-project indexing follows the profile consent");

  device.lists.set(WORKSPACE, [session("修构建", "2026-12-01T10:00:00.000Z"), session("写文档", "2026-12-02T10:00:00.000Z")]);
  digest();
  await until(async () => (await catalogDevice()).sessionSync.lastSyncAt, "digest-triggered sync");
  assert.equal(device.listCalls, 1);
  assert.equal((await catalogDevice()).sessionSync.trigger, "auto");
  digest();
  await delay(150);
  assert.equal(device.listCalls, 1, "same hash: no list fetch");

  // A digest can introduce a project the worker discovered after registering.
  device.lists.set(OTHER, [session("新项目里的会话", "2026-12-03T10:00:00.000Z")]);
  digest();
  await until(async () => device.listCalls === 2, "new project fetched");
  const contexts = (await catalogDevice()).plugins[0].contexts;
  assert.deepEqual(contexts.map(context => context.path), [WORKSPACE, OTHER]);
  assert.equal(contexts[0].writable, false, "existing flags are kept");

  assert.equal((await api("POST", `/console/devices/${workerId}/sessions/settings`, { autoSync: "yes" })).status, 400);
  const off = await api("POST", `/console/devices/${workerId}/sessions/settings`, { autoSync: false });
  assert.deepEqual([off.status, off.payload.autoSync], [200, false]);
  await until(() => messages.filter(message => message.type === "session_sync_config").at(-1).enabled === false, "config pushed off");
  await api("POST", `/console/devices/${workerId}/sessions/settings`, { indexNewProjects: true });
  assert.equal(messages.filter(message => message.type === "session_sync_config").length, 2, "only auto-sync changes are pushed");
  device.lists.set(WORKSPACE, [session("关掉后", "2026-12-04T10:00:00.000Z")]);
  digest();
  await delay(150);
  assert.equal(device.listCalls, 2, "auto sync off: periodic digests are ignored");

  // Manual sync still works with auto sync off.
  const manual = await api("POST", `/console/devices/${workerId}/sessions/sync`, {});
  assert.equal(manual.status, 200);
  assert.equal(manual.payload.trigger, "manual");
  assert.equal(manual.payload.workspaces.length, 2, "manual sync fetches every workspace");
  assert.equal(manual.payload.workspaces.find(entry => entry.workspace === WORKSPACE).added, 1);
});

test("an offline device still lists its last synced sessions", { timeout: 20000 }, async t => {
  const { api, workerId, device, ws, catalogDevice, listed } = await setup(t);
  device.lists.set(WORKSPACE, [session("离线可见", "2026-12-01T10:00:00.000Z")]);
  await api("POST", `/console/devices/${workerId}/sessions/sync`, {});
  ws.terminate();
  await until(async () => !(await catalogDevice()).online, "offline");
  assert.equal((await api("POST", `/console/devices/${workerId}/sessions/sync`, {})).status, 503);
  const result = await listed(WORKSPACE);
  assert.equal(result.status, 200);
  assert.equal(result.payload.cached, true);
  assert.equal(result.payload.sessions[0].title, "离线可见");
});

/* ---------- new projects → project summaries, without a center ---------- */

function unit(t, { allowProfile = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-sync-unit-"));
  const store = new CenterStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const context = path => ({ kind: "workspace", path, readable: true, resumable: true, writable: true });
  store.upsertWorker({ protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: "box", hostname: "box", plugins: [
    { id: "claude-code", capabilities: ["context"], source: { kind: "local" }, contexts: [context("/a")] },
    { id: "codex", capabilities: ["context"], source: { kind: "local" }, contexts: [context("/a")] },
  ] });
  store.setMeta("worker.options.box", JSON.stringify({ autoPlugins: true, allowProfile, allowBrief: false }));
  const devices = new DeviceRegistry(store);
  const index = new SessionIndex(store);
  const requests = [];
  const pushed = [];
  const sync = new SessionSync({
    index, store, devices,
    queryContext: async () => ({ sessions: [] }),
    requestDigest: () => "sent",
    pushConfig: (workerId, enabled) => pushed.push(enabled),
    requestSummaries: (workerId, workspaces) => {
      requests.push(workspaces);
      for (const workspace of workspaces) devices.startSummary(workerId, workspace, `build:${workspace}`);
      return workspaces;
    },
    onChange: () => {},
  });
  // Finish a pending summary build, as the builder would.
  const finish = (workspace, answer) => {
    devices.finishSummary("box", workspace, `build:${workspace}`, answer);
    return devices.projectSummary("box", workspace);
  };
  const digestOf = (...paths) => ({
    workspaces: paths.map(workspace => ({ workspace, hash: "0".repeat(64), count: 0 })),
    plugins: ["claude-code", "codex"].map(id => ({ id, workspaces: paths })),
  });
  return { store, devices, index, sync, requests, finish, digestOf, pushed };
}

test("with the sub-switch on, a sync summarizes projects that have no summary yet", async t => {
  const { devices, sync, requests, finish, digestOf } = unit(t);
  assert.deepEqual(sync.settings("box"), { autoSync: true, indexNewProjects: true });

  let outcome = await sync.onDigest("box", digestOf("/a"));
  assert.deepEqual(outcome.indexing, ["/a"]);
  // A project already pending is not requested again; the new one is.
  outcome = await sync.onDigest("box", digestOf("/a", "/b"));
  assert.deepEqual([outcome.newProjects, outcome.indexing], [["/b"], ["/b"]]);
  assert.equal(finish("/a", "A 项目").state, "ready");
  assert.equal(finish("/b", "B 项目").text, "B 项目");
  assert.deepEqual(requests, [["/a"], ["/b"]]);

  // Every project summarized: syncing again builds nothing.
  outcome = await sync.onDigest("box", digestOf("/a", "/b"));
  assert.deepEqual(outcome.indexing, []);
  assert.equal(requests.length, 2);
  assert.deepEqual([...devices.projectSummaries("box").keys()].sort(), ["/a", "/b"]);
});

test("a per-plugin digest keeps each harness's own projects", async t => {
  const { store, sync, digestOf } = unit(t, { allowProfile: false });
  const pathsOf = id => store.getWorker("box").plugins.find(plugin => plugin.id === id).contexts.map(context => context.path);
  await sync.onDigest("box", { ...digestOf("/a", "/b", "/c"), plugins: [
    { id: "claude-code", workspaces: ["/a", "/b"] },
    { id: "codex", workspaces: ["/a", "/c"] },
  ] });
  assert.deepEqual([pathsOf("claude-code"), pathsOf("codex")], [["/a", "/b"], ["/a", "/c"]]);
  // A plugin missing from the digest keeps what it declared.
  await sync.onDigest("box", { ...digestOf("/a", "/d"), plugins: [{ id: "codex", workspaces: ["/a", "/d"] }] });
  assert.deepEqual([pathsOf("claude-code"), pathsOf("codex")], [["/a", "/b"], ["/a", "/d"]]);
});

test("the new-project switch belongs to auto sync and defaults to the profile consent", async t => {
  const { sync, requests, digestOf } = unit(t, { allowProfile: false });
  assert.deepEqual(sync.settings("box"), { autoSync: true, indexNewProjects: false });
  await sync.onDigest("box", digestOf("/a", "/b"));
  assert.equal(requests.length, 0, "switch off: no summary build");

  sync.setSettings("box", { indexNewProjects: true, autoSync: false });
  assert.equal(await sync.onDigest("box", digestOf("/a", "/b", "/c")), null, "auto sync off: digest ignored");
  assert.equal(requests.length, 0);

  sync.setSettings("box", { autoSync: true });
  const outcome = await sync.onDigest("box", digestOf("/a", "/b"));
  assert.deepEqual(outcome.indexing, ["/a", "/b"]);
});

test("routing level two lists synced workspaces with their latest titles", t => {
  const { store, devices, index } = unit(t);
  index.recordList("box", "/a", [session("路由", "2026-12-01T10:00:00.000Z"), session(null, "2026-11-01T10:00:00.000Z")]);
  const detail = inspectDevice(store, devices, "box", index);
  assert.equal(detail.workspaces[0].workspace, "/a");
  assert.equal(detail.workspaces[0].sessions, 2);
  assert.deepEqual(detail.workspaces[0].recentTitles, ["路由"]);
});

test("each synced project reports its latest session time", t => {
  const { index } = unit(t);
  index.recordList("box", "/a", [session("旧", "2026-11-01T10:00:00.000Z"), session("新", "2026-12-03T10:00:00.000Z")]);
  index.recordList("box", "/b", [session("b", "2026-12-01T10:00:00.000Z")]);
  index.recordList("other", "/c", [session("c", "2026-12-05T10:00:00.000Z")]);
  assert.deepEqual(Object.fromEntries(index.lastActivity("box")), {
    "/a": "2026-12-03T10:00:00.000Z",
    "/b": "2026-12-01T10:00:00.000Z",
  });
});

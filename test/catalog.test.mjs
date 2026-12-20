import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerSchema } from "../dist/protocol/index.js";
import { CenterStore } from "../dist/center/store.js";
import { startCenter } from "../dist/center/index.js";

const contexts = [
  { kind: "workspace", path: "/home/dev/project", readable: true, resumable: true, writable: false },
  { kind: "workspace", path: "/srv/shared", readable: true, resumable: true, writable: false },
];

function richWorker(workerId = "desk") {
  return {
    protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "desktop",
    instanceId: randomUUID(), journalEpoch: randomUUID(),
    plugins: [{
      id: "claude-code",
      capabilities: ["execute", "report", "resume"], source: { kind: "local" },
      harness: { name: "claude-code", model: "claude-sonnet-4" },
      contexts,
    }],
  };
}

function minimalWorker(workerId = "desk") {
  return {
    protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "desktop",
    instanceId: randomUUID(), journalEpoch: randomUUID(),
    plugins: [{ id: "claude-code", capabilities: ["execute", "report"], source: { kind: "local" } }],
  };
}

function storeFixture(t, worker) {
  const dir = mkdtempSync(join(tmpdir(), "m2-catalog-store-"));
  const store = new CenterStore(dir);
  store.upsertWorker(worker);
  store.setWorkerPresence(() => true);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}

test("schema: a minimal registration stays valid and rich declarations pass through", () => {
  const minimal = registerSchema.parse(minimalWorker());
  assert.equal(minimal.plugins[0].harness, undefined);
  assert.equal(minimal.plugins[0].contexts, undefined);
  const rich = registerSchema.parse(richWorker());
  assert.deepEqual(rich.plugins[0].harness, { name: "claude-code", model: "claude-sonnet-4" });
  assert.deepEqual(rich.plugins[0].contexts, contexts);
});

test("schema: invalid contexts are rejected", () => {
  const base = richWorker();
  const withContexts = list => ({
    ...base, plugins: [{ ...base.plugins[0], contexts: list }],
  });
  // More than 64 entries.
  const many = Array.from({ length: 65 }, (_, index) => ({
    kind: "workspace", path: `/ws/${index}`, readable: true, resumable: true, writable: false,
  }));
  assert.equal(registerSchema.safeParse(withContexts(many)).success, false);
  // Empty path.
  assert.equal(registerSchema.safeParse(withContexts([
    { kind: "workspace", path: "", readable: true, resumable: true, writable: false },
  ])).success, false);
  // Oversized path.
  assert.equal(registerSchema.safeParse(withContexts([
    { kind: "workspace", path: "/".padEnd(5000, "x"), readable: true, resumable: true, writable: false },
  ])).success, false);
  // Unknown kind.
  assert.equal(registerSchema.safeParse(withContexts([
    { kind: "repo", path: "/ws", readable: true, resumable: true, writable: false },
  ])).success, false);
  // strictObject: unknown keys are still rejected.
  assert.equal(registerSchema.safeParse({
    ...base, plugins: [{ ...base.plugins[0], actions: ["start"] }],
  }).success, false);
});

test("catalog: worker declarations pass through verbatim, disabled flag defaults false", t => {
  const { store } = storeFixture(t, richWorker());
  const catalog = store.catalog();
  assert.ok(catalog.generatedAt);
  assert.equal(catalog.devices.length, 1);
  const device = catalog.devices[0];
  assert.equal(device.workerId, "desk");
  assert.equal(device.hostname, "desktop");
  assert.equal(device.online, true);
  assert.ok(device.lastSeenAt);
  assert.ok(device.registeredAt);
  assert.equal(device.plugins.length, 1);
  const plugin = device.plugins[0];
  assert.equal(plugin.disabled, false);
  assert.equal(plugin.statusNote, undefined);
  assert.deepEqual(plugin.harness, { name: "claude-code", model: "claude-sonnet-4" });
  assert.deepEqual(plugin.contexts, contexts);
});

test("catalog: legacy registrations expose no new fields", t => {
  const { store } = storeFixture(t, minimalWorker());
  const plugin = store.catalog().devices[0].plugins[0];
  assert.equal(plugin.disabled, false);
  assert.equal("harness" in plugin, false);
  assert.equal("contexts" in plugin, false);
});

test("disable excludes a plugin from dispatch candidates and marks the catalog; enable restores", t => {
  const { store } = storeFixture(t, minimalWorker());
  const createGoal = () => {
    const task = store.createTask("check the workspace");
    return { taskId: task.taskId, workerId: "desk", pluginId: "claude-code", goal: task.text };
  };
  // Even a worker with a single plugin needs it named.
  const unnamed = store.createDispatch({ ...createGoal(), pluginId: undefined });
  assert.equal(unnamed.ok, false);
  assert.match(unnamed.error, /name the plugin \(harness\)/);
  assert.equal(store.createDispatch(createGoal()).ok, true);

  store.setPluginDisabled("desk", "claude-code", true);
  const catalogPlugin = store.catalog().devices[0].plugins[0];
  assert.equal(catalogPlugin.disabled, true);
  assert.equal(catalogPlugin.statusNote, "disabled by user");
  const rejected = store.createDispatch(createGoal());
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /disabled/);
  assert.equal(store.pendingPush("desk").length, 0);

  store.setPluginDisabled("desk", "claude-code", false);
  assert.equal(store.catalog().devices[0].plugins[0].disabled, false);
  assert.equal(store.createDispatch(createGoal()).ok, true);
  // Both successfully created dispatches (before-disable and after-enable) are pending.
  assert.equal(store.pendingPush("desk").length, 2);
});

test("pendingPush drops already-created dispatches once their plugin is disabled", t => {
  const { store } = storeFixture(t, minimalWorker());
  const task = store.createTask("hold");
  const created = store.createDispatch({ taskId: task.taskId, workerId: "desk", goal: task.text, pluginId: "claude-code" });
  assert.equal(created.ok, true);
  assert.equal(store.pendingPush("desk").length, 1);
  store.setPluginDisabled("desk", "claude-code", true);
  assert.equal(store.pendingPush("desk").length, 0);
  store.setPluginDisabled("desk", "claude-code", false);
  assert.equal(store.pendingPush("desk").length, 1);
});

test("worker re-registration never clears the user disable flag", t => {
  const { store } = storeFixture(t, richWorker());
  store.setPluginDisabled("desk", "claude-code", true);
  store.upsertWorker({ ...richWorker(), journalEpoch: randomUUID() });
  assert.equal(store.catalog().devices[0].plugins[0].disabled, true);
  assert.equal(store.isPluginDisabled("desk", "claude-code"), true);
  // Re-registering a legacy (field-less) declaration also keeps the flag.
  store.upsertWorker({ ...minimalWorker(), journalEpoch: randomUUID() });
  assert.equal(store.isPluginDisabled("desk", "claude-code"), true);
});

test("disable state persists across a center restart", t => {
  const { store, dir } = storeFixture(t, minimalWorker());
  store.setPluginDisabled("desk", "claude-code", true);
  store.close();
  const reopened = new CenterStore(dir);
  try {
    assert.equal(reopened.isPluginDisabled("desk", "claude-code"), true);
    assert.equal(reopened.catalog().devices[0].plugins[0].disabled, true);
  } finally {
    reopened.close();
  }
});

test("HTTP catalog API serves the tree and disable/enable endpoints are idempotent", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-catalog-http-"));
  const cliToken = "catalog-test-token";
  const original = {
    SUPERAGENT_STATE_DIR: process.env.SUPERAGENT_STATE_DIR,
    SUPERAGENT_CLI_TOKEN: process.env.SUPERAGENT_CLI_TOKEN,
    SUPERAGENT_PORT: process.env.SUPERAGENT_PORT,
  };
  process.env.SUPERAGENT_STATE_DIR = stateDir;
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_PORT = "0";
  const center = await startCenter();
  t.after(async () => {
    await center.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });
  center.store.upsertWorker(richWorker());

  const call = async (method, path, token = cliToken) => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      method, headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  };

  const unauthenticated = await call("GET", "/console/catalog", "wrong-token");
  assert.equal(unauthenticated.status, 401);

  const catalog = await call("GET", "/console/catalog");
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.devices.length, 1);
  assert.deepEqual(catalog.body.devices[0].plugins[0].harness, { name: "claude-code", model: "claude-sonnet-4" });
  assert.deepEqual(catalog.body.devices[0].plugins[0].contexts, contexts);
  assert.equal(catalog.body.devices[0].plugins[0].disabled, false);

  const disable = await call("POST", "/console/plugins/desk/claude-code/disable");
  assert.equal(disable.status, 200);
  assert.deepEqual(disable.body, { workerId: "desk", pluginId: "claude-code", disabled: true });
  // Idempotent re-disable.
  assert.equal((await call("POST", "/console/plugins/desk/claude-code/disable")).status, 200);
  assert.equal((await call("GET", "/console/catalog")).body.devices[0].plugins[0].disabled, true);

  const enable = await call("POST", "/console/plugins/desk/claude-code/enable");
  assert.equal(enable.status, 200);
  assert.equal(enable.body.disabled, false);
  assert.equal((await call("GET", "/console/catalog")).body.devices[0].plugins[0].disabled, false);

  assert.equal((await call("POST", "/console/plugins/no-such-worker/claude-code/disable")).status, 404);
  assert.equal((await call("POST", "/console/plugins/desk/no-such-plugin/disable")).status, 404);

  // Device & project rename persists across /console/catalog and /console, and empty string resets it.
  const renameDevRes = await fetch(`http://127.0.0.1:${center.port}/console/devices/desk/rename`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "办公室主机" }),
  });
  assert.equal(renameDevRes.status, 200);
  assert.deepEqual(await renameDevRes.json(), { workerId: "desk", displayName: "办公室主机" });

  const renameProjRes = await fetch(`http://127.0.0.1:${center.port}/console/projects/rename`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ workerId: "desk", path: "/home/dev/project", name: "核心后端" }),
  });
  assert.equal(renameProjRes.status, 200);
  assert.deepEqual(await renameProjRes.json(), { workerId: "desk", path: "/home/dev/project", displayName: "核心后端" });

  const renamedCatalog = await call("GET", "/console/catalog");
  assert.equal(renamedCatalog.body.devices[0].displayName, "办公室主机");
  assert.equal(renamedCatalog.body.devices[0].plugins[0].contexts[0].displayName, "核心后端");
  const overview = await call("GET", "/console");
  assert.equal(overview.body.workers[0].displayName, "办公室主机");

  // Reset both aliases.
  await fetch(`http://127.0.0.1:${center.port}/console/devices/desk/rename`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "" }),
  });
  await fetch(`http://127.0.0.1:${center.port}/console/projects/rename`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ workerId: "desk", path: "/home/dev/project", name: "   " }),
  });
  const clearedCatalog = await call("GET", "/console/catalog");
  assert.equal(clearedCatalog.body.devices[0].displayName, undefined);
  assert.equal(clearedCatalog.body.devices[0].plugins[0].contexts[0].displayName, undefined);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { startCenter } from "../dist/center/index.js";
import { DEV_BUILD } from "../dist/shared/build-mode.js";
import { DEV_PLUGIN_REGISTRY_PATH, WORKER_SOCKET_ID_HEADER } from "../dist/protocol/worker-ws.js";
import { readPluginRegistryPreference, resolvePluginRegistry, writePluginRegistryPreference } from "../dist/worker/plugin-install.js";

const CORE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sa-dev-reg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("production build omits dev plugin registry route and blocks center registry source", async t => {
  assert.equal(DEV_BUILD, false, "default npm run build must produce a production build");
  assert.equal(existsSync(path.join(CORE_ROOT, "dist/center/dev-plugin-registry.js")), false);
  assert.equal(existsSync(path.join(CORE_ROOT, "dist/center/dev-plugin-registry.d.ts")), false);

  const dir = tempDir(t);
  const cliToken = randomUUID();
  const prevToken = process.env.SUPERAGENT_CLI_TOKEN;
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  t.after(() => {
    if (prevToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = prevToken;
  });

  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir });
  t.after(() => center.close());
  const base = `http://127.0.0.1:${center.port}`;

  const regRes = await fetch(`${base}${DEV_PLUGIN_REGISTRY_PATH}/@cross-device-superagent%2Fcodex-worker-context/latest`);
  assert.equal(regRes.status, 404);

  center.store.upsertWorker({
    protocolVersion: 1,
    workerId: "prod-box",
    hostname: "prod-host",
    runtime: { version: "0.1.0", build: null, node: process.versions.node, platform: process.platform, arch: process.arch, updatable: false },
    plugins: [],
  });
  const switchRes = await fetch(`${base}/console/plugins/prod-box/registry`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ source: "center" }),
  });
  assert.equal(switchRes.status, 400);
  assert.match((await switchRes.json()).error, /production builds/);

  // Plugin management routes no longer require a secondary console password.
  const noPwRes = await fetch(`${base}/console/plugins/prod-box/install`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ spec: "left-pad" }),
  });
  assert.equal(noPwRes.status, 503, "reaches worker-offline check without asking for password");

  const stateDir = path.join(dir, "worker-state");
  assert.throws(() => writePluginRegistryPreference(stateDir, "center"), /dev builds/);
  assert.equal(resolvePluginRegistry({ stateDir, centerUrl: base }).source, "npm");
});

test("dev plugin registry serves local codex & claude-code plugins and supports dev worker install/update/switch", { timeout: 30000 }, async t => {
  const dir = tempDir(t);
  const bundleOut = path.join(dir, "dev-plugin-registry.mjs");
  await build({
    entryPoints: [path.join(CORE_ROOT, "src/center/dev-plugin-registry.ts")],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    outfile: bundleOut,
    banner: { js: "import { createRequire as __saCreateRequire } from 'node:module'; const require = __saCreateRequire(import.meta.url);" },
    logLevel: "silent",
  });
  const { createDevPluginRegistryHandler } = await import(pathToFileURL(bundleOut).href);

  // Also test rebuilding detection using a synthetic local plugin checkout.
  const synthDir = path.join(dir, "synth-plugin");
  mkdirSync(path.join(synthDir, "dist"), { recursive: true });
  writeFileSync(path.join(synthDir, "package.json"), JSON.stringify({
    name: "@cross-device-superagent/codex-worker-context",
    version: "0.1.0",
    type: "module",
    files: ["dist"],
    superagent: { apiVersion: 1, id: "codex", entry: "dist/plugin.js" },
  }));
  const writeSynthPlugin = tag => writeFileSync(path.join(synthDir, "dist/plugin.js"), `
export function createWorkerPlugin() {
  return {
    id: "codex", harness: "codex", capabilities: ["execute"],
    sessions: { list: async () => [], read: async () => { throw new Error("none"); } },
    discoverWorkspaces: async () => [],
    run: async () => ({ summary: ${JSON.stringify(tag)} }),
    attach: async () => 0,
  };
}
`);
  writeSynthPlugin("v1");

  const realClaudeDir = path.resolve(CORE_ROOT, "../claude-code-worker-context");
  const realCodexDir = path.resolve(CORE_ROOT, "../codex-worker-context");
  const hasRealPlugins = existsSync(path.join(realClaudeDir, "dist/worker-plugin.js")) && existsSync(path.join(realCodexDir, "dist/worker-plugin.js"));

  const handler = createDevPluginRegistryHandler({
    authorizeWorker: (id, token) => id === "dev-box" && token === "dev-token",
    pluginDirs: hasRealPlugins ? [realClaudeDir, realCodexDir] : [synthDir],
  });

  const synthHandler = createDevPluginRegistryHandler({
    authorizeWorker: (id, token) => id === "dev-box" && token === "dev-token",
    pluginDirs: [synthDir],
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments[0] === "synth") {
      const handled = await synthHandler(req, res, req.method ?? "GET", segments.slice(1));
      if (handled) return;
    } else {
      const handled = await handler(req, res, req.method ?? "GET", segments);
      if (handled) return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: "Bearer dev-token", [WORKER_SOCKET_ID_HEADER]: "dev-box" };

  // Unauthenticated access denied.
  const unauth = await fetch(`${origin}${DEV_PLUGIN_REGISTRY_PATH}/@cross-device-superagent%2Fcodex-worker-context/latest`);
  assert.equal(unauth.status, 401);

  // Real local plugins metadata & tarball check (when sibling checkouts are built).
  if (hasRealPlugins) {
    const codexMeta = await fetch(`${origin}${DEV_PLUGIN_REGISTRY_PATH}/@cross-device-superagent%2Fcodex-worker-context/latest`, { headers: auth });
    assert.equal(codexMeta.status, 200);
    const codexDoc = await codexMeta.json();
    assert.equal(codexDoc.name, "@cross-device-superagent/codex-worker-context");
    assert.equal(codexDoc.superagent?.id, "codex");
    assert.equal(codexDoc.superagent?.minWorkerVersion, "0.2.0");
    assert.match(codexDoc.dist.integrity, /^sha512-/);
    assert.equal(new URL(codexDoc.dist.tarball).origin, origin);
    const codexPackRes = await fetch(`${origin}${DEV_PLUGIN_REGISTRY_PATH}/@cross-device-superagent%2Fcodex-worker-context`, { headers: auth });
    assert.equal(codexPackRes.status, 200);
    const codexPack = await codexPackRes.json();
    assert.equal(codexPack["dist-tags"]?.latest, codexDoc.version);
    assert.equal(codexPack.versions?.[codexDoc.version]?.superagent?.minWorkerVersion, "0.2.0");
    const codexTgz = await fetch(codexDoc.dist.tarball, { headers: auth });
    assert.equal(codexTgz.status, 200);
    assert.ok((await codexTgz.arrayBuffer()).byteLength > 100);

    const claudeMeta = await fetch(`${origin}${DEV_PLUGIN_REGISTRY_PATH}/@cross-device-superagent%2Fclaude-code-worker-context/latest`, { headers: auth });
    assert.equal(claudeMeta.status, 200);
    const sdkPkg = JSON.parse(readFileSync(path.join(realClaudeDir, "package.json"), "utf8")).dependencies["@anthropic-ai/claude-agent-sdk"];
    const sdkMeta = await fetch(`${origin}${DEV_PLUGIN_REGISTRY_PATH}/@anthropic-ai%2Fclaude-agent-sdk/${sdkPkg}`, { headers: auth });
    assert.equal(sdkMeta.status, 200);
    const sdkDoc = await sdkMeta.json();
    assert.equal(sdkDoc.version, sdkPkg);
    assert.match(sdkDoc.dist.integrity, /^sha512-/);
  }

  // Dev Worker socket end-to-end: defaults to center dev registry, installs, detects unchanged, updates on rebuild, switches registry.
  const { CenterStore } = await import("../dist/center/store.js");
  const { attachWorkerSockets } = await import("../dist/center/worker-ws.js");
  const centerStore = new CenterStore(path.join(dir, "center"));
  const wsServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const segments = url.pathname.split("/").filter(Boolean);
    if (await synthHandler(req, res, req.method ?? "GET", segments)) return;
    res.writeHead(404).end();
  });
  let registrations = 0;
  const hub = attachWorkerSockets(wsServer, centerStore, {
    authorize: (id, token) => id === "dev-box" && token === "dev-token",
    onRegistered: () => { registrations++; },
    onResult: () => {},
    onReport: () => {},
  });
  wsServer.listen(0, "127.0.0.1");
  await once(wsServer, "listening");
  const wsBase = `http://127.0.0.1:${wsServer.address().port}`;
  const workerState = path.join(dir, "worker-state");
  let stderr = "";
  const child = spawn(process.execPath, [path.join(CORE_ROOT, "dist/worker/index.js"), "run"], {
    env: {
      ...process.env,
      SUPERAGENT_DEV_BUILD: "1",
      SUPERAGENT_URL: wsBase,
      SUPERAGENT_WS_URL: `ws://127.0.0.1:${wsServer.address().port}/worker/ws`,
      SUPERAGENT_WORKER_ID: "dev-box",
      SUPERAGENT_WORKER_TOKEN: "dev-token",
      SUPERAGENT_WORKSPACE: dir,
      SUPERAGENT_STATE_DIR: workerState,
      SUPERAGENT_AUTO_PLUGINS: "0",
      SUPERAGENT_PLUGIN_PATHS: "",
      SUPERAGENT_PLUGINS: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
    await hub.close();
    await new Promise(resolve => wsServer.close(resolve));
    centerStore.close();
  });

  const until = async (check, label) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (check()) return;
      await delay(20);
    }
    assert.fail(`Timed out waiting for ${label}: ${stderr}`);
  };

  await until(() => hub.online("dev-box"), "dev worker online");
  const initialWorker = centerStore.getWorker("dev-box");
  assert.equal(initialWorker.runtime.devBuild, true);
  assert.equal(initialWorker.runtime.pluginRegistry, "center");
  assert.deepEqual(initialWorker.plugins, []);

  // Install official plugin from dev center registry (no npm provenance needed in dev mode).
  let regCount = registrations;
  const install1 = await hub.managePlugin("dev-box", { action: "install", package: "@cross-device-superagent/codex-worker-context" });
  assert.equal(install1.ok, true, JSON.stringify(install1));
  assert.equal(install1.unchanged, false);
  assert.equal(install1.source?.kind, "dev");
  await until(() => registrations > regCount && hub.online("dev-box") && centerStore.getWorker("dev-box").plugins.some(p => p.id === "codex"), "codex plugin registered");

  // Re-install untouched => unchanged: true (does not trigger reconnect).
  regCount = registrations;
  const installSame = await hub.managePlugin("dev-box", { action: "install", package: "@cross-device-superagent/codex-worker-context" });
  assert.equal(installSame.ok, true);
  assert.equal(installSame.unchanged, true);
  assert.equal(registrations, regCount);

  // Rebuild plugin file => updated!
  await delay(20);
  writeSynthPlugin("v2");
  regCount = registrations;
  const installUpdated = await hub.managePlugin("dev-box", { action: "install", package: "@cross-device-superagent/codex-worker-context" });
  assert.equal(installUpdated.ok, true);
  assert.equal(installUpdated.unchanged, false);
  await until(() => registrations > regCount && hub.online("dev-box"), "dev worker re-registered after update");

  // One-click switch registry source to npmmirror, then back to center.
  regCount = registrations;
  const switched = await hub.managePlugin("dev-box", { action: "set_registry", source: "npmmirror" });
  assert.deepEqual(switched, { ok: true, registry: "npmmirror" });
  assert.equal(readPluginRegistryPreference(workerState), "npmmirror");
  await until(() => registrations > regCount && hub.online("dev-box") && centerStore.getWorker("dev-box").runtime.pluginRegistry === "npmmirror", "npmmirror runtime registered");

  regCount = registrations;
  const switchedBack = await hub.managePlugin("dev-box", { action: "set_registry", source: "center" });
  assert.deepEqual(switchedBack, { ok: true, registry: "center" });
  assert.equal(readPluginRegistryPreference(workerState), "center");
  await until(() => registrations > regCount && hub.online("dev-box") && centerStore.getWorker("dev-box").runtime.pluginRegistry === "center", "center runtime registered");
});

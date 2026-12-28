import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { SUMMARY_SYSTEM_PROMPT } from "../dist/center/project-summary.js";
import { inspectListDir, inspectReadFile, inspectSearchFiles, workspaceRootHelpers } from "../dist/center/edge-inspect.js";
import { CenterStore } from "../dist/center/store.js";
import { projectsTool } from "../dist/center/pi/routing-tools.js";
import {
  DeviceRegistry, PROFILE_PENDING_TTL_MS, SUMMARY_MAX_CHARS, SUMMARY_SPEC, inspectDevice, routingDevices,
} from "../dist/center/devices.js";
import { installAgentPrompt, installScript, publicOrigin } from "../dist/center/routes/devices.js";

async function until(check, label, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function withEnv(t, env) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

async function center(t, centerOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-devices-"));
  const releaseDir = join(dir, "release");
  mkdirSync(releaseDir);
  const bundle = Buffer.from("#!/usr/bin/env node\nconsole.log('fake worker');\n");
  const release = { version: "9.9.9", sha256: createHash("sha256").update(bundle).digest("hex"), size: bundle.length };
  if (centerOptions.release !== false) {
    writeFileSync(join(releaseDir, "superagent-worker.mjs"), bundle);
    writeFileSync(join(releaseDir, "manifest.json"), JSON.stringify(release));
  }
  delete centerOptions.release;
  const cliToken = randomUUID();
  withEnv(t, {
    SUPERAGENT_CLI_TOKEN: cliToken,
    SUPERAGENT_RELEASE_DIR: releaseDir,
    SUPERAGENT_PI_PROVIDER: undefined,
    SUPERAGENT_PI_MODEL: undefined,
    SUPERAGENT_WORKER_ID: undefined,
    SUPERAGENT_WORKER_TOKEN: undefined,
    SUPERAGENT_WORKERS_JSON: undefined,
    SUPERAGENT_PUBLIC_URL: undefined,
    SUPERAGENT_TRUST_PROXY: undefined,
  });
  const handle = await startCenter({ host: "127.0.0.1", port: 0, stateDir: join(dir, "center"), ...centerOptions });
  t.after(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const api = async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${cliToken}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    let payload = text;
    try { payload = JSON.parse(text); } catch { /* text body */ }
    return { status: response.status, payload, text };
  };
  return { handle, base, api, dir, release, bundle };
}

const TEST_RUNTIME = { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false };

function connectWorker(base, workerId, token, onMessage = () => {}, capabilities = ["execute", "context"], runtime = TEST_RUNTIME) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/worker/ws`, {
    headers: { authorization: `Bearer ${token}`, "x-superagent-worker-id": workerId },
  });
  const messages = [];
  ws.on("error", () => {});
  ws.on("message", raw => {
    const message = JSON.parse(raw.toString());
    messages.push(message);
    onMessage(message);
  });
  ws.on("open", () => ws.send(JSON.stringify({ type: "register", body: {
    protocolVersion: 1, runtime, workerId, hostname: "test-host",
    plugins: [{ id: "claude-code", capabilities, source: { kind: "local" }, contexts: [
      { kind: "workspace", path: "/tmp/project-a", readable: true, resumable: true, writable: true },
    ] }],
  } })));
  return { ws, messages, closed: new Promise(resolve => ws.on("close", (code) => resolve(code))) };
}

test("enrollment: one-time install code mints a worker token the socket accepts", { timeout: 20000 }, async t => {
  const { base, api, handle } = await center(t);
  const bad = await api("POST", "/console/devices/enroll", { deviceName: "" , autoPlugins: true, allowProfile: false, allowBrief: true });
  assert.equal(bad.status, 400);

  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "家里的 MacBook", autoPlugins: false, allowProfile: false, allowBrief: true,
  });
  assert.equal(enrolled.status, 201);
  const { workerId, command, release, agentPrompt } = enrolled.payload;
  assert.match(workerId, /^macbook-[0-9a-f]{8}$/, "ascii parts of the name form the id slug");
  assert.deepEqual(release, { version: "9.9.9" });
  const code = /\/install\/([a-f0-9]{32})'/.exec(command)?.[1];
  assert.ok(code, `command carries the code: ${command}`);
  assert.match(command, /^curl -fsSL 'http:\/\/127\.0\.0\.1:\d+\/install\/[a-f0-9]{32}' \| sh$/);
  // The agent version names the same one-time script and the device.
  assert.ok(agentPrompt.includes(command), "the agent prompt carries the exact install command");
  assert.match(agentPrompt, /家里的 MacBook/);
  assert.match(agentPrompt, /SUPERAGENT_WORKSPACES/, "manual setup is spelled out when auto discovery is off");

  // The script and the binary are public but gated by the code.
  const script = await fetch(`${base}/install/${code}`);
  assert.equal(script.status, 200);
  const body = await script.text();
  assert.match(body, /^#!\/bin\/sh/);
  assert.match(body, /关闭了自动发现已有项目/, "manual-install note when auto discovery is off");
  const download = await fetch(`${base}/install/${code}/worker`);
  assert.equal(download.status, 200);
  assert.match(await download.text(), /fake worker/, "one bundle for every platform");
  assert.match(body, /Node\.js 24/, "the script requires Node 24+ and runs the bundle with it");
  assert.match(body, /--use-system-ca/, "POSIX worker trusts OS system CAs");
  assert.match(body, /worker-journal\.db/, "POSIX reinstall clears stale journal");
  assert.match(body, /SUPERAGENT_SERVICE_MANAGED=1/, "services restart an updated Worker themselves");
  assert.equal((await fetch(`${base}/install/${"0".repeat(32)}`)).status, 404);

  // The token never appears before redeem; redeem is single-use.
  const redeemed = await fetch(`${base}/install/${code}/redeem`, { method: "POST" });
  assert.equal(redeemed.status, 200);
  const env = await redeemed.text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)?.[1];
  assert.ok(token, env);
  assert.match(env, new RegExp(`SUPERAGENT_WORKER_ID='${workerId}'`));
  assert.match(env, /SUPERAGENT_AUTO_PLUGINS=0/);
  assert.match(env, /SUPERAGENT_ALLOW_BRIEF=1/);
  assert.equal((await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${base}/install/${code}`)).status, 404, "consumed code no longer serves the script");

  // A wrong token is refused; the minted one registers.
  const intruder = connectWorker(base, workerId, "f".repeat(64));
  await intruder.closed;
  const worker = connectWorker(base, workerId, token);
  t.after(() => worker.ws.terminate());
  await until(() => worker.messages.some(message => message.type === "registered"), "registration");

  const catalog = await api("GET", "/console/catalog");
  const device = catalog.payload.devices.find(entry => entry.workerId === workerId);
  assert.equal(device.displayName, "家里的 MacBook");
  assert.deepEqual(device.options, { autoPlugins: false, allowProfile: false, allowBrief: true });
  assert.equal(device.profile, undefined, "no profile without consent");
  assert.equal(handle.store.getMeta(`worker.token.${workerId}`)?.includes(token), false, "only a hash is stored");

  // Notes: saved, shown in the catalog, cleared with an empty string.
  assert.equal((await api("POST", `/console/devices/${workerId}/note`, { note: "x".repeat(2000) })).status, 400);
  assert.equal((await api("POST", "/console/devices/nobody/note", { note: "hi" })).status, 404);
  const saved = await api("POST", `/console/devices/${workerId}/note`, { note: "  公司电脑，只做 A 项目  " });
  assert.deepEqual(saved.payload, { workerId, note: "公司电脑，只做 A 项目" });
  assert.equal((await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId).note, "公司电脑，只做 A 项目");
  await api("POST", `/console/devices/${workerId}/note`, { note: "" });
  assert.equal((await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId).note, undefined);
});

test("enrollment: Windows PowerShell script and JSON redeem work as a single-use flow", { timeout: 20000 }, async t => {
  const { base, api } = await center(t);
  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "办公室 PC", autoPlugins: true, allowProfile: false, allowBrief: true,
  });
  assert.equal(enrolled.status, 201);
  const { workerId, windowsCommand, agentPrompt } = enrolled.payload;
  assert.ok(windowsCommand, "enroll response includes windowsCommand");
  const code = /\/install\/([a-f0-9]{32})\/ps1'/.exec(windowsCommand)?.[1];
  assert.ok(code, `windowsCommand carries the code: ${windowsCommand}`);
  assert.ok(agentPrompt.includes(windowsCommand), "agentPrompt includes the Windows command");

  const ps1Res = await fetch(`${base}/install/${code}/ps1`);
  assert.equal(ps1Res.status, 200);
  const ps1 = await ps1Res.text();
  assert.match(ps1, /\$ErrorActionPreference = 'Stop'/);
  assert.match(ps1, /Node\.js 24/);
  assert.match(ps1, /--use-system-ca/, "Windows worker trusts system CAs");
  assert.match(ps1, /Add-Content/, "Windows worker log uses non-locking UTF-8 appends");
  assert.match(ps1, /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run/, "non-admin Run registry fallback");
  assert.match(ps1, /worker-journal\.db/, "Windows reinstall clears stale journal");
  assert.match(ps1, /redeem\?format=json/);
  assert.match(ps1, /\$code -eq 75/);
  assert.match(ps1, /Register-ScheduledTask/);
  assert.match(ps1, /LogonType Interactive/);
  assert.match(ps1, /launch\.vbs/);
  assert.match(ps1, /wscript\.exe/);
  assert.match(ps1, /WScript\.Shell/);

  const redeemed = await fetch(`${base}/install/${code}/redeem?format=json`, { method: "POST" });
  assert.equal(redeemed.status, 200);
  const creds = await redeemed.json();
  assert.equal(creds.workerId, workerId);
  assert.match(creds.workerToken, /^[a-f0-9]{64}$/);
  assert.equal(creds.autoPlugins, true);
  assert.equal(creds.allowBrief, true);
  assert.equal((await fetch(`${base}/install/${code}/ps1`)).status, 404, "consumed code no longer serves ps1");
  assert.equal((await fetch(`${base}/install/${code}/redeem?format=json`, { method: "POST" })).status, 404);
});

test("device deletion: removes enrolled device, revokes token, guards static and active devices", { timeout: 20000 }, async t => {
  const { base, api, handle } = await center(t);

  // Unknown device -> 404
  assert.equal((await api("DELETE", "/console/devices/nobody")).status, 404);
  assert.equal((await api("POST", "/console/devices/nobody/delete", {})).status, 404);

  // Active started dispatch -> 409
  const enrolledBusy = await api("POST", "/console/devices/enroll", {
    deviceName: "忙碌设备", autoPlugins: true, allowProfile: false, allowBrief: true,
  });
  const busyCreds = await (await fetch(`${base}${/(\/install\/[a-f0-9]{32})/.exec(enrolledBusy.payload.command)[1]}/redeem?format=json`, { method: "POST" })).json();
  const busyWs = connectWorker(base, busyCreds.workerId, busyCreds.workerToken);
  t.after(() => busyWs.ws.terminate());
  await until(() => busyWs.messages.some(message => message.type === "registered"), "busy worker registered");
  const task = handle.store.createTask("active task");
  const dispatch = handle.store.createDispatch({ taskId: task.taskId, workerId: busyCreds.workerId, pluginId: "claude-code", goal: "active task" });
  assert.ok(handle.store.reservePush(busyCreds.workerId, dispatch.dispatchId));
  assert.ok(handle.store.markStarted(busyCreds.workerId, { dispatchId: dispatch.dispatchId, bindingId: randomUUID(), harnessSessionRef: randomUUID() }).ok);
  assert.equal((await api("POST", `/console/devices/${busyCreds.workerId}/delete`, {})).status, 409);

  // Enrolled idle connected device -> deleted, disconnected, token revoked
  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "待删除笔记本", autoPlugins: true, allowProfile: false, allowBrief: true,
  });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const creds = await (await fetch(`${base}/install/${code}/redeem?format=json`, { method: "POST" })).json();
  const ws = connectWorker(base, creds.workerId, creds.workerToken);
  let closed = false;
  ws.ws.once("close", () => { closed = true; });
  await until(() => ws.messages.some(message => message.type === "registered"), "enrolled worker registered");
  handle.store.setDeviceNote(creds.workerId, "old note");

  const catalogBefore = await api("GET", "/console/catalog");
  assert.equal(catalogBefore.payload.devices.find(d => d.workerId === creds.workerId).removable, true);

  const deleted = await api("POST", `/console/devices/${creds.workerId}/delete`, {});
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.payload, { workerId: creds.workerId, deleted: true });
  await until(() => closed, "deleted worker socket closed");
  assert.equal((await api("GET", "/console/catalog")).payload.devices.some(d => d.workerId === creds.workerId), false);
  assert.equal(handle.store.getDeviceNote(creds.workerId), null);
  assert.equal(handle.store.getMeta(`worker.token.${creds.workerId}`), null);
  assert.equal(new DeviceRegistry(handle.store).verifyToken(creds.workerId, creds.workerToken), false);

  // Deleting again -> 404
  assert.equal((await api("DELETE", `/console/devices/${creds.workerId}`)).status, 404);
});

test("device deletion: rejects env-configured static worker", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-devices-static-"));
  const cliToken = randomUUID();
  const workerToken = randomUUID();
  withEnv(t, {
    SUPERAGENT_CLI_TOKEN: cliToken,
    SUPERAGENT_WORKER_ID: "local",
    SUPERAGENT_WORKER_TOKEN: workerToken,
    SUPERAGENT_WORKERS_JSON: undefined,
    SUPERAGENT_PI_PROVIDER: undefined,
    SUPERAGENT_PI_MODEL: undefined,
  });
  const handle = await startCenter({ host: "127.0.0.1", port: 0, stateDir: join(dir, "center") });
  t.after(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const staticWorker = connectWorker(base, "local", workerToken);
  t.after(() => staticWorker.ws.terminate());
  await until(() => staticWorker.messages.some(message => message.type === "registered"), "static worker registered");
  const catalog = await (await fetch(`${base}/console/catalog`, { headers: { authorization: `Bearer ${cliToken}` } })).json();
  assert.equal(catalog.devices.find(d => d.workerId === "local").removable, false);
  const delRes = await fetch(`${base}/console/devices/local`, { method: "DELETE", headers: { authorization: `Bearer ${cliToken}` } });
  assert.equal(delRes.status, 409);
});

const OUTLINE = (sessionId, extra = {}) => ({
  sessionId, updatedAt: "2026-12-01T10:00:00.000Z", sizeBytes: 100, aiTitle: null, firstPrompt: "", recentPrompts: [],
  compactSummary: null, userTurns: 3, fromCenter: false, ...extra,
});

/** A fake worker: answers context queries, folder listings and file reads of /tmp/project-a. */
function indexWorker(base, workerId, token, sessions, outlines, docs, capabilities = ["execute", "context", "session_sync", "index_read"]) {
  const reads = [];
  const files = { "/tmp/project-a/package.json": '{"name":"project-a","dependencies":{"express":"4"}}' };
  const worker = connectWorker(base, workerId, token, message => {
    const reply = body => worker.ws.send(JSON.stringify({ requestId: message.requestId, ...body }));
    if (message.type === "context_query") {
      reads.push(message.query.kind);
      const { query } = message;
      const body = query.kind === "list_sessions" ? { sessions }
        : query.kind === "session_outline" ? { outline: outlines[query.sessionId] }
        : query.kind === "project_docs" ? { docs }
        : { error: "unsupported" };
      reply({ type: "context_result", body });
    } else if (message.type === "fs_list") {
      reads.push("fs_list");
      reply({ type: "fs_result", listing: { path: message.path, truncated: false, entries: [
        { name: "package.json", path: "/tmp/project-a/package.json", kind: "file", size: 52 },
        { name: "src", path: "/tmp/project-a/src", kind: "dir" },
      ] } });
    } else if (message.type === "file_read") {
      reads.push(`file_read:${message.path}`);
      const text = files[message.path];
      if (text === undefined) return reply({ type: "file_error", status: 404, message: "not found" });
      reply({ type: "file_head", size: Buffer.byteLength(text), name: "package.json", mime: "application/json" });
      reply({ type: "file_chunk", seq: 0, data: Buffer.from(text).toString("base64") });
      reply({ type: "file_end" });
    }
  }, capabilities);
  return { ...worker, reads };
}

/** Calls one of the summary agent's tools and returns its parsed output (or the error text). */
async function callTool(input, name, params = {}) {
  const tool = input.tools.find(entry => entry.name === name);
  assert.ok(tool, `tool ${name} offered`);
  const result = await tool.execute("call", params);
  const text = result.content[0].text;
  if (result.isError) return { error: text };
  try { return JSON.parse(text); } catch { return text; }
}

test("enrollment with profile consent has an agent explore each project through read-only tools, without a task", { timeout: 20000 }, async t => {
  const runs = [];
  const headline = "project-a 是基于 TypeScript 的登录服务。";
  const fullSummary = [
    headline,
    "【模块分工】" + "登录模块处理登录后的回调和跳转。".repeat(20),
    "【近期进展】正在修复登录后总是跳回首页的问题。",
    "【工作约定】修改跳转逻辑时补充回归测试。",
  ].join("\n");
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const { base, api } = await center(t, { summaryAgent: async input => {
    const seen = {};
    runs.push({ input, seen });
    seen.overview = await callTool(input, "project_overview");
    seen.sessions = await callTool(input, "project_list_sessions");
    seen.outline = await callTool(input, "project_session_outline", { sessionId: seen.sessions[0].sessionId });
    seen.manifest = await callTool(input, "project_read_file", { path: "package.json" });
    seen.escape = await callTool(input, "project_read_file", { path: "../../etc/passwd" });
    seen.listEscape = await callTool(input, "project_list_dir", { path: "/etc" });
    await gate;
    seen.finish = await callTool(input, "project_finish", { summary: `  ${fullSummary}  ` });
    return "（最后一条回复，不会被采用）";
  } });
  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "office-linux", autoPlugins: true, allowProfile: true, allowBrief: false,
  });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1];
  const { workerId } = enrolled.payload;
  assert.match(workerId, /^office-linux-[0-9a-f]{8}$/);

  const [user, empty] = [randomUUID(), randomUUID()];
  const listed = [user, empty].map(sessionId => ({ sessionId, updatedAt: "2026-12-01T10:00:00.000Z", sizeBytes: 100, title: sessionId, resumable: true, pluginId: "claude-code" }));
  const outlines = {
    [user]: OUTLINE(user, { aiTitle: "修复登录跳转", firstPrompt: "登录后跳回首页了", recentPrompts: ["再加个测试"], compactSummary: "用户在 auth 模块里修 redirect" }),
    [empty]: OUTLINE(empty, { userTurns: 0 }),
  };
  const docs = { workspace: "/tmp/project-a", subdirs: ["web"], files: [
    { path: "README.md", bytes: 20, truncated: false, text: "# project-a 登录服务" },
    { path: "web/README.md", bytes: 4100, truncated: false, text: "a".repeat(4100) },
  ] };
  const worker = indexWorker(base, workerId, token, listed, outlines, docs);
  await until(() => runs.length === 1 && runs[0].seen.listEscape, "agent explored");
  const summaryOf = async () => {
    const device = (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId);
    assert.equal(device.profile, undefined, "the device itself has no summary");
    return device.plugins[0].contexts.find(context => context.path === "/tmp/project-a")?.summary;
  };
  assert.equal((await summaryOf()).state, "pending");
  const busy = await api("POST", `/console/devices/${workerId}/summaries/refresh`, { workspace: "/tmp/project-a" });
  assert.equal(busy.status, 409, "one build per project at a time");
  assert.equal((await api("POST", `/console/devices/${workerId}/summaries/refresh`, { workspace: "/elsewhere" })).status, 404);

  const { input, seen } = runs[0];
  assert.equal(input.systemPrompt, SUMMARY_SYSTEM_PROMPT);
  assert.ok(input.systemPrompt.includes(SUMMARY_SPEC));
  assert.equal(input.tools.find(t => t.name === "project_finish").parameters.properties.summary.maxLength, SUMMARY_MAX_CHARS);
  assert.ok(input.kickoff.includes(workerId));
  assert.ok(input.kickoff.includes("/tmp/project-a"));
  assert.ok(input.kickoff.includes("claude-code"));
  assert.deepEqual(input.tools.map(tool => tool.name).sort(), [
    "project_finish", "project_list_dir", "project_list_sessions", "project_overview",
    "project_read_file", "project_read_session", "project_search_files", "project_session_outline",
  ]);
  assert.deepEqual(seen.overview.entries, ["package.json", "src/"]);
  assert.equal(seen.overview.files[0].text, "# project-a 登录服务");
  assert.equal(seen.overview.files[1].truncated, true);
  assert.equal(seen.overview.files[1].text.length, 4000);
  assert.deepEqual(seen.sessions.map(entry => entry.sessionId), [user, empty]);
  assert.equal(seen.outline.aiTitle, "修复登录跳转");
  assert.match(seen.manifest.text, /express/);
  assert.match(seen.escape.error, /outside the project/);
  assert.match(seen.listEscape.error, /outside the project/);
  assert.ok(!worker.reads.some(read => read.includes("/etc")), "nothing outside the project reaches the device");

  release();
  const ready = await until(async () => {
    const summary = await summaryOf();
    return summary.state === "ready" && summary;
  }, "summary ready");
  assert.ok(fullSummary.length > 300);
  assert.equal(ready.text, fullSummary, "the full multi-line project_finish submission wins over the last reply");
  const history = await api("GET", "/console/history?limit=20");
  assert.ok(!history.payload.messages?.some(message => message.source === "system"), "nothing is posted to the main agent");

  // Re-registration does not build again.
  worker.ws.terminate();
  const again = connectWorker(base, workerId, token);
  t.after(() => again.ws.terminate());
  await until(() => again.messages.some(message => message.type === "registered"), "re-registration");
  await delay(100);
  assert.equal(runs.length, 1);
});

test("the summary agent skips dispatched sessions, honors its tool budget, and a failed build keeps the previous text", { timeout: 20000 }, async t => {
  const runs = [];
  let mode = "reply";
  const { base, api, handle } = await center(t, { summaryAgent: async input => {
    const seen = {};
    runs.push(seen);
    if (mode === "fail") throw new Error("gateway down");
    seen.overview = await callTool(input, "project_overview");
    seen.sessions = await callTool(input, "project_list_sessions");
    seen.outline = await callTool(input, "project_session_outline", { sessionId: seen.sessions[0]?.sessionId ?? randomUUID() });
    if (mode === "budget") {
      for (let i = 0; i < 40; i += 1) seen.last = await callTool(input, "project_list_dir", {});
      seen.done = true;
      return "预算用完后的回复";
    }
    return "  没收尾的摘要：没调用 project_finish，用最后的回复  ";
  } });
  const enrolled = await api("POST", "/console/devices/enroll", { deviceName: "plain-box", autoPlugins: true, allowProfile: true, allowBrief: false });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1];
  const { workerId } = enrolled.payload;
  const session = randomUUID();
  // The center started this session: a dispatch binding names it.
  handle.store.db.prepare("INSERT INTO tasks (task_id, text, status, created_at, updated_at) VALUES (?, ?, 'running', ?, ?)")
    .run("task-1", "x", new Date().toISOString(), new Date().toISOString());
  const dispatch = randomUUID();
  handle.store.db.prepare("INSERT INTO dispatches (dispatch_id, task_id, worker_id, plugin_id, goal, status, created_at) VALUES (?, 'task-1', ?, 'claude-code', 'x', 'done', ?)")
    .run(dispatch, workerId, new Date().toISOString());
  handle.store.db.prepare("INSERT INTO bindings (task_id, binding_id, dispatch_id, harness_session_ref, created_at) VALUES ('task-1', ?, ?, ?, ?)")
    .run(randomUUID(), dispatch, session, new Date().toISOString());
  const sessions = [{ sessionId: session, updatedAt: "2026-12-02T10:00:00.000Z", sizeBytes: 1, title: "派发的任务", resumable: true, pluginId: "claude-code" }];
  // A plugin without index_read: no description files or outlines.
  const worker = indexWorker(base, workerId, token, sessions, {}, null, ["execute", "context"]);
  t.after(() => worker.ws.terminate());
  const summaryOf = async () => (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId)
    ?.plugins[0].contexts?.[0]?.summary;
  await until(async () => (await summaryOf())?.state === "ready", "summary ready");
  assert.match(runs[0].overview.note, /cannot read description files/);
  assert.deepEqual(runs[0].sessions, [], "sessions the center started are left out");
  assert.ok(runs[0].outline.error, "no outlines without index_read");
  assert.ok(!worker.reads.includes("project_docs") && !worker.reads.includes("session_outline"), "only queries the plugin supports");
  assert.equal((await summaryOf()).text, "没收尾的摘要：没调用 project_finish，用最后的回复");

  mode = "budget";
  assert.equal((await api("POST", `/console/devices/${workerId}/summaries/refresh`, {})).status, 202);
  await until(() => runs[1]?.done, "budget run");
  assert.match(runs[1].last.error, /budget exhausted/);

  mode = "fail";
  await until(async () => (await summaryOf())?.state === "ready", "budget build settled");
  const refreshed = await api("POST", `/console/devices/${workerId}/summaries/refresh`, {});
  assert.equal(refreshed.status, 202);
  assert.equal(refreshed.payload.queued.length, 1);
  const failed = await until(async () => { const summary = await summaryOf(); return summary.state === "failed" && summary; }, "failed build");
  assert.equal(failed.text, "预算用完后的回复");
  assert.match(failed.error, /gateway down/);
});

test("project exploration resolves Windows paths on the worker and keeps reads in the declared project", async () => {
  const workspace = "C:\\Work\\app\\";
  const reads = [];
  const deps = {
    async listFiles(_worker, path, query) {
      reads.push(path);
      return { path, entries: query ? [{ name: "main.ts", path: "C:\\Work\\app\\src\\main.ts", kind: "file" }] : [], truncated: false };
    },
    async readFile(_worker, path) {
      reads.push(path);
      return { text: "main()", size: 6, truncated: false };
    },
  };
  assert.equal((await inspectListDir(deps, "win", workspace, "", 10)).path, ".");
  assert.equal((await inspectListDir(deps, "win", workspace, "src\\lib", 10)).path, "src/lib");
  const { matches } = await inspectSearchFiles(deps, "win", workspace, "main", 10);
  assert.deepEqual(matches, ["src/main.ts"]);
  assert.equal((await inspectReadFile(deps, "win", workspace, matches[0], 128)).text, "main()");
  for (const outside of ["..\\other", "../app-copy/file", "C:\\Work\\app2", "D:/Work/app/file", "\\\\other\\share\\file"]) {
    await assert.rejects(inspectReadFile(deps, "win", workspace, outside, 128), /outside the project/);
    await assert.rejects(inspectListDir(deps, "win", workspace, outside, 10), /outside the project/);
  }
  assert.deepEqual(reads, ["C:\\Work\\app", "C:\\Work\\app\\src\\lib", "C:\\Work\\app", "C:\\Work\\app\\src\\main.ts"]);
  const unc = workspaceRootHelpers("\\\\server\\share\\project");
  assert.equal(unc.inside("src/main.ts"), "\\\\server\\share\\project\\src\\main.ts");
  assert.equal(unc.inside("\\\\server\\other\\project\\src"), null);
});

test("project summaries reach the routing payloads progressively", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-profile-"));
  const store = new CenterStore(dir);
  try {
    const registry = new DeviceRegistry(store);
    store.upsertWorker({ protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: "box-1", hostname: "box", plugins: [{ id: "claude-code", capabilities: ["execute"], source: { kind: "local" }, contexts: [
      { kind: "workspace", path: "/srv/superagent", readable: true, resumable: true, writable: true },
      { kind: "workspace", path: "/srv/other", readable: true, resumable: true, writable: true },
    ] }] });
    registry.startSummary("box-1", "/srv/superagent", "b1");
    assert.equal(registry.projectSummary("box-1", "/srv/superagent").state, "pending");
    assert.equal(routingDevices(store, registry)[0].projects, undefined);
    registry.finishSummary("box-1", "/srv/superagent", "other-build", "ignored");
    assert.equal(registry.projectSummary("box-1", "/srv/superagent").state, "pending", "only the running build may finish it");
    registry.finishSummary("box-1", "/srv/superagent", "b1", "superagent 是跨设备调度系统，用 TypeScript 和 Node 24。用户最近在做项目摘要和文件预览，习惯先写测试再改代码，偏好中文沟通。");
    const summary = registry.projectSummary("box-1", "/srv/superagent");
    assert.equal(summary.state, "ready");
    assert.deepEqual([...registry.projectSummaries("box-1").keys()], ["/srv/superagent"]);
    // Only user instructions and device details accompany an event.
    registry.setNote("box-1", "晚上关机，不要派长任务");
    const [device] = routingDevices(store, registry);
    assert.equal(device.projects, undefined);
    const tool = projectsTool(store, registry);
    const search = params => JSON.parse(tool.execute("lookup", params).content[0].text);
    const preview = search({ keyword: "NODE" }).projects;
    assert.equal(preview.length, 1);
    assert.equal(preview[0].workspace, "/srv/superagent");
    assert.ok(preview[0].summary.length <= 60);
    assert.equal(device.note, "晚上关机，不要派长任务");
    assert.equal(device.summary, undefined, "no device-level summary");
    assert.equal(device.workspaceCount, 2);
    // Level two: full project summaries and plugin declarations on request.
    const detail = inspectDevice(store, registry, "box-1");
    assert.deepEqual(detail.projectSummaries, { "/srv/superagent": summary.text });
    assert.equal(detail.profile, undefined);
    assert.equal(detail.note, "晚上关机，不要派长任务");
    assert.equal(inspectDevice(store, registry, "missing"), null);
    const headline = "superagent 负责跨设备任务调度。";
    const body = headline + "\n【模块分工】" + "中心调度，设备执行。".repeat(45);
    registry.startSummary("box-1", "/srv/superagent", "b2");
    registry.finishSummary("box-1", "/srv/superagent", "b2", body);
    assert.equal(search({ keyword: "设备执行" }).projects[0].summary, headline);
    assert.equal(search({ workerId: "box-1", workspace: "/srv/superagent" }).summary, body);
    store.setProjectName("box-1", "/srv/other", "另一个项目");
    assert.equal(search({ keyword: "另一个" }).projects[0].workspace, "/srv/other");
    assert.equal(search({ keyword: "other" }).projects[0].summary, null);
    assert.equal(inspectDevice(store, registry, "box-1").projectSummaries["/srv/superagent"], body);
    const atLimit = "字".repeat(SUMMARY_MAX_CHARS - 1) + "📦";
    registry.startSummary("box-1", "/srv/superagent", "b3");
    registry.finishSummary("box-1", "/srv/superagent", "b3", atLimit + "多");
    assert.equal(registry.projectSummary("box-1", "/srv/superagent").text, atLimit);
    store.setPluginDisabled("box-1", "claude-code", true);
    assert.deepEqual(search({}).projects, []);
    assert.ok(search({ workerId: "box-1", workspace: "/srv/superagent" }).error);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install script quotes the origin and keeps the code out of shell expansion", () => {
  const script = installScript("https://center.example", "a".repeat(32), "dev", { autoPlugins: true, allowProfile: true, allowBrief: true });
  assert.match(script, /^CENTER='https:\/\/center\.example'$/m);
  assert.match(script, /^CODE='a{32}'$/m);
  assert.match(script, /SUPERAGENT_NO_SERVICE/);
});

test("agent install prompt asks the agent to read the script first and never leak the credential", () => {
  const prompt = installAgentPrompt("https://center.example", "b".repeat(32), "office", { autoPlugins: true, allowProfile: false, allowBrief: false });
  assert.match(prompt, /curl -fsSL 'https:\/\/center\.example\/install\/b{32}'$/m, "read step");
  assert.match(prompt, /curl -fsSL 'https:\/\/center\.example\/install\/b{32}' \| sh/, "install step");
  assert.match(prompt, /worker\.env/);
  assert.doesNotMatch(prompt, /SUPERAGENT_WORKSPACES/);

  const quoted = installAgentPrompt("https://a'b.example", "b".repeat(32), "office", { autoPlugins: true, allowProfile: false, allowBrief: false });
  assert.match(quoted, /curl -fsSL 'https:\/\/a'\\''b\.example\/install\/b{32}'$/m);
  assert.match(quoted, /curl -fsSL 'https:\/\/a'\\''b\.example\/install\/b{32}' \| sh/);
});

test("installScript q() escapes single quotes cleanly in /bin/sh and expands $SA_HOME in manualNote", () => {
  const script = installScript("https://center.example", "a".repeat(32), "dev", {
    autoPlugins: false, allowProfile: false, allowBrief: false,
  });
  assert.match(script, /\$SA_HOME\/worker\.env/);
  assert.doesNotMatch(script, /\\\$SA_HOME\/worker\.env/);

  const qLine = script.split("\n").find(line => line.startsWith("q() "));
  assert.ok(qLine, "q() helper is defined");
  for (const sample of ["a'b", "it's 'quoted'", "a b $(echo bad)", "plain/path"]) {
    const out = execFileSync("/bin/sh", [
      "-c",
      `${qLine}\nVAL=$(q "$1")\neval "OUT=$VAL"\nprintf '%s' "$OUT"`,
      "_",
      sample,
    ], { encoding: "utf8" });
    assert.equal(out, sample);
  }
});

test("publicOrigin validates Host and only trusts x-forwarded-* when SUPERAGENT_TRUST_PROXY is enabled", t => {
  withEnv(t, { SUPERAGENT_PUBLIC_URL: undefined, SUPERAGENT_TRUST_PROXY: undefined });
  assert.equal(
    publicOrigin({ headers: { host: "center.local:8787", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" }, socket: {} }),
    "http://center.local:8787",
  );
  assert.equal(
    publicOrigin({ headers: { host: "evil.com' | id #" }, socket: {} }),
    "http://127.0.0.1",
  );
  assert.equal(
    publicOrigin({ headers: { host: "center.local:99999" }, socket: {} }),
    "http://127.0.0.1",
  );

  process.env.SUPERAGENT_TRUST_PROXY = "1";
  assert.equal(
    publicOrigin({ headers: { host: "127.0.0.1:8787", "x-forwarded-host": "proxy.example:8443", "x-forwarded-proto": "https" }, socket: {} }),
    "https://proxy.example:8443",
  );
  assert.equal(
    publicOrigin({ headers: { host: "center.local:8787", "x-forwarded-host": "bad host" }, socket: {} }),
    "http://center.local:8787",
  );

  process.env.SUPERAGENT_PUBLIC_URL = "https://center.example/sub/";
  assert.equal(publicOrigin({ headers: { host: "ignored.local" }, socket: {} }), "https://center.example/sub");
  process.env.SUPERAGENT_PUBLIC_URL = "https://center.example/it's-escaped";
  assert.equal(publicOrigin({ headers: {}, socket: {} }), "https://center.example/it's-escaped");
});

test("interrupted project summary builds fail and keep the previous text", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-summary-stuck-"));
  const store = new CenterStore(dir);
  try {
    const registry = new DeviceRegistry(store);
    store.upsertWorker({ protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: "box-2", hostname: "box", plugins: [{ id: "claude-code", capabilities: ["execute"], source: { kind: "local" } }] });
    registry.startSummary("box-2", "/a", "b1");
    registry.finishSummary("box-2", "/a", "b1", "旧摘要");

    // A center restart loses the running summary build.
    registry.startSummary("box-2", "/a", "b2");
    registry.failInterruptedBuilds();
    const restarted = registry.projectSummary("box-2", "/a");
    assert.deepEqual([restarted.state, restarted.text], ["failed", "旧摘要"]);
    registry.finishSummary("box-2", "/a", "b2", "太迟了");
    assert.equal(registry.projectSummary("box-2", "/a").text, "旧摘要", "a lost build cannot land later");

    // Past the deadline, or a pending state left by a stale build.
    store.upsertProjectSummary("box-2", "/a", {
      state: "pending", text: "旧摘要", buildId: "b3",
      updatedAt: new Date(Date.now() - PROFILE_PENDING_TTL_MS - 1000).toISOString(),
    });
    assert.equal(registry.projectSummary("box-2", "/a").state, "failed");
    store.upsertProjectSummary("box-2", "/a", {
      state: "pending", text: "旧摘要", updatedAt: new Date().toISOString(),
    });
    assert.deepEqual([registry.projectSummary("box-2", "/a").state, registry.projectSummary("box-2", "/a").text], ["failed", "旧摘要"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session_brief is rejected before saving when allowBrief is false", { timeout: 20000 }, async t => {
  const { base, api, handle } = await center(t);
  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "no-brief-box", autoPlugins: true, allowProfile: false, allowBrief: false,
  });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1];
  const { workerId } = enrolled.payload;

  const worker = connectWorker(base, workerId, token);
  t.after(() => worker.ws.terminate());
  await until(() => worker.messages.some(message => message.type === "registered"), "registration");

  const { taskId } = handle.store.createTask("禁止简报的任务");
  const { dispatchId } = handle.store.createDispatch({ taskId, workerId, goal: "work", pluginId: "claude-code" });
  assert.ok(handle.store.reservePush(workerId, dispatchId));
  const bindingId = randomUUID();
  const harnessSessionRef = randomUUID();
  assert.ok(handle.store.markStarted(workerId, { dispatchId, bindingId, harnessSessionRef }).ok);

  const eventId = randomUUID();
  const reportId = randomUUID();
  worker.ws.send(JSON.stringify({
    type: "report",
    eventId,
    body: { bindingId, harnessSessionRef, reportId, kind: "session_brief", body: { text: "未授权简报" } },
  }));

  const errorFrame = await until(
    () => worker.messages.find(message => message.eventId === eventId),
    "error response for disabled session_brief",
  );
  assert.equal(errorFrame.type, "error");
  assert.match(errorFrame.message, /session briefs are disabled/);
  assert.equal(handle.store.reportsForTask(taskId).length, 0, "rejected brief must not be persisted");
});

async function enrollAndRedeem(base, api, deviceName) {
  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName, autoPlugins: true, allowProfile: false, allowBrief: true,
  });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  return { workerId: enrolled.payload.workerId, token: /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1] };
}

test("worker update: check, auto-check setting, release download and the update request", { timeout: 20000 }, async t => {
  const { base, api, release, bundle } = await center(t);
  const { workerId, token } = await enrollAndRedeem(base, api, "update-box");
  const runtime = { version: "0.0.1", build: "a".repeat(64), node: "24.1.0", platform: "darwin", arch: "arm64", updatable: true };
  let answer = { ok: true };
  const updates = [];
  const worker = connectWorker(base, workerId, token, message => {
    if (message.type !== "worker_update") return;
    updates.push(message.release);
    worker.ws.send(JSON.stringify({ type: "worker_update_result", requestId: message.requestId, body: answer }));
  }, ["execute", "context"], runtime);
  t.after(() => worker.ws.terminate());
  await until(() => worker.messages.some(message => message.type === "registered"), "registration");

  const device = async () => (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId);
  let state = (await device()).update;
  assert.deepEqual(state.current, runtime, "the runtime from the registration");
  assert.deepEqual(state.latest, { version: "9.9.9", sha256: release.sha256 });
  assert.equal(state.autoCheck, true, "auto check is on by default");
  assert.equal(state.available, true);

  // With auto check off, availability is only what the last manual check found.
  const off = await api("POST", `/console/devices/${workerId}/worker/settings`, { autoCheck: false });
  assert.equal(off.status, 200);
  assert.equal(off.payload.available, null);
  assert.equal((await api("POST", `/console/devices/${workerId}/worker/settings`, { autoCheck: "no" })).status, 400);
  const checked = await api("POST", `/console/devices/${workerId}/worker/check`);
  assert.equal(checked.status, 200);
  assert.equal(checked.payload.available, true);
  assert.ok(checked.payload.checkedAt);
  state = (await device()).update;
  assert.equal(state.autoCheck, false);
  assert.equal(state.available, true);
  assert.equal((await api("POST", "/console/devices/nobody/worker/check")).status, 404);

  // The release download takes the Worker's own credentials.
  assert.equal((await fetch(`${base}/worker/release`)).status, 401);
  assert.equal((await fetch(`${base}/worker/release`, {
    headers: { authorization: `Bearer ${"f".repeat(64)}`, "x-superagent-worker-id": workerId },
  })).status, 401);
  const download = await fetch(`${base}/worker/release`, {
    headers: { authorization: `Bearer ${token}`, "x-superagent-worker-id": workerId },
  });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bundle);

  // The update request names the release; the Worker's answer is relayed.
  const updated = await api("POST", `/console/devices/${workerId}/worker/update`);
  assert.equal(updated.status, 200, updated.text);
  assert.deepEqual(updated.payload, { workerId, version: "9.9.9", restarting: true });
  assert.deepEqual(updates, [release]);
  answer = { ok: false, error: "worker is running 1 dispatch(es); update when it is idle" };
  const refused = await api("POST", `/console/devices/${workerId}/worker/update`);
  assert.equal(refused.status, 502);
  assert.match(refused.payload.error, /update when it is idle/);
});

test("worker update is refused for Workers that cannot update and when no release is built", { timeout: 20000 }, async t => {
  const { base, api } = await center(t);
  const { workerId, token } = await enrollAndRedeem(base, api, "source-box");
  const runtime = { ...TEST_RUNTIME, version: "dev", reason: "runs from a source checkout; update it with git and rebuild" };
  const worker = connectWorker(base, workerId, token, () => {}, ["execute", "context"], runtime);
  await until(() => worker.messages.some(message => message.type === "registered"), "registration");
  const state = (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId).update;
  assert.equal(state.available, null, "an unknown build is not compared");
  const refused = await api("POST", `/console/devices/${workerId}/worker/update`);
  assert.equal(refused.status, 409);
  assert.match(refused.payload.error, /source checkout/);
  worker.ws.terminate();
  await worker.closed;
  await until(async () => (await api("POST", `/console/devices/${workerId}/worker/update`)).status === 503, "offline refusal");

  const bare = await center(t, { release: false });
  const enrolled = await bare.api("POST", "/console/devices/enroll", { deviceName: "x", autoPlugins: true, allowProfile: false, allowBrief: true });
  assert.equal(enrolled.payload.release, null);
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  assert.equal((await fetch(`${bare.base}/install/${code}/worker`)).status, 404);
});

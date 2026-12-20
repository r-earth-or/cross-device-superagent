import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CenterStore } from "../dist/center/store.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";
import { handleContextQuery } from "../dist/worker/context-sessions.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
// The Codex plugin package ships a stand-in Codex CLI for its own tests.
const fakeCodex = fileURLToPath(new URL("../node_modules/@cross-device-superagent/codex-worker-context/test/fake-codex.mjs", import.meta.url));
const workerId = "codex-worker";
const token = "codex-token";
const THREAD = "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
const brief = { operation: "execute", scope: "the workspace", completion: "answered", evidence: "real output" };

async function until(check, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

for (const existing of [false, true]) test(existing
  ? "a Codex-only worker appends to a native thread before and after CDS binds it"
  : "a Codex-only worker dispatches through the codex plugin and records the thread Codex assigned", async t => {
  const directory = mkdtempSync("/tmp/sa-codex-");
  const workspace = path.join(realpathSync(directory), "workspace");
  mkdirSync(workspace);
  const codex = path.join(directory, "codex");
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${fakeCodex}" "$@"\n`, { mode: 0o755 });
  const log = path.join(directory, "codex.ndjson");
  const data = path.join(directory, "codex.json");
  writeFileSync(data, JSON.stringify({ threads: existing ? [{
    id: THREAD, cwd: workspace, source: "cli", status: { type: "idle" },
    preview: "A locally created thread", updatedAt: Date.now() / 1000, path: null,
  }] : [] }));
  const store = new CenterStore(path.join(directory, "center"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, candidate) => id === workerId && candidate === token,
    onResult: () => {},
    onReport: () => {},
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let stderr = "";
  const child = spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env, SUPERAGENT_WS_URL: `ws://127.0.0.1:${server.address().port}/worker/ws`, SUPERAGENT_WORKER_ID: workerId,
      SUPERAGENT_WORKER_TOKEN: token, SUPERAGENT_WORKSPACE: workspace, SUPERAGENT_STATE_DIR: path.join(directory, "state"),
      SUPERAGENT_PLUGINS: "codex", SUPERAGENT_PLUGIN_PATHS: new URL("../node_modules/@cross-device-superagent/codex-worker-context", import.meta.url).pathname, SUPERAGENT_CODEX_BIN: codex, FAKE_CODEX_LOG: log, FAKE_CODEX_DATA: data,
      FAKE_CODEX_SETTINGS: JSON.stringify({ sandbox: { type: "readOnly" }, approvalPolicy: "on-request", approvalsReviewer: "user" }),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await until(() => transport.online(workerId) || child.exitCode !== null, "registration");
  assert.equal(child.exitCode, null, stderr);
  const [plugin] = store.getWorker(workerId).plugins;
  assert.equal(plugin.id, "codex");
  assert.equal(plugin.harness.name, "codex");
  assert.match(plugin.appearance.color, /^#[0-9a-fA-F]{6}$/, "the plugin declares a valid hex accent color");
  assert.match(plugin.appearance.icon, /^data:image\/svg\+xml;base64,/);

  const task = store.createTask("fix the build");
  const first = store.createDispatch({
    taskId: task.taskId, workerId, pluginId: "codex", goal: "fix the build",
    ...(existing ? { nativeSessionId: THREAD, brief: { ...brief, workspace, operation: "reply" } } : { brief }),
  });
  assert.equal(first.ok, true, first.error);
  transport.notify(workerId);
  await until(() => store.getDispatch(first.dispatchId).status === "completed", "first dispatch");
  const [binding] = store.bindingsForTask(task.taskId);
  assert.equal(binding.harnessSessionRef, THREAD, "the started message carries the thread Codex assigned");

  const followUp = store.createTask("continue");
  const second = store.createDispatch({ taskId: followUp.taskId, workerId, pluginId: "codex", goal: "continue", brief: { ...brief, operation: "reply" }, resumeBindingId: binding.bindingId });
  assert.equal(second.ok, true, second.error);
  transport.notify(workerId);
  await until(() => store.getDispatch(second.dispatchId).status === "completed", "resumed dispatch");
  const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.method);
  assert.deepEqual(
    entries.map(entry => entry.method),
    existing
      ? ["thread/resume", "turn/start", "thread/unsubscribe", "thread/resume", "turn/start", "thread/unsubscribe"]
      : ["config/read", "thread/start", "turn/start", "thread/unsubscribe", "thread/resume", "turn/start", "thread/unsubscribe"],
  );
  if (existing) {
    assert.equal(entries[0].resumed.threadId, THREAD);
    assert.match(entries[1].params.input[0].text, /fix the build/);
  }
  const resumeIndex = existing ? 3 : 4;
  const secondResume = entries[resumeIndex].resumed;
  assert.equal(secondResume.threadId, THREAD);
  assert.equal(secondResume.sandbox, undefined, "resumed app-server thread preserves its saved sandbox instead of overriding");
  assert.equal(secondResume.approvalPolicy, undefined);
  assert.equal(secondResume.approvalsReviewer, undefined);
  assert.equal(entries[resumeIndex + 1].params.threadId, THREAD);
  assert.equal(store.bindingsForTask(followUp.taskId)[0].harnessSessionRef, THREAD);
});

test("context queries span every plugin and route reads to the owner", async () => {
  const workspace = "/w";
  const session = (sessionId, updatedAt) => ({ sessionId, updatedAt, sizeBytes: 1, title: `t ${sessionId.slice(0, 4)}`, resumable: true });
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
  const reader = (format, owned) => ({
    list: async () => [session(owned, format === "codex-thread-items" ? "2026-12-07T10:00:00Z" : "2026-12-06T10:00:00Z")],
    read: async (_ws, id) => {
      if (id !== owned) throw new Error(`no ${format} session ${id}`);
      return { sessionId: id, workspace, excerpt: format, truncated: false, totalBytes: 1, servedBytes: 1, offsetBytes: 0, nextOffsetBytes: 1, sourceFormat: format, fetchedAt: "now" };
    },
  });
  const options = {
    authorizedWorkspaces: [workspace],
    plugins: [
      { id: "claude-code", sessions: reader("claude-code-jsonl", A) },
      { id: "codex", sessions: { ...reader("codex-thread-items", B), list: async () => { throw new Error("app-server down"); } } },
    ],
  };
  const degraded = await handleContextQuery({ kind: "list_sessions", workspace }, options);
  assert.deepEqual(degraded.sessions.map(entry => entry.pluginId), ["claude-code"], "one failing harness does not hide the others");
  options.plugins[1].sessions = reader("codex-thread-items", B);
  const listed = await handleContextQuery({ kind: "list_sessions", workspace }, options);
  assert.deepEqual(listed.sessions.map(entry => [entry.pluginId, entry.sessionId]), [["codex", B], ["claude-code", A]]);
  assert.equal((await handleContextQuery({ kind: "read_session", workspace, sessionId: B }, options)).sourceFormat, "codex-thread-items");
  assert.equal((await handleContextQuery({ kind: "read_session", workspace, sessionId: A, pluginId: "claude-code" }, options)).excerpt, "claude-code-jsonl");
  assert.match((await handleContextQuery({ kind: "read_session", workspace, sessionId: B, pluginId: "claude-code" }, options)).error, /no claude-code-jsonl session/);
  assert.match((await handleContextQuery({ kind: "read_session", workspace, sessionId: B, pluginId: "pi" }, options)).error, /plugin pi is not available/);
});

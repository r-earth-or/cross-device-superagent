import WebSocket from "ws";
import { Coordination } from "../dist/center/coordination.js";
import { beginGraph } from "../dist/center/coordination/intake.js";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCenter } from "../dist/center/index.js";

test("the CLI and the registered Worker have different authority on the actual HTTP service", async t => {
  const dir = mkdtempSync(join(tmpdir(), "m1-http-"));
  const agentDir = join(dir, "pi");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { localtest: {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
    models: [{ id: "unused", name: "Unused in transport test" }],
  } } }));
  const env = {
    SUPERAGENT_CLI_TOKEN: randomUUID(), SUPERAGENT_WORKER_TOKEN: randomUUID(),
    SUPERAGENT_WORKER_ID: "desk", SUPERAGENT_WORKERS_JSON: JSON.stringify({ laptop: randomUUID() }), SUPERAGENT_PI_PROVIDER: "localtest",
    SUPERAGENT_PI_MODEL: "unused", PI_CODING_AGENT_DIR: agentDir,
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let center;
  t.after(async () => {
    if (center) await center.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir });
  const request = (path, token, body) => fetch(`http://127.0.0.1:${center.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const worker = { workerId: "desk", protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, hostname: "desktop",
    plugins: [{ id: "claude-code", capabilities: ["start", "report"], source: { kind: "local" } }] };
  const denied = response => assert.ok([401, 403].includes(response.status));
  const postRaw = body => fetch(`http://127.0.0.1:${center.port}/tasks`, {
    method: "POST",
    headers: { authorization: "Bearer " + env.SUPERAGENT_CLI_TOKEN, "content-type": "application/json" },
    body,
  });
  assert.equal((await postRaw("{")).status, 400);
  assert.equal((await postRaw(" ".repeat(128 * 1024 + 1))).status, 413);
  const handshake = (id, token) => new WebSocket(`ws://127.0.0.1:${center.port}/worker/ws`, {
    headers: { authorization: "Bearer " + token, "x-superagent-worker-id": id },
  });
  const refusedSocket = async (id, token) => {
    const ws = handshake(id, token);
    const [error] = await once(ws, "error");
    assert.match(error.message, /401/);
  };
  await refusedSocket("desk", env.SUPERAGENT_CLI_TOKEN);
  await refusedSocket("laptop", env.SUPERAGENT_WORKER_TOKEN);
  await refusedSocket("desk", JSON.parse(env.SUPERAGENT_WORKERS_JSON).laptop);
  denied(await request("/tasks", env.SUPERAGENT_WORKER_TOKEN, { text: "只读检查" }));
  assert.equal((await request("/workers/desk/claim", env.SUPERAGENT_WORKER_TOKEN, {})).status, 410);
  const ws = handshake("desk", env.SUPERAGENT_WORKER_TOKEN);
  await once(ws, "open");
  const registered = once(ws, "message");
  ws.send(JSON.stringify({ type: "register", body: worker }));
  assert.equal(JSON.parse((await registered)[0]).type, "registered");
  const registry = await (await request("/workers", env.SUPERAGENT_CLI_TOKEN)).json();
  assert.equal(registry[0].workerId, "desk");
  assert.equal(registry[0].online, true);
  const task = center.store.createTask("确认测试范围");
  const graph = new Coordination(center.store);
  beginGraph(center.store, task.taskId, {});
  graph.apply(task.taskId, "submit", { waiting: { question: "要跑哪套测试？" } });
  const status = await (await request(`/tasks/${task.taskId}`, env.SUPERAGENT_CLI_TOKEN)).json();
  assert.equal(status.coordination.waiting.question, "要跑哪套测试？");
  const replyPath = `/tasks/${task.taskId}/reply`;
  const answer = { text: "  只跑本机用例。", requestId: randomUUID() };
  denied(await request(replyPath, env.SUPERAGENT_WORKER_TOKEN, answer));
  assert.equal((await request(replyPath, env.SUPERAGENT_CLI_TOKEN, { ...answer, requestId: "invalid" })).status, 400);
  assert.equal((await request(replyPath, env.SUPERAGENT_CLI_TOKEN, answer)).status, 202);
  assert.equal((await request(replyPath, env.SUPERAGENT_CLI_TOKEN, answer)).status, 202);
  assert.equal((await request(replyPath, env.SUPERAGENT_CLI_TOKEN, { ...answer, text: "changed" })).status, 409);
  assert.equal(graph.snapshot(task.taskId).events.find(e => e.kind === "user_reply").body.text, answer.text);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await center.close();
  center = undefined;
  process.env.SUPERAGENT_WORKER_TOKEN = env.SUPERAGENT_CLI_TOKEN;
  await assert.rejects(startCenter({ host: "127.0.0.1", port: 0, stateDir: dir }), /separate bearer token/);
});

test("a native CLI failure reaches the worker log and returns a generic result to the center",
  { skip: process.platform === "win32", timeout: 15000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "m1-run-"));
    const workerId = "desk";
    const token = randomUUID();
    const previousId = process.env.SUPERAGENT_WORKER_ID;
    const previousToken = process.env.SUPERAGENT_WORKER_TOKEN;
    process.env.SUPERAGENT_WORKER_ID = workerId;
    process.env.SUPERAGENT_WORKER_TOKEN = token;
    t.after(() => {
      if (previousId === undefined) delete process.env.SUPERAGENT_WORKER_ID;
      else process.env.SUPERAGENT_WORKER_ID = previousId;
      if (previousToken === undefined) delete process.env.SUPERAGENT_WORKER_TOKEN;
      else process.env.SUPERAGENT_WORKER_TOKEN = previousToken;
      rmSync(dir, { recursive: true, force: true });
    });
    const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: join(dir, "center") });
    try {
      writeFileSync(join(dir, "README.md"), "Read-only fixture");
      const command = join(dir, "claude-fixture");
      writeFixture(command);
      const worker = spawn(process.execPath, [fileURLToPath(new URL("../dist/worker/index.js", import.meta.url)), "run"], {
        env: { ...process.env, SUPERAGENT_WORKSPACE: dir, SUPERAGENT_STATE_DIR: join(dir, "w"),
          SUPERAGENT_URL: `http://127.0.0.1:${center.port}`, SUPERAGENT_PLUGINS: "claude-code", SUPERAGENT_PLUGIN_PATHS: new URL("../node_modules/@cross-device-superagent/claude-code-worker-context", import.meta.url).pathname, SUPERAGENT_CLAUDE_BIN: command, SUPERAGENT_CLAUDE_MODE: "print" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      const closed = once(worker, "close");
      let log = "";
      worker.stderr.setEncoding("utf8").on("data", chunk => { log += chunk; });
      try {
        const readyBy = Date.now() + 5000;
        while (!center.store.getWorker(workerId)?.online && Date.now() < readyBy) await delay(25);
        assert.ok(center.store.getWorker(workerId)?.online, "native Worker registered");
        const task = center.store.createTask("check the directory");
        const graph = new Coordination(center.store);
        beginGraph(center.store, task.taskId, {});
        graph.apply(task.taskId, "submit", { steps: [{ id: "read", workerId, pluginId: "claude-code", goal: task.text, dependsOn: [],
          brief: { operation: "review", scope: "README", completion: "return result", evidence: "local marker" } }] });
        center.pi.workerOnline();
        const child = graph.snapshot(task.taskId).steps[0].childId;
        const deadline = Date.now() + 5000;
        while (center.store.getTask(child).status !== "failed" && Date.now() < deadline) {
          await delay(25);
        }
        assert.equal(center.store.getTask(child).summary, "claude run failed");
        assert.equal(center.store.bindingsForTask(child).length, 1);
        assert.match(log, /provider unavailable/);
        assert.ok(!log.includes("fake-provider-credential"));
      } finally {
        worker.kill();
        await closed;
      }
    } finally {
      await center.close();
    }
  });

function writeFixture(command) {
  writeFileSync(command, `#!/usr/bin/env node
const session_id = process.argv[process.argv.indexOf("--session-id") + 1];
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({type: "system", subtype: "init", session_id, permissionMode: "auto", tools: process.argv[process.argv.indexOf("--tools") + 1].split(","), mcp_servers: []}));
  console.error("provider unavailable: Bearer fake-provider-credential");
  console.log(JSON.stringify({type: "result", is_error: true, session_id}));
});
`, { mode: 0o700 });
}

test("shutdown drains Pi initialization before closing SQLite", async t => {
  const dir = mkdtempSync(join(tmpdir(), "m1-early-close-"));
  const agentDir = join(dir, "pi");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { shutdown: {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "unused",
    models: [{ id: "fixture", name: "Lifecycle fixture" }],
  } } }));
  const config = { SUPERAGENT_PI_PROVIDER: "shutdown", SUPERAGENT_PI_MODEL: "fixture", PI_CODING_AGENT_DIR: agentDir };
  const saved = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir });
  const initialization = center.pi.init();
  let closed = false;
  let accessesAfterClose = 0;
  const getMeta = center.store.getMeta.bind(center.store);
  center.store.getMeta = key => {
    if (closed) accessesAfterClose++;
    return getMeta(key);
  };
  const close = center.store.close.bind(center.store);
  center.store.close = () => { closed = true; close(); };
  await Promise.all([center.close(), center.close(), initialization]);
  assert.ok(closed);
  assert.equal(center.pi.ready, false);
  assert.equal(accessesAfterClose, 0);
});

test("a stale heartbeat across a center restart leaves in-flight work available for WS reconciliation",
  { timeout: 8000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "m1-restart-grace-"));
    const workerId = "restart-desk";
    const token = randomUUID();
    const environment = {
      SUPERAGENT_WORKER_ID: workerId, SUPERAGENT_WORKER_TOKEN: token, SUPERAGENT_WORKERS_JSON: "{}",
      SUPERAGENT_PI_PROVIDER: "", SUPERAGENT_PI_MODEL: "",
    };
    const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    const boot = () => startCenter({ stateDir: dir, host: "127.0.0.1", port: 0 });
    let center;
    t.after(async () => {
      await center?.close();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const registration = {
      workerId, protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, hostname: "restart fixture", journalEpoch: randomUUID(),
      plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }],
    };
    async function connect() {
      const ws = new WebSocket(`ws://127.0.0.1:${center.port}/worker/ws`, {
        headers: { Authorization: `Bearer ${token}`, "x-superagent-worker-id": workerId },
      });
      const frames = on(ws, "message");
      // Session sync config follows every registration; this test is not about it.
      const receive = async () => {
        for (;;) {
          const message = JSON.parse((await frames.next()).value[0].toString());
          if (message.type !== "session_sync_config") return message;
        }
      };
      const send = event => ws.send(JSON.stringify(event));
      await once(ws, "open");
      send({ type: "register", body: registration });
      assert.equal((await receive()).type, "registered");
      return { send, receive, frames };
    }

    center = await boot();
    const before = await connect();
    const { taskId } = center.store.createTask("inspect the workspace");
    const coordination = new Coordination(center.store);
    beginGraph(center.store, taskId, {});
    coordination.apply(taskId, "submit", { steps: [{
      id: "read", workerId, pluginId: "claude-code", goal: "inspect README", dependsOn: [],
      brief: { operation: "review", scope: "README", completion: "Read the file", evidence: "A quote" },
    }] });
    center.pi.workerOnline();
    const push = await before.receive();
    assert.equal(push.type, "dispatch");
    const { dispatchId } = push.body;
    const native = { dispatchId, bindingId: randomUUID(), harnessSessionRef: randomUUID() };
    before.send({ type: "ack", body: { dispatchId } });
    before.send({ type: "started", body: native });
    before.send({ type: "report", eventId: randomUUID(), body: {
      bindingId: native.bindingId, harnessSessionRef: native.harnessSessionRef, reportId: randomUUID(),
      kind: "progress", body: { text: "Native execution is still live" },
    } });
    assert.equal((await before.receive()).type, "report_receipt");
    assert.equal(center.store.getDispatch(dispatchId).status, "started");
    await before.frames.return();
    await center.close();

    const lastSeen = new Date(Date.now() - 120_000).toISOString();
    const db = new DatabaseSync(join(dir, "center.db"));
    db.prepare("UPDATE workers SET last_seen_at = ? WHERE worker_id = ?").run(lastSeen, workerId);
    db.close();
    center = await boot();
    assert.equal(center.store.getWorker(workerId).lastSeenAt, lastSeen);
    assert.equal(center.store.getDispatch(dispatchId).status, "started");
    assert.ok(center.pi.snapshot(taskId).events.every(event => event.kind !== "execution_unknown"));

    const after = await connect();
    assert.deepEqual(await after.receive(), { ...push, replay: true });
    after.send({ type: "started", body: native });
    after.send({ type: "result", body: { dispatchId, status: "completed", summary: "Original receipt replayed" } });
    assert.deepEqual(await after.receive(), { type: "settled", dispatchId });
    await after.frames.return();
    assert.equal(center.store.getDispatch(dispatchId).status, "completed");
    const graph = center.pi.snapshot(taskId);
    assert.ok(graph.events.every(event => event.kind !== "execution_unknown"));
    assert.deepEqual(graph.steps.map(step => step.dispatchId), [dispatchId]);
    assert.equal(graph.steps[0].bindings[0].bindingId, native.bindingId);
  });

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { startCenter } from "../dist/center/index.js";
import { CenterStore } from "../dist/center/store.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const PLUGIN_ID = "mock-lease";

async function until(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** Write a minimal local Worker plugin that exercises onProgress, onRuntimeMeta, steer, detachSignal, and reattach. */
function writeMockPlugin(rootDir) {
  const pluginDir = path.join(rootDir, "mock-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({
    name: "@test/mock-lease",
    version: "0.1.0",
    type: "module",
    superagent: { apiVersion: 1, id: PLUGIN_ID, entry: "./index.mjs" },
  }));
  writeFileSync(path.join(pluginDir, "index.mjs"), `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export function createWorkerPlugin(host) {
  if (host.apiVersion !== 1) throw new Error("bad apiVersion");
  return {
    id: "${PLUGIN_ID}",
    harness: "mock-harness",
    capabilities: ["execute", "review", "test", "reply", "resume", "report"],
    sessions: {
      list: async () => [],
      read: async (_ws, sessionId) => ({
        sessionId, workspace: process.cwd(), excerpt: "", truncated: false,
        totalBytes: 0, servedBytes: 0, offsetBytes: 0, nextOffsetBytes: 0,
        sourceFormat: "mock", fetchedAt: new Date().toISOString(),
      }),
    },
    discoverWorkspaces: async () => [],
    async run(_action, input) {
      const modeFile = process.env.MOCK_MODE_FILE;
      const mode = modeFile && existsSync(modeFile)
        ? JSON.parse(readFileSync(modeFile, "utf8"))
        : { kind: process.env.MOCK_MODE || "short" };
      const nativeId = mode.sessionId || input.harnessSessionRef;
      input.onNativeStarted(nativeId);
      input.onActivity?.("event");

      if (mode.kind === "progress") {
        input.onActiveTool?.("Bash");
        input.onProgress?.({ kind: "tools", text: "Bash" });
        input.onProgress?.({ kind: "tools", text: "Bash" });
        for (let i = 1; i <= 5; i++) {
          input.onProgress?.({ kind: "commentary", text: "step commentary " + i });
        }
        await delay(80);
        input.onActiveTool?.(null);
        input.onActivity?.("result");
        return { summary: "progress recorded" };
      }

      if (mode.kind === "short") {
        await delay(25);
        return { summary: "short done" };
      }

      if (mode.kind === "lease-abort") {
        await new Promise(resolve => {
          if (input.signal.aborted) {
            if (mode.markerFile) writeFileSync(mode.markerFile, JSON.stringify({ aborted: true }));
            return resolve();
          }
          input.signal.addEventListener("abort", () => {
            if (mode.markerFile) writeFileSync(mode.markerFile, JSON.stringify({ aborted: true }));
            resolve();
          }, { once: true });
        });
        throw new Error("cancelled after lease expiry");
      }

      if (mode.kind === "renew-wait") {
        input.onProgress?.({ kind: "commentary", text: "working batch 1" });
        for (let i = 2; i <= 5; i++) input.onProgress?.({ kind: "commentary", text: "batch item " + i });
        await delay(mode.holdMs ?? 1350);
        if (input.signal.aborted) throw new Error("aborted before completion");
        return { summary: "done after renew" };
      }

      if (mode.kind === "steer-wait") {
        let resolved = false;
        let finish;
        const done = new Promise(resolve => { finish = resolve; });
        input.registerSteer?.(async message => {
          resolved = true;
          finish(message);
        });
        input.signal.addEventListener("abort", () => {
          if (!resolved) finish(null);
        }, { once: true });
        const steered = await done;
        if (!steered || input.signal.aborted) throw new Error("aborted before steer");
        return { summary: "steered: " + steered };
      }

      if (mode.kind === "cancel-wait") {
        input.onProgress?.({ kind: "commentary", text: "waiting indefinitely" });
        await new Promise(resolve => {
          if (input.signal.aborted) return resolve();
          input.signal.addEventListener("abort", resolve, { once: true });
        });
        if (mode.markerFile) writeFileSync(mode.markerFile, JSON.stringify({ cancelled: true }));
        throw new Error("cancelled by user");
      }

      if (mode.kind === "bg-detach") {
        const bgFile = mode.bgFile;
        writeFileSync(bgFile, JSON.stringify({ state: "running" }));
        input.onRuntimeMeta?.({ detachedBg: true, bgFile });
        return await new Promise((resolve, reject) => {
          const onDetach = () => {
            input.signal.removeEventListener("abort", onAbort);
            resolve({ summary: "" });
          };
          const onAbort = () => {
            input.detachSignal?.removeEventListener("abort", onDetach);
            writeFileSync(bgFile, JSON.stringify({ state: "killed" }));
            reject(new Error("killed"));
          };
          if (input.detachSignal?.aborted) return onDetach();
          if (input.signal.aborted) return onAbort();
          input.detachSignal?.addEventListener("abort", onDetach, { once: true });
          input.signal.addEventListener("abort", onAbort, { once: true });
        });
      }

      return { summary: "ok" };
    },
    async reattach(input) {
      const bgFile = input.runtimeMeta?.bgFile;
      if (typeof bgFile !== "string" || !existsSync(bgFile)) return null;
      for (let i = 0; i < 60; i++) {
        if (input.signal.aborted) throw new Error("cancelled during reattach");
        const data = JSON.parse(readFileSync(bgFile, "utf8"));
        if (data.state === "done") {
          return { summary: "reattached: " + data.text };
        }
        await delay(30);
      }
      return null;
    },
    async attach() { return 0; },
  };
}
`);
  return pluginDir;
}

function fakePiFactory(decideFn) {
  const created = [];
  const prompts = [];
  const factory = async input => {
    const sessionFile = input.savedFile ?? `fake-${input.role}-${input.rootId ?? "main"}-${randomUUID()}`;
    created.push({ role: input.role, rootId: input.rootId });
    return {
      sessionId: `pi-${created.length}`,
      sessionFile,
      async prompt(text) {
        const payload = JSON.parse(text);
        prompts.push({ role: input.role, payload });
        if (input.role === "main") {
          const ev = payload.routerEvent;
          let outcome;
          if (ev.kind === "user_message") {
            outcome = input.route({
              eventId: ev.eventId,
              answer: "好的，已创建任务",
              createTask: {
                title: ev.body.text.slice(0, 60),
                brief: { goal: ev.body.text, scope: "workspace", completion: "done", evidence: "output" },
              },
            });
          } else if (ev.kind === "watcher_report" && ev.body?.type === "progress") {
            outcome = input.route({ eventId: ev.eventId });
          } else {
            outcome = input.route({ eventId: ev.eventId, answer: "noted" });
          }
          if (!outcome.ok) throw new Error(`route rejected: ${outcome.message}`);
          return;
        }
        const decision = await decideFn(payload.coordination, prompts);
        if (decision) {
          const outcome = input.decide({
            taskId: payload.coordination.taskId,
            eventId: payload.coordination.eventId,
            ...decision,
          });
          if (!outcome.ok) throw new Error(`decide rejected: ${outcome.message}`);
        }
      },
      async abort() {},
      dispose() {},
    };
  };
  return { factory, prompts };
}

test("low-frequency run_progress streams over WS to CenterStore and GET /tasks/:id", async t => {
  const dir = mkdtempSync("/tmp/sa-lease-progress-");
  const workspace = path.join(realpathSync(dir), "ws");
  mkdirSync(workspace);
  const pluginDir = writeMockPlugin(dir);
  const envKeys = ["SUPERAGENT_CLI_TOKEN", "SUPERAGENT_WORKER_TOKEN", "SUPERAGENT_WORKER_ID", "SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL"];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const cliToken = randomUUID();
  const workerToken = randomUUID();
  const workerId = "progress-worker";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_WORKER_TOKEN = workerToken;
  process.env.SUPERAGENT_WORKER_ID = workerId;
  delete process.env.SUPERAGENT_PI_PROVIDER;
  delete process.env.SUPERAGENT_PI_MODEL;

  const { factory } = fakePiFactory(coord => {
    if (coord.trigger.kind === "brief") {
      return {
        steps: [{
          id: "run-progress",
          workerId,
          pluginId: PLUGIN_ID,
          goal: "emit progress",
          brief: { operation: "execute", scope: "ws", completion: "done", evidence: "output" },
          dependsOn: [],
        }],
      };
    }
    if (coord.trigger.kind === "completed") {
      const text = coord.trigger.body.summary ?? "progress recorded";
      return {
        accept: [{ id: coord.trigger.body.stepId, evidence: text }],
        finish: { status: "completed", answer: text },
      };
    }
    return { answer: "noted" };
  });

  const center = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: path.join(dir, "center"),
    sessionFactory: factory,
  });
  let workerStderr = "";
  const worker = spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env,
      SUPERAGENT_WS_URL: `ws://127.0.0.1:${center.port}/worker/ws`,
      SUPERAGENT_WORKER_ID: workerId,
      SUPERAGENT_WORKER_TOKEN: workerToken,
      SUPERAGENT_WORKSPACE: workspace,
      SUPERAGENT_STATE_DIR: path.join(dir, "worker"),
      SUPERAGENT_PLUGINS: PLUGIN_ID,
      SUPERAGENT_PLUGIN_PATHS: pluginDir,
      MOCK_MODE: "progress",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  worker.stderr.on("data", c => { workerStderr += c; });

  t.after(async () => {
    if (worker.exitCode === null) {
      worker.kill("SIGKILL");
      await once(worker, "close");
    }
    await center.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => center.store.getWorker(workerId)?.online || worker.exitCode !== null, "worker registration");
  assert.equal(worker.exitCode, null, workerStderr);

  const submitted = await fetch(`http://127.0.0.1:${center.port}/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "run progress test" }),
  });
  assert.equal(submitted.status, 202);

  const task = await until(() => {
    const tasks = center.store.listTasks();
    const root = tasks.find(item => item.text === "run progress test");
    return root?.status === "completed" ? root : null;
  }, "task completion");

  const detailRes = await fetch(`http://127.0.0.1:${center.port}/tasks/${task.taskId}`, {
    headers: { authorization: `Bearer ${cliToken}` },
  });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.dispatches.length, 1);
  const progress = detail.dispatches[0].progress;
  assert.ok(progress.some(p => p.kind === "commentary" && p.text === "step commentary 1"), "commentary persisted");
  assert.ok(progress.some(p => p.kind === "tools" && p.text.includes("Bash ×2")), "tools coalesced");
  assert.ok(progress.every(p => typeof p.receivedAt === "string" && p.receivedAt.length > 0), "Center receivedAt recorded");
});

test("local worker lease expires cleanly on disconnect without blind retry", async t => {
  const dir = mkdtempSync("/tmp/sa-lease-expire-");
  const workspace = path.join(realpathSync(dir), "ws");
  mkdirSync(workspace);
  const pluginDir = writeMockPlugin(dir);
  const markerFile = path.join(dir, "lease-aborted.json");
  const modeFile = path.join(dir, "mode.json");
  writeFileSync(modeFile, JSON.stringify({ kind: "lease-abort", markerFile }));

  const store = new CenterStore(path.join(dir, "center"));
  const server = createServer((_req, res) => res.writeHead(404).end());
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, token) => id === "lease-worker" && token === "lease-token",
    onResult: () => {},
    onReport: () => {},
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  // Relay lets us sever and restore worker connectivity without permanently closing Center's WSS.
  const relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(relay, "listening");
  let blockRelay = false;
  relay.on("connection", (downstream, req) => {
    if (blockRelay) {
      downstream.terminate();
      return;
    }
    const upstream = new WebSocket(`ws://127.0.0.1:${server.address().port}/worker/ws`, {
      headers: {
        Authorization: req.headers.authorization,
        "X-Superagent-Worker-Id": req.headers["x-superagent-worker-id"],
      },
    });
    const queued = [];
    downstream.on("message", data => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data.toString());
      else queued.push(data.toString());
    });
    upstream.on("open", () => {
      for (const frame of queued) upstream.send(frame);
    });
    upstream.on("message", data => {
      if (downstream.readyState === WebSocket.OPEN) downstream.send(data.toString());
    });
    upstream.on("close", () => downstream.terminate());
    downstream.on("close", () => upstream.terminate());
    upstream.on("error", () => downstream.terminate());
  });

  const worker = spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env,
      SUPERAGENT_WS_URL: `ws://127.0.0.1:${relay.address().port}/worker/ws`,
      SUPERAGENT_WORKER_ID: "lease-worker",
      SUPERAGENT_WORKER_TOKEN: "lease-token",
      SUPERAGENT_WORKSPACE: workspace,
      SUPERAGENT_STATE_DIR: path.join(dir, "worker"),
      SUPERAGENT_PLUGINS: PLUGIN_ID,
      SUPERAGENT_PLUGIN_PATHS: pluginDir,
      SUPERAGENT_RUN_LEASE_MS: "1000",
      MOCK_MODE_FILE: modeFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  t.after(async () => {
    if (worker.exitCode === null) {
      worker.kill("SIGKILL");
      await once(worker, "close");
    }
    for (const c of relay.clients) c.terminate();
    await new Promise(resolve => relay.close(resolve));
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => transport.online("lease-worker"), "worker online");
  const task = store.createTask("hold until lease expires");
  const created = store.createDispatch({
    taskId: task.taskId,
    workerId: "lease-worker",
    pluginId: PLUGIN_ID,
    goal: "hold",
    brief: { operation: "execute", scope: "ws", completion: "done", evidence: "output" },
  });
  assert.equal(created.ok, true);
  transport.notify("lease-worker");
  await until(() => store.getDispatch(created.dispatchId).status === "started", "dispatch started");

  // Sever connection and block reconnect until the local 1000ms monotonic lease expires.
  blockRelay = true;
  for (const c of relay.clients) c.terminate();
  await until(() => existsSync(markerFile), "worker local lease expiry abort", 5000);
  assert.equal(JSON.parse(readFileSync(markerFile, "utf8")).aborted, true);

  // Allow reconnect; Worker delivers lease_expired failed result without retrying.
  blockRelay = false;
  await until(() => store.getDispatch(created.dispatchId).status === "failed", "failed status after reconnect", 8000);
  const settled = store.getDispatch(created.dispatchId);
  assert.match(settled.resultSummary, /lease_expired/);
  assert.equal(store.dispatchesForTask(task.taskId).length, 1);
});

test("watcher periodic step_check supports short-task skip, renewLease, steer, and active-step cancel", async t => {
  const dir = mkdtempSync("/tmp/sa-watcher-check-");
  const workspace = path.join(realpathSync(dir), "ws");
  mkdirSync(workspace);
  const pluginDir = writeMockPlugin(dir);
  const modeFile = path.join(dir, "mode.json");
  const workerId = "watch-worker";
  const workerToken = randomUUID();
  const cliToken = randomUUID();

  const envKeys = ["SUPERAGENT_CLI_TOKEN", "SUPERAGENT_WORKER_TOKEN", "SUPERAGENT_WORKER_ID", "SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL"];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_WORKER_TOKEN = workerToken;
  process.env.SUPERAGENT_WORKER_ID = workerId;
  delete process.env.SUPERAGENT_PI_PROVIDER;
  delete process.env.SUPERAGENT_PI_MODEL;

  const stepChecksByTask = new Map();
  let currentScenario = "short";

  const { factory } = fakePiFactory(coord => {
    if (coord.trigger.kind === "brief") {
      return {
        steps: [{
          id: `step-${currentScenario}`,
          workerId,
          pluginId: PLUGIN_ID,
          goal: `scenario ${currentScenario}`,
          brief: { operation: "execute", scope: "ws", completion: "done", evidence: "output" },
          dependsOn: [],
        }],
      };
    }
    if (coord.trigger.kind === "step_check") {
      const list = stepChecksByTask.get(coord.taskId) ?? [];
      list.push(coord.trigger.body);
      stepChecksByTask.set(coord.taskId, list);
      const stepId = coord.trigger.body.stepId;
      if (currentScenario === "renew") {
        return { renewLease: [stepId], answer: "renewed lease" };
      }
      if (currentScenario === "steer") {
        return { steer: [{ id: stepId, message: "use fast path" }], answer: "steered worker" };
      }
      if (currentScenario === "cancel") {
        return {
          cancel: [stepId],
          finish: { status: "failed", answer: "watcher aborted run" },
        };
      }
      return { answer: "checked" };
    }
    if (coord.trigger.kind === "completed") {
      const text = coord.trigger.body.summary ?? "completed";
      return {
        accept: [{ id: coord.trigger.body.stepId, evidence: text }],
        finish: { status: "completed", answer: text },
      };
    }
    return { answer: "noted" };
  });

  const center = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: path.join(dir, "center"),
    sessionFactory: factory,
    watcherCheckIntervalMs: 120,
  });

  const worker = spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env,
      SUPERAGENT_WS_URL: `ws://127.0.0.1:${center.port}/worker/ws`,
      SUPERAGENT_WORKER_ID: workerId,
      SUPERAGENT_WORKER_TOKEN: workerToken,
      SUPERAGENT_WORKSPACE: workspace,
      SUPERAGENT_STATE_DIR: path.join(dir, "worker"),
      SUPERAGENT_PLUGINS: PLUGIN_ID,
      SUPERAGENT_PLUGIN_PATHS: pluginDir,
      SUPERAGENT_RUN_LEASE_MS: "1000",
      MOCK_MODE_FILE: modeFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  t.after(async () => {
    if (worker.exitCode === null) {
      worker.kill("SIGKILL");
      await once(worker, "close");
    }
    await center.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => center.store.getWorker(workerId)?.online, "worker online");

  const runTask = async (scenario, modeSpec, expectedStatuses) => {
    currentScenario = scenario;
    writeFileSync(modeFile, JSON.stringify(modeSpec));
    const title = `scenario-${scenario}-${randomUUID().slice(0, 6)}`;
    const res = await fetch(`http://127.0.0.1:${center.port}/tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: title }),
    });
    assert.equal(res.status, 202);
    return await until(() => {
      const task = center.store.listTasks().find(item => item.text === title);
      return task && expectedStatuses.includes(task.status) ? task : null;
    }, `task ${scenario} reaching ${expectedStatuses.join("/")}`, 12_000);
  };

  // 1. Short task finishes before watcherCheckIntervalMs -> zero step_check triggers.
  const shortTask = await runTask("short", { kind: "short" }, ["completed"]);
  assert.equal((stepChecksByTask.get(shortTask.taskId) ?? []).length, 0, "short task never triggers step_check");

  // 2. renewLease keeps a run exceeding initial 1000ms lease alive until completion.
  const renewTask = await runTask("renew", { kind: "renew-wait", holdMs: 1350 }, ["completed"]);
  const renewChecks = stepChecksByTask.get(renewTask.taskId) ?? [];
  assert.ok(renewChecks.length >= 1, "watcher received step_check");
  assert.ok(
    renewChecks.some(c => c.recentProgress.some(p => p.text === "working batch 1")),
    "step_check carries incremental recentProgress",
  );
  const renewChild = center.store.childTaskIds(renewTask.taskId)[0];
  assert.equal(center.store.dispatchesForTask(renewChild)[0].resultSummary, "done after renew");

  // 3. steer delivers inline guidance to the worker plugin and settles with steered output.
  const steerTask = await runTask("steer", { kind: "steer-wait" }, ["completed"]);
  const steerChild = center.store.childTaskIds(steerTask.taskId)[0];
  assert.equal(center.store.dispatchesForTask(steerChild)[0].resultSummary, "steered: use fast path");

  // 4. cancel on active started step via watcher step_check cancels worker run cleanly.
  const cancelMarker = path.join(dir, "cancel-marker.json");
  const cancelTask = await runTask("cancel", { kind: "cancel-wait", markerFile: cancelMarker }, ["cancelled", "failed"]);
  const cancelChild = center.store.childTaskIds(cancelTask.taskId)[0];
  await until(() => center.store.dispatchesForTask(cancelChild)[0]?.status === "cancelled", "dispatch cancelled");
  await until(() => existsSync(cancelMarker), "worker received cancel signal");
  assert.equal(JSON.parse(readFileSync(cancelMarker, "utf8")).cancelled, true);
});

test("graceful SIGTERM detaches background runner via detachSignal and restart recovers via reattach", async t => {
  const dir = mkdtempSync("/tmp/sa-reattach-");
  const workspace = path.join(realpathSync(dir), "ws");
  mkdirSync(workspace);
  const pluginDir = writeMockPlugin(dir);
  const workerState = path.join(dir, "worker-state");
  const bgFile = path.join(dir, "bg-job.json");
  const modeFile = path.join(dir, "mode.json");
  writeFileSync(modeFile, JSON.stringify({ kind: "bg-detach", bgFile }));

  const store = new CenterStore(path.join(dir, "center"));
  const server = createServer((_req, res) => res.writeHead(404).end());
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, token) => id === "bg-worker" && token === "bg-token",
    onResult: () => {},
    onReport: () => {},
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const spawnWorker = () => spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env,
      SUPERAGENT_WS_URL: `ws://127.0.0.1:${server.address().port}/worker/ws`,
      SUPERAGENT_WORKER_ID: "bg-worker",
      SUPERAGENT_WORKER_TOKEN: "bg-token",
      SUPERAGENT_WORKSPACE: workspace,
      SUPERAGENT_STATE_DIR: workerState,
      SUPERAGENT_PLUGINS: PLUGIN_ID,
      SUPERAGENT_PLUGIN_PATHS: pluginDir,
      MOCK_MODE_FILE: modeFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let worker = spawnWorker();
  t.after(async () => {
    if (worker && worker.exitCode === null) {
      worker.kill("SIGKILL");
      await once(worker, "close");
    }
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => transport.online("bg-worker"), "first worker registration");
  const task = store.createTask("background job across restart");
  const created = store.createDispatch({
    taskId: task.taskId,
    workerId: "bg-worker",
    pluginId: PLUGIN_ID,
    goal: "bg job",
    brief: { operation: "execute", scope: "ws", completion: "done", evidence: "output" },
  });
  assert.equal(created.ok, true);
  transport.notify("bg-worker");

  await until(() => store.getDispatch(created.dispatchId).status === "started", "dispatch started");
  await until(() => existsSync(bgFile), "background job file written");

  // Graceful SIGTERM fires detachSignal without killing the background job.
  const closed = once(worker, "close");
  worker.kill("SIGTERM");
  const [exitCode] = await closed;
  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(readFileSync(bgFile, "utf8")).state, "running");

  // Restart Worker on the same stateDir, then mark the detached background job completed.
  worker = spawnWorker();
  await until(() => transport.online("bg-worker"), "second worker registration");
  writeFileSync(bgFile, JSON.stringify({ state: "done", text: "finished across restart" }));

  await until(() => store.getDispatch(created.dispatchId).status === "completed", "reattached completion");
  const settled = store.getDispatch(created.dispatchId);
  assert.equal(settled.resultSummary, "reattached: finished across restart");
  assert.equal(settled.uncertaintyConfirmedAt, null);
});

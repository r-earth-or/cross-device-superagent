import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { CenterStore } from "../dist/center/store.js";
import { Coordination } from "../dist/center/coordination.js";
import { beginGraph } from "../dist/center/coordination/intake.js";
import { DeviceRegistry, inspectDevice } from "../dist/center/devices.js";
import { createPiBridge } from "../dist/center/pi.js";
import { nativeSessionsTool } from "../dist/center/pi/native-sessions.js";
import { handleContextQuery } from "../dist/worker/context-sessions.js";
import { contextQuerySchema, contextResultBodySchema } from "../dist/protocol/worker-ws.js";
import { startCenter } from "../dist/center/index.js";
import { attachWorkerSockets, ContextQueryError } from "../dist/center/worker-ws.js";
import { catalogSessionReadResponseSchema, catalogSessionsResponseSchema } from "../dist/protocol/console.js";

const cliToken = "context-query-cli-token";
const tokens = { desk: "desk-token", lap: "lap-token" };
const workspaces = ["/ws/project", "/ws/other"];
const sessionId = randomUUID();
const listing = {
  sessions: [{ sessionId, updatedAt: "2026-11-30T10:00:00.000Z", sizeBytes: 42, title: "fix the build", resumable: true, pluginId: "claude-code" }],
};

function registration(workerId, overrides = {}) {
  return {
    protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: `${workerId}-host`,
    instanceId: randomUUID(), journalEpoch: randomUUID(),
    plugins: [{
      id: "claude-code", capabilities: ["execute", "report", "resume", "context"], source: { kind: "local" },
      harness: { name: "claude-code" },
      contexts: workspaces.map(path => ({ kind: "workspace", path, readable: true, resumable: true, writable: false })),
    }],
    ...overrides,
  };
}

function readResult(query) {
  return {
    sessionId: query.sessionId, workspace: query.workspace, excerpt: "user: hi\nassistant: hello",
    truncated: false, totalBytes: 100, servedBytes: 100, offsetBytes: query.offsetBytes ?? 0,
    nextOffsetBytes: 100, sourceFormat: "claude-code-jsonl", fetchedAt: "2026-11-30T10:00:00.000Z",
  };
}

/** Fake worker over the real /worker/ws socket. `answer(query, message)` returns a body or null to stay silent. */
async function connectWorker(port, workerId, answer, overrides) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/worker/ws`, {
    headers: { authorization: `Bearer ${tokens[workerId]}`, "x-superagent-worker-id": workerId },
  });
  const queries = [];
  const registered = new Promise((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === "registered") resolve();
      if (message.type !== "context_query") return;
      queries.push(message);
      const body = answer(message.query, message);
      if (body) ws.send(JSON.stringify({ type: "context_result", requestId: message.requestId, body }));
    });
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "register", body: registration(workerId, overrides) }));
  await registered;
  return {
    ws, queries,
    reply(requestId, body) { ws.send(JSON.stringify({ type: "context_result", requestId, body })); },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      ws.close();
      await once(ws, "close");
    },
  };
}

async function centerFixture(t, options = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "context-query-"));
  const keys = ["SUPERAGENT_CLI_TOKEN", "SUPERAGENT_WORKERS_JSON", "SUPERAGENT_WORKER_ID", "SUPERAGENT_WORKER_TOKEN"];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_WORKERS_JSON = JSON.stringify(tokens);
  delete process.env.SUPERAGENT_WORKER_ID;
  delete process.env.SUPERAGENT_WORKER_TOKEN;
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir, ...options });
  const workers = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await center.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });
  const get = async (path, token = cliToken) => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  };
  const worker = async (workerId, answer, overrides) => {
    const connected = await connectWorker(center.port, workerId, answer, overrides);
    workers.push(connected);
    return connected;
  };
  return { center, get, worker };
}

const listPath = (workerId, workspace, extra = "") =>
  `/console/catalog/sessions?workerId=${workerId}&workspace=${encodeURIComponent(workspace)}${extra}`;
const readPath = (workerId, workspace, id, extra = "") =>
  `/console/catalog/sessions/${id}?workerId=${workerId}&workspace=${encodeURIComponent(workspace)}${extra}`;

test("main and watcher can discover, inspect and resume an unbound native session during normal routing", async t => {
  const newerSessionId = randomUUID();
  const workspace = workspaces[0];
  const request = "Continue the build fix";
  const lookup = { workerId: "desk", workspace, pluginId: "claude-code" };
  const results = [];
  const { center, worker } = await centerFixture(t, {
    sessionFactory: async input => ({
      async prompt(text) {
        const payload = JSON.parse(text);
        const tool = input.extraTools.find(tool => tool.name === "superagent_sessions");
        const list = await tool.execute("list", lookup);
        const { sessions } = JSON.parse(list.content[0].text);
        results.push({ role: input.role, sessions });
        if (input.role === "main") {
          const { eventId } = payload.routerEvent;
          results.push(input.route({ eventId, answer: "Checking which session to continue",
            createTask: { title: request, brief: { goal: request, scope: workspace, completion: "fix checked", evidence: "build output" } } }));
          return;
        }
        const candidate = sessions.find(session => session.title === "fix the build");
        if (!candidate) return;
        const context = await tool.execute("read", { ...lookup, sessionId: candidate.sessionId });
        const { excerpt } = JSON.parse(context.content[0].text);
        results.push({ excerpt });
        if (!excerpt.includes("build failed")) return;
        const { taskId, eventId } = payload.coordination;
        results.push(input.decide({ taskId, eventId, steps: [{
          id: "resume-build", workerId: lookup.workerId, pluginId: lookup.pluginId,
          goal: request, nativeSessionId: candidate.sessionId, dependsOn: [],
          brief: { operation: "reply", workspace, scope: "build fix", completion: "fix checked", evidence: "build output" },
        }] }));
      },
      dispose() {},
    }),
  });
  const plugins = registration("desk").plugins;
  plugins[0].capabilities.push("reply", "session_append");
  const desk = await worker("desk", query => query.kind === "list_sessions" ? { sessions: [
    { ...listing.sessions[0], sessionId: newerSessionId, title: "unrelated work", updatedAt: "2026-12-01T00:00:00Z" },
    listing.sessions[0],
  ] } : { ...readResult(query), excerpt: "user: the build failed; please fix it" }, { plugins });
  const offer = new Promise(resolve => desk.ws.on("message", raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "dispatch") resolve(frame.body);
  }));
  assert.ok(center.pi.postMessage({ requestId: randomUUID(), source: "test", text: request }).ok);
  const dispatch = await Promise.race([offer, delay(4000, null, { ref: false })]);
  assert.ok(dispatch, JSON.stringify(results));
  assert.equal(dispatch.nativeSessionId, sessionId);
  assert.equal(dispatch.resumeBindingId, undefined);
  assert.equal(dispatch.brief.operation, "reply");
  assert.equal(dispatch.brief.workspace, workspace);
  assert.equal(results[0].role, "main");
  assert.equal(results[2].role, "watcher");
  assert.equal(results[2].sessions[0].sessionId, newerSessionId, "the newer but unrelated session was available");
  assert.equal(desk.queries[2].query.sessionId, sessionId);
  assert.equal(desk.queries[2].query.tail, true);
});

test("console appends to an explicitly selected native session and deduplicates retries", async t => {
  const { center, worker, get } = await centerFixture(t);
  const statusPath = `/console/catalog/sessions/${sessionId}/status?workerId=desk&pluginId=claude-code`;
  const send = async (input, target = sessionId) => {
    const response = await fetch(`http://127.0.0.1:${center.port}/console/catalog/sessions/${target}/append`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: JSON.stringify({ workerId: "desk", workspace: workspaces[0], pluginId: "claude-code", ...input }),
    });
    return { status: response.status, body: await response.json() };
  };
  const input = { requestId: randomUUID(), text: "Continue this thread" };
  const old = await worker("desk", () => listing);
  assert.equal((await get(statusPath, "wrong")).status, 401);
  assert.equal((await get(statusPath)).body.status, "untracked");
  assert.equal((await send(input)).status, 409);
  assert.equal(old.queries.length, 0);
  await old.close();

  const plugins = registration("desk").plugins;
  plugins[0].capabilities.push("reply", "session_append");
  const desk = await worker("desk", () => listing, { plugins });
  const offers = [];
  desk.ws.on("message", raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === "dispatch") offers.push(message.body);
  });
  assert.equal((await send(input, randomUUID())).status, 404);
  const accepted = await send(input);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.duplicate, false);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].nativeSessionId, sessionId);
  assert.equal(offers[0].resumeBindingId, undefined);
  assert.equal(offers[0].brief.workspace, workspaces[0]);
  assert.equal(offers[0].goal, input.text);
  const retried = await send(input);
  assert.deepEqual(retried, { status: 202, body: { ...accepted.body, duplicate: true } });
  assert.equal(desk.queries.length, 2);
  assert.equal((await send({ ...input, text: "another message" })).status, 409);
  assert.equal((await send({ ...input, requestId: randomUUID() })).status, 409);
  assert.equal(offers.length, 1);

  const dispatchId = offers[0].dispatchId;
  const bindingId = randomUUID();
  assert.equal(center.store.markStarted("desk", { dispatchId, bindingId, harnessSessionRef: randomUUID() }).ok, false);
  assert.equal(center.store.markStarted("desk", { dispatchId, bindingId, harnessSessionRef: sessionId }).ok, true);
  const queries = desk.queries.length;
  center.store.setRunActivity("desk", [{ dispatchId, lastEvent: "tool", eventCount: 8, lastEventAt: new Date().toISOString() }]);
  const running = (await get(statusPath)).body;
  assert.equal(running.status, "started");
  assert.equal(running.activity.eventCount, 8);
  assert.equal((await get(`/tasks/${accepted.body.taskId}`)).body.dispatches[0].activity.lastEvent, "tool");
  assert.equal(center.store.markResult("desk", { dispatchId, status: "completed", summary: "Replied" }).ok, true);
  const completed = (await get(statusPath)).body;
  assert.equal(completed.status, "completed");
  assert.equal(completed.activity, undefined);
  assert.equal(queries, desk.queries.length);
  const followup = await send({ requestId: randomUUID(), text: "One more question" });
  assert.equal(followup.status, 202);
  assert.equal(followup.body.taskId, accepted.body.taskId);
  assert.equal(offers.length, 2);
  assert.equal(offers[1].nativeSessionId, undefined);
  assert.equal(offers[1].resumeBindingId, bindingId);
});

test("session list: live fetch, cache hit, refresh and auth", async t => {
  const { get, worker } = await centerFixture(t);
  const desk = await worker("desk", query => query.kind === "list_sessions" ? listing : null);

  assert.equal((await get(listPath("desk", workspaces[0]), "wrong")).status, 401);

  const first = await get(listPath("desk", workspaces[0]));
  assert.equal(first.status, 200);
  catalogSessionsResponseSchema.parse(first.body);
  assert.equal(first.body.cached, false);
  assert.equal(first.body.workerId, "desk");
  assert.equal(first.body.workspace, workspaces[0]);
  assert.deepEqual(first.body.sessions, listing.sessions);
  assert.deepEqual(desk.queries[0].query, { kind: "list_sessions", workspace: workspaces[0] });

  const cached = await get(listPath("desk", workspaces[0]));
  assert.equal(cached.status, 200);
  assert.equal(cached.body.cached, true);
  assert.equal(cached.body.fetchedAt, first.body.fetchedAt);
  assert.equal(desk.queries.length, 1);

  const refreshed = await get(listPath("desk", workspaces[0], "&refresh=1"));
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.cached, false);
  assert.equal(desk.queries.length, 2);

  assert.equal((await get(`${listPath("desk", workspaces[0])}&workerId=desk`)).status, 400);
  assert.equal((await get("/console/catalog/sessions?workerId=desk")).status, 400);
});

test("session list: undeclared workspace, unknown worker and disabled context plugin are 404", async t => {
  const { center, get, worker } = await centerFixture(t);
  const desk = await worker("desk", () => listing);
  assert.equal((await get(listPath("desk", "/ws/secret"))).status, 404);
  assert.equal((await get(listPath("nobody", workspaces[0]))).status, 404);
  assert.equal((await get(readPath("desk", "/ws/secret", sessionId))).status, 404);
  center.store.setPluginDisabled("desk", "claude-code", true);
  assert.equal((await get(listPath("desk", workspaces[0]))).status, 404);
  assert.equal(desk.queries.length, 0);
});

test("session list: offline worker serves cache, 503 without cache", async t => {
  const { get, worker } = await centerFixture(t);
  const desk = await worker("desk", () => listing);
  assert.equal((await get(listPath("desk", workspaces[0]))).body.cached, false);
  await desk.close();
  // Let the center observe the close.
  await delay(50);
  const cached = await get(listPath("desk", workspaces[0]));
  assert.equal(cached.status, 200);
  assert.equal(cached.body.cached, true);
  const refreshOffline = await get(listPath("desk", workspaces[0], "&refresh=1"));
  assert.equal(refreshOffline.status, 200);
  assert.equal(refreshOffline.body.cached, true);
  const missing = await get(listPath("desk", workspaces[1]));
  assert.equal(missing.status, 503);
  assert.match(missing.body.error, /offline/);
  assert.equal((await get(readPath("desk", workspaces[0], sessionId))).status, 503);
});

test("context queries time out with 504", async t => {
  const { get, worker } = await centerFixture(t, { contextQueryTimeoutMs: 100 });
  const desk = await worker("desk", () => null);
  const list = await get(listPath("desk", workspaces[0]));
  assert.equal(list.status, 504);
  assert.ok(list.body.error);
  assert.equal((await get(readPath("desk", workspaces[0], sessionId))).status, 504);
  // A late answer after the deadline is ignored and nothing was cached.
  desk.reply(desk.queries[0].requestId, listing);
  await delay(20);
  assert.equal((await get(listPath("desk", workspaces[0]))).status, 504);
});

test("a context_result for another worker's requestId is ignored", async t => {
  const { get, worker } = await centerFixture(t, { contextQueryTimeoutMs: 2000 });
  let deskRequest;
  const desk = await worker("desk", (_query, message) => { deskRequest = message.requestId; return null; });
  const lap = await worker("lap", () => null);
  const forged = { sessions: [] };
  const pending = get(listPath("desk", workspaces[0]));
  while (!deskRequest) await delay(5);
  lap.reply(deskRequest, forged);
  lap.reply(randomUUID(), forged);
  await delay(50);
  desk.reply(deskRequest, listing);
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.sessions, listing.sessions);
});

test("session read: passthrough, offset/limit, worker error 502 and invalid id 400", async t => {
  const { get, worker } = await centerFixture(t);
  const unknown = randomUUID();
  const desk = await worker("desk", query => query.sessionId === unknown ? { error: "unknown session" } : readResult(query));
  const read = await get(readPath("desk", workspaces[0], sessionId, "&offset=10&limit=200"));
  assert.equal(read.status, 200);
  catalogSessionReadResponseSchema.parse(read.body);
  assert.equal(read.body.sessionId, sessionId);
  assert.deepEqual(desk.queries[0].query, {
    kind: "read_session", workspace: workspaces[0], sessionId, offsetBytes: 10, limitBytes: 200,
  });
  // Reads are not cached: a second read queries again.
  await get(readPath("desk", workspaces[0], sessionId));
  assert.equal(desk.queries.length, 2);
  assert.deepEqual(desk.queries[1].query, { kind: "read_session", workspace: workspaces[0], sessionId });

  const failed = await get(readPath("desk", workspaces[0], unknown));
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, "unknown session");
  assert.equal((await get(readPath("desk", workspaces[0], "not-a-uuid"))).status, 400);
  assert.equal((await get(readPath("desk", workspaces[0], sessionId, "&limit=0"))).status, 400);

  const tailRead = await get(readPath("desk", workspaces[0], sessionId, "&tail=1&limit=256"));
  assert.equal(tailRead.status, 200);
  assert.deepEqual(desk.queries.at(-1).query, {
    kind: "read_session", workspace: workspaces[0], sessionId, limitBytes: 256, tail: true,
  });
});

test("session goal uses the authorized Codex outline and returns only the goal", async t => {
  const { center, get, worker } = await centerFixture(t);
  const workspace = workspaces[0];
  const goal = { objective: "Find and fix performance bottlenecks", status: "active" };
  const plugin = registration("desk").plugins[0];
  const desk = await worker("desk", () => ({ outline: {
    sessionId, updatedAt: "2026-11-30T10:00:00.000Z", sizeBytes: 42, aiTitle: "Performance",
    firstPrompt: null, recentPrompts: [], compactSummary: null, userTurns: 0, fromCenter: false, goal,
  } }), { plugins: [{ ...plugin, id: "codex", capabilities: [...plugin.capabilities, "index_read"], source: { kind: "local" } }] });
  const url = `/console/catalog/sessions/${sessionId}/goal?workerId=desk&workspace=`;
  assert.equal((await get(url + encodeURIComponent(workspace), "wrong")).status, 401);
  assert.equal((await get(url + encodeURIComponent("/undeclared"))).status, 404);
  assert.deepEqual(await get(url + encodeURIComponent(workspace)), { status: 200, body: { goal } });
  assert.deepEqual(desk.queries.map(({ query }) => query), [{ kind: "session_outline", workspace, sessionId, pluginId: "codex" }]);
  center.store.setPluginDisabled("desk", "codex", true);
  assert.equal((await get(url + encodeURIComponent(workspace))).status, 404);
  assert.equal(desk.queries.length, 1);
});

test("queryContext rejects offline workers and pending queries on close", async t => {
  const dir = mkdtempSync(join(tmpdir(), "context-query-hub-"));
  const store = new CenterStore(dir);
  const server = createServer((_req, res) => res.writeHead(404).end());
  const hub = attachWorkerSockets(server, store, { authorize: (id, token) => tokens[id] === token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  await assert.rejects(hub.queryContext("desk", { kind: "list_sessions", workspace: workspaces[0] }),
    err => err instanceof ContextQueryError && err.code === "offline");
  const desk = await connectWorker(server.address().port, "desk", () => null);
  const pending = hub.queryContext("desk", { kind: "list_sessions", workspace: workspaces[0] });
  while (desk.queries.length === 0) await delay(5);
  const rejected = assert.rejects(pending, err => err instanceof ContextQueryError && err.code === "offline");
  const closed = hub.close();
  await rejected;
  await closed;
  await new Promise(resolve => server.close(resolve));
});

test("queryContext rejects a worker's pending queries when its socket closes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "context-query-hub-"));
  const store = new CenterStore(dir);
  const server = createServer((_req, res) => res.writeHead(404).end());
  const hub = attachWorkerSockets(server, store, { authorize: (id, token) => tokens[id] === token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await hub.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const desk = await connectWorker(server.address().port, "desk", () => null);
  const pending = hub.queryContext("desk", { kind: "list_sessions", workspace: workspaces[0] });
  while (desk.queries.length === 0) await delay(5);
  const rejected = assert.rejects(pending, err => err instanceof ContextQueryError && err.code === "offline");
  await desk.close();
  await rejected;
});

// --- disabled plugins in planning and the Pi prompt ---

const brief = { operation: "test", scope: "workspace", completion: "tests pass", evidence: "exit code" };

function coordinationFixture(t, plugins) {
  const dir = mkdtempSync(join(tmpdir(), "context-query-coord-"));
  const store = new CenterStore(dir);
  store.setWorkerPresence(() => true);
  store.upsertWorker({ workerId: "one", hostname: "one", protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const coordination = new Coordination(store, () => {});
  const rootId = store.createTask("Run the tests").taskId;
  beginGraph(store, rootId, {});
  return { store, coordination, rootId };
}

test("planning rejects a disabled plugin and a step that names no plugin", t => {
  const capabilities = ["test", "review", "reply", "resume"];
  const { store, coordination, rootId } = coordinationFixture(t, [
    { id: "alpha", capabilities }, { id: "beta", capabilities },
  ]);
  store.setPluginDisabled("one", "alpha", true);
  assert.throws(() => coordination.apply(rootId, "submit", {
    steps: [{ id: "a", workerId: "one", pluginId: "alpha", goal: "Run", brief, dependsOn: [] }],
  }), /plugin alpha on worker one is disabled/);
  // When only one capable, enabled plugin remains, omitting pluginId auto-selects it.
  coordination.apply(rootId, "submit", {
    steps: [{ id: "auto-beta", workerId: "one", goal: "Run", brief, dependsOn: [] }],
  });
  assert.equal(coordination.snapshot(rootId).steps[0].pluginId, "beta");

  // When two capable plugins are enabled and pluginId is omitted, naming the plugin is required.
  const multi = coordinationFixture(t, [{ id: "alpha", capabilities }, { id: "beta", capabilities }]);
  assert.throws(() => multi.coordination.apply(multi.rootId, "submit", {
    steps: [{ id: "a", workerId: "one", goal: "Run", brief, dependsOn: [] }],
  }), /name the plugin \(harness\) for this step; worker one offers: alpha, beta/);
});

async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await delay(15);
  }
}

test("the watcher prompt carries the catalog view without disabled plugins", async t => {
  const dir = mkdtempSync(join(tmpdir(), "context-query-pi-"));
  const store = new CenterStore(dir);
  store.setWorkerPresence(() => true);
  const prompts = [];
  const factory = async input => ({
    input, sessionId: `fake-${input.role}`, sessionFile: input.savedFile ?? `fake-${input.role}`,
    async prompt(text) {
      prompts.push({ role: input.role, text, tools: input.extraTools.map(tool => tool.name) });
      const payload = JSON.parse(text);
      if (payload.coordination) {
        input.decide({ taskId: payload.coordination.taskId, eventId: payload.coordination.eventId,
          finish: { status: "failed", answer: "noted" } });
      } else if (payload.routerEvent.kind === "user_message") {
        input.route({ eventId: payload.routerEvent.eventId,
          createTask: { title: "Look around", brief: { goal: "look", scope: "workspace", completion: "done", evidence: "output" } } });
      } else {
        input.route({ eventId: payload.routerEvent.eventId, answer: "noted" });
      }
    },
    async abort() {},
    dispose() {},
  });
  const pi = createPiBridge(store, { stateDir: dir, cwd: dir, sessionFactory: factory });
  t.after(async () => {
    await pi.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const declared = registration("desk", {
    plugins: [...registration("desk").plugins, { id: "legacy", capabilities: ["test"], source: { kind: "local" } }],
  });
  store.upsertWorker(declared);
  store.setPluginDisabled("desk", "legacy", true);
  pi.postMessage({ requestId: randomUUID(), text: "Look around", source: "test" });
  await until(() => prompts.some(prompt => prompt.role === "watcher"), "watcher prompt");
  // Both directories are the compact level-one index: enabled plugins by id
  // and capability, a workspace count; full declarations are level two.
  const { id, capabilities, contexts } = declared.plugins[0];
  const index = [{
    workerId: "desk", hostname: "desk-host", online: true,
    plugins: [{ id, capabilities }],
    ...(contexts?.length && { workspaceCount: new Set(contexts.map(context => context.path)).size }),
  }];
  const watcherPrompt = JSON.parse(prompts.find(prompt => prompt.role === "watcher").text);
  assert.deepEqual(watcherPrompt.workers, index);
  const routerPrompt = JSON.parse(prompts.find(prompt => prompt.role === "main").text);
  assert.deepEqual(routerPrompt.workers, index);
  assert.equal(routerPrompt.conversation, undefined);
  for (const { role, tools } of prompts) {
    assert.ok(tools.includes("superagent_projects"));
    assert.equal(tools.includes("superagent_history"), role === "main");
  }
});

test("cancelling a task settles its waiting dispatch row as cancelled", t => {
  const { store, coordination, rootId } = coordinationFixture(t, [{ id: "claude-code", capabilities: ["test", "reply", "resume"], source: { kind: "local" } }]);
  coordination.apply(rootId, "submit", { steps: [{ id: "a", workerId: "one", pluginId: "claude-code", goal: "Run", brief, dependsOn: [] }] });
  coordination.release(rootId);
  const [dispatch] = store.pendingPush("one");
  assert.ok(store.reservePush("one", dispatch.dispatchId));
  const bindingId = randomUUID();
  const harnessSessionRef = randomUUID();
  assert.ok(store.markStarted("one", { dispatchId: dispatch.dispatchId, bindingId, harnessSessionRef }).ok);
  const reportId = randomUUID();
  const question = "Which environment?";
  assert.ok(store.saveReport({ bindingId, harnessSessionRef, reportId, kind: "question", body: { text: question } }, "one").ok);
  const waiting = { dispatchId: dispatch.dispatchId, status: "waiting", summary: question, reportId };
  assert.ok(store.markResult("one", waiting).ok);
  assert.equal(store.getDispatch(dispatch.dispatchId).status, "waiting");

  const outcome = coordination.cancelTask(rootId);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.notify, []);
  const row = store.getDispatch(dispatch.dispatchId);
  assert.equal(row.status, "cancelled");
  assert.ok(row.finishedAt);
  assert.equal(store.getTask(dispatch.taskId).status, "cancelled");
  assert.equal(store.getTask(rootId).status, "cancelled");
  assert.equal(coordination.snapshot(rootId).steps[0].state, "cancelled");
  // A replayed waiting receipt for the same report stays an idempotent duplicate.
  const replay = store.markResult("one", waiting);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(store.getDispatch(dispatch.dispatchId).status, "cancelled");
});

test("routing searches prior answers locally, caches unchanged outlines and invalidates only changed sessions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "session-search-"));
  const store = new CenterStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.setWorkerPresence(() => true);
  const worker = registration("desk");
  worker.plugins[0].capabilities.push("session_search", "session_append", "reply");
  store.upsertWorker(worker);
  const workspace = workspaces[0];
  const entries = Array.from({ length: 13 }, () => ({ ...listing.sessions[0], title: "性能瓶颈", sessionId: randomUUID() }));
  const target = entries[12];
  let reads = 0;
  let answer = "权限树优化完成，内部记录";
  const sessions = {
    list: async () => entries,
    outline: async (_, id, { onAnswer }) => {
      reads++;
      onAnswer(id === target.sessionId ? answer : "其他内容");
      return { sessionId: id, goal: { objective: "性能目标" }, firstPrompt: "首次要求", recentPrompts: ["后续要求"], compactSummary: "旧摘要" };
    },
    read: async () => { throw new Error("no transcript reads expected"); },
  };
  const tool = nativeSessionsTool(store, async (_, query) => {
    const body = await handleContextQuery(contextQuerySchema.parse(query), {
      authorizedWorkspaces: [workspace], plugins: [{ id: "claude-code", sessions }],
    });
    assert.ok(!JSON.stringify(body).includes("内部记录"));
    return contextResultBodySchema.parse(body);
  });
  const search = async (keyword, offset = 0) => JSON.parse((await tool.execute("search", {
    workerId: "desk", workspace, keyword, offset,
  })).content[0].text);
  const first = await search("权限树");
  assert.equal(first.nextOffset, 12);
  assert.equal(first.sessions.length, 0);
  const hit = (await search("权限树", first.nextOffset)).sessions[0];
  assert.equal(hit.sessionId, target.sessionId);
  assert.equal(hit.matchedBy, "transcript");
  assert.equal(hit.canAppend, true);
  for (const [term, field] of [["目标", "goal"], ["首次", "prompt"], ["后续", "prompt"], ["摘要", "summary"]]) {
    assert.equal((await search(term, 12)).sessions[0].matchedBy, field);
  }
  assert.equal(reads, 13);
  target.sizeBytes++;
  answer = "新结果";
  assert.equal((await search("权限树", 12)).sessions.length, 0);
  assert.equal(reads, 14);
});

test("superagent_sessions filters by keyword, reports unbound pending taskId, waiting status, errors, and inspectDevice hint", async t => {
  const dir = mkdtempSync(join(tmpdir(), "context-query-sessions-tool-"));
  const store = new CenterStore(dir);
  let online = true;
  store.setWorkerPresence(() => online);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const workspace = workspaces[0];
  const pendingId = randomUUID();
  const waitingId = randomUUID();
  const idleId = randomUUID();
  const basePlugin = registration("desk").plugins[0];
  store.upsertWorker({
    ...registration("desk"),
    plugins: [{ ...basePlugin, capabilities: [...basePlugin.capabilities, "test", "reply", "session_append"], source: { kind: "local" } }],
  });

  const devices = new DeviceRegistry(store);
  const inspected = inspectDevice(store, devices, "desk");
  assert.equal(inspected.workerId, "desk");

  const coordination = new Coordination(store, () => {});
  const pendingRoot = store.createTask("Pending root").taskId;
  beginGraph(store, pendingRoot, {});
  coordination.apply(pendingRoot, "submit", {
    steps: [{
      id: "step-pending", workerId: "desk", pluginId: "claude-code", goal: "Append",
      nativeSessionId: pendingId, dependsOn: [],
      brief: { operation: "reply", workspace, scope: "ws", completion: "done", evidence: "ok" },
    }],
  });
  coordination.release(pendingRoot);

  const waitingRoot = store.createTask("Waiting root").taskId;
  beginGraph(store, waitingRoot, {});
  coordination.apply(waitingRoot, "submit", {
    steps: [{ id: "step-wait", workerId: "desk", pluginId: "claude-code", goal: "Wait", brief, dependsOn: [] }],
  });
  coordination.release(waitingRoot);
  const waitDispatch = store.dispatchesForTask(coordination.snapshot(waitingRoot).steps[0].childId)[0];
  const waitBindingId = randomUUID();
  const waitReportId = randomUUID();
  assert.ok(store.reservePush("desk", waitDispatch.dispatchId));
  assert.ok(store.markStarted("desk", { dispatchId: waitDispatch.dispatchId, bindingId: waitBindingId, harnessSessionRef: waitingId }).ok);
  assert.ok(store.saveReport({ bindingId: waitBindingId, harnessSessionRef: waitingId, reportId: waitReportId, kind: "question", body: { text: "Need choice" } }, "desk").ok);
  assert.ok(store.markResult("desk", { dispatchId: waitDispatch.dispatchId, status: "waiting", summary: "Need choice", reportId: waitReportId }).ok);

  const tool = nativeSessionsTool(store, async (_workerId, query) => query.kind === "list_sessions" ? {
    sessions: [
      { sessionId: pendingId, updatedAt: "2026-12-01T03:00:00Z", sizeBytes: 10, title: "Pending Build Task", resumable: true, pluginId: "claude-code" },
      { sessionId: waitingId, updatedAt: "2026-12-01T02:00:00Z", sizeBytes: 10, title: "Waiting Build Task", resumable: true, pluginId: "claude-code" },
      { sessionId: idleId, updatedAt: "2026-12-01T01:00:00Z", sizeBytes: 10, title: "Other Unrelated", resumable: true, pluginId: "claude-code" },
    ],
  } : readResult(query));

  const missingPlugin = await tool.execute("bad", { workerId: "desk", workspace, sessionId: idleId });
  assert.equal(missingPlugin.isError, true);

  const filtered = JSON.parse((await tool.execute("kw", { workerId: "desk", workspace, keyword: "build" })).content[0].text);
  assert.equal(filtered.total, 2);
  const byId = Object.fromEntries(filtered.sessions.map(s => [s.sessionId, s]));
  assert.equal(byId[pendingId].status, "pending");
  assert.equal(byId[pendingId].canAppend, false);
  assert.equal(byId[pendingId].taskId, pendingRoot);
  assert.equal(byId[pendingId].taskStatus, "running");
  assert.equal(byId[waitingId].status, "waiting");
  assert.equal(byId[waitingId].canAppend, false);
  assert.equal(byId[waitingId].taskId, waitingRoot);

  online = false;
  const offlineRes = await tool.execute("off", { workerId: "desk", workspace });
  assert.equal(offlineRes.isError, true);
});

test("normalizeStep and createDispatch enforce nativeSessionId guards across offline, capability, and cross-task races", t => {
  const workspace = workspaces[0];
  const { store, coordination, rootId } = coordinationFixture(t, [{
    id: "claude-code",
    capabilities: ["execute", "reply", "resume", "session_append"], source: { kind: "local" },
    contexts: [{ kind: "workspace", path: workspace, readable: false, resumable: true, writable: false }],
  }, {
    id: "no-append",
    capabilities: ["execute", "reply", "resume"], source: { kind: "local" },
    contexts: [{ kind: "workspace", path: workspace, readable: true, resumable: true, writable: false }],
  }]);
  const targetSession = randomUUID();

  // Missing session_append capability is rejected during planning.
  assert.throws(() => coordination.apply(rootId, "submit", {
    steps: [{
      id: "no-cap", workerId: "one", pluginId: "no-append", goal: "Reply",
      nativeSessionId: targetSession, dependsOn: [],
      brief: { operation: "reply", workspace, scope: "ws", completion: "done", evidence: "ok" },
    }],
  }), /existing-session append/);

  // Planning succeeds even when the worker is temporarily offline and context.readable is false.
  store.setWorkerPresence(() => false);
  coordination.apply(rootId, "submit", {
    steps: [{
      id: "offline-plan", workerId: "one", pluginId: "claude-code", goal: "Reply",
      nativeSessionId: targetSession, dependsOn: [],
      brief: { operation: "reply", workspace, scope: "ws", completion: "done", evidence: "ok" },
    }],
  });
  assert.equal(coordination.snapshot(rootId).steps[0].nativeSessionId, targetSession);

  // Releasing dispatches onto an online worker guards against cross-task double dispatch on the same nativeSessionId.
  store.setWorkerPresence(() => true);
  coordination.release(rootId);
  const otherRoot = store.createTask("Competing task").taskId;
  const otherChild = store.createTask("Competing step", otherRoot).taskId;
  const duplicate = store.createDispatch({
    taskId: otherChild, workerId: "one", pluginId: "claude-code", goal: "Compete",
    nativeSessionId: targetSession,
    brief: { operation: "reply", workspace, scope: "ws", completion: "done", evidence: "ok" },
  });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /already has active work/);

  // Planning a new step on another task for the busy nativeSessionId is also rejected.
  beginGraph(store, otherRoot, {});
  assert.throws(() => coordination.apply(otherRoot, "submit", {
    steps: [{
      id: "compete", workerId: "one", pluginId: "claude-code", goal: "Compete",
      nativeSessionId: targetSession, dependsOn: [],
      brief: { operation: "reply", workspace, scope: "ws", completion: "done", evidence: "ok" },
    }],
  }), /active work/);
});

test("watcher first resumes an unbound native session via nativeSessionId, then continues via resumeBindingId", async t => {
  const workspace = workspaces[0];
  const initialRequest = "Continue the build fix";
  const followUpRequest = "Now also run the linter in that session";
  const lookup = { workerId: "desk", workspace, pluginId: "claude-code" };
  let recordedBindingId;
  const { center, worker } = await centerFixture(t, {
    sessionFactory: async input => ({
      async prompt(text) {
        const payload = JSON.parse(text);
        if (input.role === "main") {
          const { eventId, body } = payload.routerEvent;
          if (body.text === initialRequest) {
            input.route({ eventId, createTask: { title: initialRequest, brief: { goal: initialRequest, scope: workspace, completion: "fixed", evidence: "output" } } });
          } else if (body.text === followUpRequest && payload.recentTasksWithSessions?.length) {
            input.route({ eventId, forward: [{ taskId: payload.recentTasksWithSessions[0].taskId }] });
          } else {
            input.route({ eventId, answer: "done" });
          }
          return;
        }
        const { taskId, eventId, trigger } = payload.coordination;
        if (trigger.kind === "brief") {
          input.decide({
            taskId, eventId,
            steps: [{
              id: "first-resume", workerId: lookup.workerId, pluginId: lookup.pluginId,
              goal: initialRequest, nativeSessionId: sessionId, dependsOn: [],
              brief: { operation: "reply", workspace, scope: "fix", completion: "fixed", evidence: "build ok" },
            }],
          });
        } else if (trigger.kind === "completed") {
          const step = payload.task.steps.find(s => s.dispatchStatus === "completed" && !s.evidence);
          if (step?.id === "first-resume") recordedBindingId = step.bindings[0]?.bindingId;
          input.decide({
            taskId, eventId,
            accept: [{ id: step.id, evidence: step.resultSummary }],
            finish: { status: "completed", answer: "completed" },
          });
        } else if (trigger.kind === "user_message") {
          const boundStep = payload.task.steps.find(s => s.bindings?.length);
          input.decide({
            taskId, eventId,
            steps: [{
              id: "second-resume", goal: followUpRequest,
              resumeBindingId: boundStep.bindings[0].bindingId, dependsOn: [],
              brief: { operation: "reply", workspace, scope: "lint", completion: "linted", evidence: "lint ok" },
            }],
          });
        }
      },
      dispose() {},
    }),
  });
  const plugins = registration("desk").plugins;
  plugins[0].capabilities.push("reply", "session_append");
  const dispatches = [];
  const desk = await worker("desk", query => query.kind === "list_sessions" ? listing : readResult(query), { plugins });
  desk.ws.on("message", raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== "dispatch") return;
    const d = frame.body;
    dispatches.push(d);
    const bId = randomUUID();
    desk.ws.send(JSON.stringify({ type: "ack", body: { dispatchId: d.dispatchId } }));
    desk.ws.send(JSON.stringify({ type: "started", body: { dispatchId: d.dispatchId, bindingId: bId, harnessSessionRef: sessionId } }));
    desk.ws.send(JSON.stringify({ type: "result", body: { dispatchId: d.dispatchId, status: "completed", summary: d.nativeSessionId ? "build ok" : "lint ok" } }));
  });

  assert.ok(center.pi.postMessage({ requestId: randomUUID(), source: "test", text: initialRequest }).ok);
  await until(() => dispatches.length === 1 && center.store.listRootTasks()[0]?.status === "completed", "first resume completed");
  assert.equal(dispatches[0].nativeSessionId, sessionId);
  assert.equal(dispatches[0].resumeBindingId, undefined);
  assert.ok(recordedBindingId);

  assert.ok(center.pi.postMessage({ requestId: randomUUID(), source: "test", text: followUpRequest }).ok);
  await until(() => dispatches.length === 2 && center.store.listRootTasks()[0]?.status === "completed", "second resume completed");
  assert.equal(dispatches[1].nativeSessionId, undefined);
  assert.equal(dispatches[1].resumeBindingId, recordedBindingId);
  assert.equal(center.store.listRootTasks().length, 1);
});

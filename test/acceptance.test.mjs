// End-to-end acceptance of the router + watcher flow. Deterministic: the Pi sessions
// come from an injected fake session factory and the Worker is a scripted
// WebSocket client speaking the real /worker/ws protocol, so no model or
// harness is involved. Every other layer (HTTP routes, web login and cookie
// auth, /console/events, the TUI ConsoleClient, coordination, catalog,
// router inbox, watcher routing, persistence) is the production code.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { CONSOLE_SUBPROTOCOL } from "../dist/center/console-events.js";
import { ConsoleClient } from "../dist/cli/console-client.js";
import { consoleHistoryPageSchema, consoleOverviewSchema } from "../dist/protocol/console.js";
import { lastSequence, mergeHistory, messageBody } from "../dist/web-static/core.js";

const CLI_TOKEN = "acceptance-cli-token";
const WORKER_ID = "desk";
const WORKER_TOKEN = "acceptance-worker-token";
const HISTORY_PAGE = 100;

async function until(check, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await delay(15);
  }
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

const TERMINAL = ["completed", "failed", "cancelled", "coordination_stalled"];
const activeTasks = payload => payload.tasks.filter(task => !TERMINAL.includes(task.status));

/**
 * Router decision for the scripted scenarios: user messages become a task
 * when nothing is active, otherwise they are forwarded verbatim to the task
 * they hint at (or the single active one). Watcher reports are relayed to the
 * user; progress is acknowledged silently.
 */
function routeScript(payload) {
  const event = payload.routerEvent;
  const base = { eventId: event.eventId };
  if (event.kind === "watcher_report") {
    if (event.body.type === "progress") return base; // silent acknowledgement
    return { ...base, answer: `转述：${event.body.text}` };
  }
  if (event.kind !== "user_message") return { ...base, answer: "已收到" };
  const hinted = event.body.taskHint && payload.tasks.find(task => task.taskId === event.body.taskHint);
  const target = hinted ?? activeTasks(payload)[0];
  if (target && !event.body.newTask) {
    return { ...base, forward: [{ taskId: target.taskId }], answer: "已转告任务" };
  }
  return {
    ...base, answer: "任务已建立",
    createTask: {
      title: event.body.text.slice(0, 60),
      brief: { goal: event.body.text, scope: "workspace", completion: "the work is done", evidence: "the result" },
    },
  };
}

/**
 * Fake Pi session factory. Router prompts are answered through input.route,
 * watcher prompts through input.decide; both callbacks receive the parsed
 * payload. Every prompt is appended to the session file on disk, so reopening
 * a saved file after a restart can be checked against real content.
 */
function fakeFactory({ route = routeScript, decide = () => null }) {
  const state = { created: [], prompts: [], decideErrors: [], routeErrors: [] };
  const factory = async input => {
    const file = input.savedFile ?? join(input.sessionDir, `${input.role}-${input.rootId ?? "router"}-${randomUUID()}.jsonl`);
    mkdirSync(input.sessionDir, { recursive: true });
    const reopenedLines = input.savedFile && existsSync(input.savedFile)
      ? readFileSync(input.savedFile, "utf8").split("\n").filter(Boolean).length : 0;
    state.created.push({ role: input.role, rootId: input.rootId, savedFile: input.savedFile, file, reopenedLines });
    return {
      sessionId: `fake-${input.role}-${state.created.length}`,
      sessionFile: file,
      async prompt(text) {
        appendFileSync(file, JSON.stringify({ role: input.role, length: text.length }) + "\n");
        const payload = JSON.parse(text);
        state.prompts.push({ role: input.role, rootId: input.rootId, text, payload });
        if (payload.routerEvent) {
          const decision = await route(payload);
          if (!decision) return;
          const outcome = input.route(decision);
          if (!outcome.ok) state.routeErrors.push({ kind: payload.routerEvent.kind, message: outcome.error });
        } else {
          const decisions = await decide({ role: input.role, payload });
          for (const decision of [decisions].flat().filter(Boolean)) {
            const outcome = input.decide(decision);
            if (outcome.ok) break;
            state.decideErrors.push({ role: input.role, kind: payload.coordination.trigger.kind, message: outcome.message });
          }
        }
      },
      async abort() {},
      dispose() {},
    };
  };
  return { state, factory };
}

async function bootCenter(t, stateDir, factory, env = {}) {
  withEnv(t, {
    SUPERAGENT_CLI_TOKEN: CLI_TOKEN,
    SUPERAGENT_WORKERS_JSON: JSON.stringify({ [WORKER_ID]: WORKER_TOKEN }),
    SUPERAGENT_WORKER_ID: undefined, SUPERAGENT_WORKER_TOKEN: undefined,
    ...env,
  });
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir, sessionFactory: factory });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await center.close();
  };
  t.after(close);
  return { center, base: `http://127.0.0.1:${center.port}`, close };
}

async function api(base, auth, method, path, body) {
  const headers = { "content-type": "application/json" };
  if (auth.cookie) Object.assign(headers, { cookie: auth.cookie, "x-superagent-web": "1" });
  else headers.authorization = `Bearer ${auth.token}`;
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const cli = { token: CLI_TOKEN };

const WEB_PASSWORD = "acceptance-password-1";
const webPost = (base, path, body, headers = {}) => fetch(`${base}${path}`, {
  method: "POST", headers: { "content-type": "application/json", "x-superagent-web": "1", ...headers },
  body: JSON.stringify(body),
});

/**
 * Independent web login: each tab holds its own session cookie, never the CLI
 * token. The first login on a state dir completes the forced change of the
 * generated initial password (the console stays closed until then).
 */
async function webLogin(base, stateDir) {
  const initialFile = join(stateDir, "initial-password.txt");
  if (existsSync(initialFile)) {
    const initial = readFileSync(initialFile, "utf8").trim();
    const first = await webPost(base, "/web/login", { password: initial });
    assert.equal(first.status, 200);
    const pending = await first.json();
    assert.equal(pending.mustChangePassword, true, "the generated initial password must be changed");
    const blocked = await fetch(`${base}/console`, { headers: { cookie: `superagent_web=${pending.token}` } });
    assert.equal(blocked.status, 403, "console stays closed until the initial password is changed");
    const changed = await webPost(base, "/web/password", { currentPassword: initial, newPassword: WEB_PASSWORD },
      { cookie: `superagent_web=${pending.token}` });
    assert.equal(changed.status, 200);
  }
  const response = await webPost(base, "/web/login", { password: WEB_PASSWORD });
  assert.equal(response.status, 200);
  const { token, mustChangePassword } = await response.json();
  assert.equal(mustChangePassword, false);
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  return { cookie: `superagent_web=${token}` };
}

/**
 * A browser tab running the workbench's dialogue loop: /console/events with
 * only the session cookie, the same loadHistory() algorithm as the workbench
 * client (src/web/client/stream.ts: first page, then after= drained until
 * caught up) and the same mergeHistory.
 */
class WebTab {
  constructor(base, auth, name) {
    Object.assign(this, { base, auth, name });
    this.messages = [];
    this.historyLoaded = false;
    this.invalidations = 0;
    this.fetchedRows = 0;
    this.ready = false;
    this.refreshing = null;
    this.dirty = false;
  }

  connect() {
    this.ready = false;
    const ws = new WebSocket(`${this.base.replace("http", "ws")}/console/events`, [CONSOLE_SUBPROTOCOL], {
      headers: { origin: this.base, cookie: this.auth.cookie },
    });
    this.ws = ws;
    ws.on("error", () => {});
    ws.on("message", raw => {
      const { type } = JSON.parse(String(raw));
      if (type === "ready") this.ready = true;
      if (type === "invalidate") this.invalidations++;
      this.refresh();
    });
    return until(() => this.ready && this.historyLoaded && !this.refreshing, `${this.name} connected`);
  }

  async disconnect() {
    this.ready = false;
    this.ws.terminate();
    // A refresh already in flight would otherwise fetch history "while offline".
    this.dirty = false;
    await this.refreshing;
  }

  refresh() {
    this.dirty = true;
    if (this.refreshing) return;
    this.refreshing = (async () => {
      while (this.dirty) {
        this.dirty = false;
        await this.loadHistory();
      }
    })().finally(() => { this.refreshing = null; });
  }

  async page(query) {
    const { status, body } = await api(this.base, this.auth, "GET", `/console/history?limit=${HISTORY_PAGE}${query}`);
    assert.equal(status, 200);
    const page = consoleHistoryPageSchema.parse(body);
    this.fetchedRows += page.messages.length;
    return page;
  }

  async loadHistory() {
    if (!this.historyLoaded) {
      this.messages = mergeHistory(this.messages, (await this.page("")).messages);
      this.historyLoaded = true;
      return;
    }
    let cursor = lastSequence(this.messages);
    for (;;) {
      const page = await this.page(`&after=${cursor}`);
      this.messages = mergeHistory(this.messages, page.messages);
      const next = lastSequence(page.messages);
      if (!page.hasMore || next <= cursor) break;
      cursor = next;
    }
  }

  post(input) {
    return api(this.base, this.auth, "POST", "/console/messages", messageBody({ requestId: randomUUID(), ...input }));
  }

  close() {
    this.ws?.terminate();
  }
}

/** A scripted Worker on the real /worker/ws protocol. */
class FakeWorker {
  constructor(port, plugins) {
    Object.assign(this, { port, plugins });
    this.instanceId = randomUUID();
    this.journalEpoch = randomUUID();
    this.dispatches = [];
    this.receipts = new Map();
    this.settled = new Set();
    this.errors = [];
  }

  connect(plugins = this.plugins) {
    this.plugins = plugins;
    this.registered = false;
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/worker/ws`, {
      headers: { authorization: `Bearer ${WORKER_TOKEN}`, "x-superagent-worker-id": WORKER_ID },
    });
    this.ws = ws;
    ws.on("error", () => {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "register", body: {
      protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: WORKER_ID, hostname: "desk-host",
      instanceId: this.instanceId, journalEpoch: this.journalEpoch, plugins,
    } })));
    ws.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (ws !== this.ws) return;
      if (frame.type === "registered") this.registered = true;
      if (frame.type === "dispatch" && !this.dispatches.some(d => d.dispatchId === frame.body.dispatchId)) {
        this.dispatches.push(frame.body);
        this.send({ type: "ack", body: { dispatchId: frame.body.dispatchId } });
      }
      if (frame.type === "report_receipt") this.receipts.set(frame.eventId, frame.body);
      if (frame.type === "settled") this.settled.add(frame.dispatchId);
      if (frame.type === "error") this.errors.push(frame.message);
    });
    return until(() => this.registered, "worker registered");
  }

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  async disconnect() {
    const ws = this.ws;
    this.ws = null;
    ws.terminate();
    await delay(20);
  }

  nextDispatch(count) {
    return until(() => this.dispatches.length >= count && this.dispatches[count - 1], `dispatch #${count}`);
  }

  start(dispatch, harnessSessionRef = randomUUID()) {
    const started = { dispatchId: dispatch.dispatchId, bindingId: randomUUID(), harnessSessionRef };
    this.send({ type: "started", body: started });
    return started;
  }

  async report(started, kind, text) {
    const eventId = randomUUID();
    const reportId = randomUUID();
    this.send({ type: "report", eventId, body: {
      bindingId: started.bindingId, harnessSessionRef: started.harnessSessionRef, reportId, kind, body: { text },
    } });
    await until(() => this.receipts.get(eventId), `receipt for ${kind} report`);
    return reportId;
  }

  async result(dispatch, status, summary, reportId) {
    this.send({ type: "result", body: { dispatchId: dispatch.dispatchId, status, summary, ...(reportId && { reportId }) } });
    await until(() => this.settled.has(dispatch.dispatchId), `settled ${dispatch.dispatchId}`);
  }

  close() {
    this.ws?.terminate();
  }
}

const brief = (operation, scope) => ({ operation, scope, completion: "the requested fact is reported", evidence: "an excerpt" });
const CLAUDE_PLUGIN = {
  id: "claude-code", capabilities: ["review", "test", "reply", "resume", "context"], source: { kind: "local" },
  harness: { name: "claude-code" },
  contexts: [
    { kind: "workspace", path: "/srv/project", readable: true, resumable: true, writable: false },
    { kind: "workspace", path: "/srv/secret", readable: true, resumable: true, writable: false },
  ],
};
const AUX_PLUGIN = { id: "aux-reviewer", capabilities: ["review"], source: { kind: "local" } };

const triggerOf = prompt => prompt.payload.coordination.trigger;
const mainAnswers = list => list.filter(m => m.role === "assistant").length;

test("two web tabs and a TUI share the main conversation in one order, exactly once after reconnect", { timeout: 60000 }, async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-accept-windows-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { state, factory } = fakeFactory({
    decide: ({ payload }) => {
      const { taskId, eventId, trigger } = payload.coordination;
      const text = typeof trigger.body === "string" ? trigger.body : trigger.body.text;
      return { taskId, eventId, finish: { status: "completed", answer: `watcher 完成：${text}` } };
    },
  });
  const { center, base } = await bootCenter(t, stateDir, factory);

  const tabA = new WebTab(base, await webLogin(base, stateDir), "tab A");
  const tabB = new WebTab(base, await webLogin(base, stateDir), "tab B");
  assert.notEqual(tabA.auth.cookie, tabB.auth.cookie, "two independent web sessions");
  const tui = new ConsoleClient({ baseUrl: base, token: CLI_TOKEN }, "pi-tui-accept");
  t.after(() => { tabA.close(); tabB.close(); tui.stop(); });
  tui.start();
  await Promise.all([tabA.connect(), tabB.connect(),
    until(() => tui.state.connection === "online", "TUI online")]);

  // (a) A web message reaches the other tab and the TUI with its source, in
  // the single global main stream (taskId is null there).
  const webText = "网页标签 A：请总结今天的任务";
  const posted = await tabA.post({ text: webText, target: "new" });
  assert.equal(posted.status, 202);
  const hasWebText = list => list.some(m => m.text === webText && m.source === "web" && m.taskId === null);
  await until(() => hasWebText(tabB.messages) && hasWebText(tui.state.messages) && hasWebText(tabA.messages),
    "web message visible in tab B and TUI", 5000);
  assert.ok(tabB.invalidations > 0, "tab B refetched because of an invalidate push");
  const answers = n => list => mainAnswers(list) >= n;
  await until(() => [tabA.messages, tabB.messages, tui.state.messages].every(answers(1)), "first router answer everywhere");

  // (b) The TUI types /new then speaks; both tabs show the messages in the
  // same global stream. /new is a target hint for the router, nothing more.
  tui.submit("TUI：新开第二个任务", { newTask: true });
  const tuiText = "TUI 对第二个任务的补充说明";
  tui.submit(tuiText);
  const hasTuiText = list => list.some(m => m.text === tuiText && m.source === "pi-tui-accept" && m.taskId === null);
  await until(() => hasTuiText(tabA.messages) && hasTuiText(tabB.messages), "TUI message visible in both tabs", 5000);

  // (c) Disconnect tab B and the TUI's socket; traffic continues meanwhile.
  await tabB.disconnect();
  const invalidationsBefore = tabB.invalidations;
  tui.socket.terminate();
  for (const text of ["离线期间消息 1", "离线期间消息 2"]) {
    assert.equal((await tabA.post({ text })).status, 202);
  }
  const inboxDrained = () => center.store.nextRouterEvent() === null;
  await until(inboxDrained, "router inbox drained");
  await until(() => tabA.messages.some(m => m.text === "离线期间消息 2"), "offline-period messages in tab A");
  assert.equal(tabB.invalidations, invalidationsBefore, "a disconnected tab receives nothing");
  assert.ok(!tabB.messages.some(m => m.text === "离线期间消息 1"));
  await tabB.connect();
  await until(() => tui.state.connection === "online" && tui.state.messages.some(m => m.text === "离线期间消息 2"),
    "TUI reconnected and caught up");
  await until(() => tabB.messages.some(m => m.text === "离线期间消息 2"), "tab B caught up through after=");

  // A deliberately overlapping replay (cursor rewound) must not duplicate.
  const rewound = await tabB.page(`&after=${Math.max(0, lastSequence(tabB.messages) - 4)}`);
  assert.ok(rewound.messages.length >= 3, "the replay overlaps already-shown messages");
  tabB.messages = mergeHistory(tabB.messages, rewound.messages);

  await until(inboxDrained, "router inbox drained at the end");
  const server = consoleHistoryPageSchema.parse((await api(base, cli, "GET", `/console/history?limit=${HISTORY_PAGE}`)).body).messages;
  const view = list => list.map(m => `${m.sequence}|${m.taskId}|${m.role}|${m.text}`);
  for (const [name, list] of [["tab A", tabA.messages], ["tab B", tabB.messages], ["TUI", tui.state.messages]]) {
    const sequences = list.map(m => m.sequence);
    assert.equal(new Set(sequences).size, sequences.length, `${name}: every message exactly once`);
    assert.deepEqual(view(list), view(server), `${name}: identical content and order to the center history`);
  }
  assert.ok(server.every(m => m.taskId === null), "the main stream is the single global conversation");
  assert.ok(server.some(m => m.role === "assistant"), "the router answered in the main stream");
  assert.deepEqual(state.decideErrors, []);
  assert.deepEqual(state.routeErrors, []);
});

test("disabling a plugin or revoking a declaration updates the Web catalog and the router/watcher directories", { timeout: 60000 }, async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-accept-catalog-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const planOn = new Map(); // task key text -> pluginId the fake watcher tries
  const { state, factory } = fakeFactory({
    decide: ({ payload }) => {
      const { taskId, eventId, trigger } = payload.coordination;
      if (trigger.kind !== "brief") {
        return { taskId, eventId, finish: { status: "completed", answer: "处理完毕" } };
      }
      const key = trigger.body.userText ?? "";
      const pluginId = planOn.get(key) ?? "claude-code";
      return [
        { taskId, eventId, steps: [{ id: "look", workerId: WORKER_ID, pluginId, goal: key, brief: brief("review", "/srv/project"), dependsOn: [] }] },
        { taskId, eventId, finish: { status: "failed", answer: `无法使用 ${pluginId}` } },
      ];
    },
  });
  const { center, base } = await bootCenter(t, stateDir, factory);
  const worker = new FakeWorker(center.port, [CLAUDE_PLUGIN, AUX_PLUGIN]);
  t.after(() => worker.close());
  await worker.connect();
  const web = await webLogin(base, stateDir);
  const catalog = async () => (await api(base, web, "GET", "/console/catalog")).body;
  const pluginIn = (tree, id) => tree.devices.find(d => d.workerId === WORKER_ID)?.plugins.find(p => p.id === id);
  const watcherDirectoryOf = prompt => prompt.payload.workers.find(w => w.workerId === WORKER_ID);
  const watcherPrompts = () => state.prompts.filter(p => p.role === "watcher");
  const routerPrompts = () => state.prompts.filter(p => p.role === "main");
  const ask = async (text, pluginId) => {
    if (pluginId) planOn.set(text, pluginId);
    const before = watcherPrompts().length;
    const { status } = await api(base, web, "POST", "/console/messages", messageBody({ requestId: randomUUID(), text, target: "new" }));
    assert.equal(status, 202);
    await until(() => watcherPrompts().length > before, `watcher prompt for ${text}`);
    return { prompt: watcherPrompts().at(-1) };
  };

  let tree = await catalog();
  assert.equal(tree.devices[0].online, true);
  assert.equal(pluginIn(tree, "claude-code").disabled, false);
  assert.ok(pluginIn(tree, AUX_PLUGIN.id));

  // Disable through the console route (web session).
  const disabled = await api(base, web, "POST", `/console/plugins/${WORKER_ID}/claude-code/disable`);
  assert.deepEqual(disabled.body, { workerId: WORKER_ID, pluginId: "claude-code", disabled: true });
  tree = await catalog();
  assert.equal(pluginIn(tree, "claude-code").disabled, true);
  assert.equal(pluginIn(tree, "claude-code").statusNote, "disabled by user");
  const blocked = await ask("请检查工作区（插件已停用）");
  // The watcher directory drops the disabled plugin's full declaration…
  assert.deepEqual(watcherDirectoryOf(blocked.prompt).plugins.map(p => p.id), [AUX_PLUGIN.id],
    "the watcher directory no longer offers the disabled plugin");
  // …and the router directory reflects the same enabled plugins with full context declarations.
  const routerPrompt = routerPrompts().find(p => p.payload.routerEvent.body.text === "请检查工作区（插件已停用）");
  assert.deepEqual(
    routerPrompt.payload.workers.find(w => w.workerId === WORKER_ID).plugins.map(p => p.id),
    [AUX_PLUGIN.id],
    "the router directory omits disabled plugins too",
  );
  await until(() => state.decideErrors.length > 0, "planning on the disabled plugin rejected");
  assert.match(state.decideErrors.at(-1).message, /claude-code on worker desk is disabled by user/);
  assert.equal(worker.dispatches.length, 0, "no dispatch reached the disabled plugin");

  // Enable restores catalog, directory and dispatch.
  assert.equal((await api(base, web, "POST", `/console/plugins/${WORKER_ID}/claude-code/enable`)).body.disabled, false);
  assert.equal(pluginIn(await catalog(), "claude-code").disabled, false);
  const errorsBefore = state.decideErrors.length;
  const restored = await ask("请检查工作区（已恢复）");
  assert.deepEqual(watcherDirectoryOf(restored.prompt).plugins.map(p => p.id).sort(), ["aux-reviewer", "claude-code"]);
  assert.equal(state.decideErrors.length, errorsBefore, "planning on the re-enabled plugin is accepted");
  const [dispatch] = [await worker.nextDispatch(1)];
  assert.equal(dispatch.pluginId, "claude-code");

  // Revocation: the Worker re-registers without the aux plugin and without
  // the /srv/secret workspace. Catalog, directory and session routes follow.
  const sessionsRoute = workspace => `/console/catalog/sessions?${new URLSearchParams({ workerId: WORKER_ID, workspace })}`;
  await worker.disconnect();
  await worker.connect([{ ...CLAUDE_PLUGIN, contexts: [CLAUDE_PLUGIN.contexts[0]] }]);
  tree = await catalog();
  assert.equal(pluginIn(tree, AUX_PLUGIN.id), undefined, "revoked plugin is gone from the catalog");
  assert.deepEqual(pluginIn(tree, "claude-code").contexts.map(c => c.path), ["/srv/project"], "revoked workspace is gone");
  assert.equal((await api(base, web, "GET", sessionsRoute("/srv/secret"))).status, 404, "revoked workspace is no longer browsable");
  const revoked = await ask("请用辅助插件检查", AUX_PLUGIN.id);
  const directory = watcherDirectoryOf(revoked.prompt);
  assert.deepEqual(directory.plugins.map(p => p.id), ["claude-code"], "the watcher directory drops the revoked plugin");
  // Workspaces are level two of progressive routing: the index only counts them.
  assert.equal(directory.workspaceCount, 1, "and the revoked workspace");
  await until(() => state.decideErrors.length > errorsBefore, "planning on the revoked plugin rejected");
  assert.match(state.decideErrors.at(-1).message, /choose a plugin with the required capabilities/);
});

/**
 * The scripted dispatched task used for the watcher checks and the
 * main-context measurement. The router is the default script; the watcher
 * plans one step on the worker, relays the native question, forwards user
 * replies to the asking binding and finishes on completion.
 */
const MARKERS = ["WORKER-QUESTION-DETAIL", "WORKER-RESULT-DETAIL", "README-LINE-1", "WORKER-BLOCKED-DETAIL"];

function scriptedWatcherDecide({ payload }) {
  const { taskId, eventId, trigger } = payload.coordination;
  const base = { taskId, eventId };
  const replies = payload.task.steps.filter(step => step.id.startsWith("reply-")).length;
  switch (trigger.kind) {
    case "brief":
      return { ...base, steps: [{ id: "exec", workerId: WORKER_ID, pluginId: "claude-code", goal: "读取 README 第一行并汇报",
        brief: brief("review", "/srv/project"), dependsOn: [] }] };
    case "question":
    case "blocked":
      return { ...base, waiting: { question: "执行端想确认读取哪个分支", bindingId: trigger.source.bindingId } };
    case "user_reply":
      return { ...base, steps: [{ id: `reply-${replies + 1}`, goal: trigger.body.text, resumeBindingId: trigger.body.bindingId,
        brief: brief("reply", "the bound session"), dependsOn: [] }] };
    case "completed": {
      const evidence = trigger.body.summary.replace(/^WORKER-RESULT-DETAIL\s*/, "");
      const accept = payload.task.steps.filter(step => !step.evidence && !step.cancelled).map(step => ({ id: step.id, evidence }));
      return { ...base, accept, finish: { status: "completed", answer: "已完成，README 已核对" } };
    }
    case "user_message":
      return { ...base, answer: `watcher 已记录补充：${trigger.body.text}` };
    case "user_change":
      return { ...base,
        waiting: { question: "原生会话里改口了，如何继续？", bindingId: trigger.source.bindingId },
        report: { type: "escalation", text: "用户在原生会话里改口，需要整体判断" } };
    default:
      return { ...base, answer: `watcher 已收到 ${trigger.kind}` };
  }
}

async function runScriptedTask(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-accept-watcher-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { state, factory } = fakeFactory({ decide: scriptedWatcherDecide });
  const booted = await bootCenter(t, stateDir, factory);
  const { center, base } = booted;
  const worker = new FakeWorker(center.port, [CLAUDE_PLUGIN]);
  t.after(() => worker.close());
  await worker.connect();
  const web = await webLogin(base, stateDir);
  const overview = async () => consoleOverviewSchema.parse((await api(base, web, "GET", "/console")).body);

  // 1. Web submits a new task; the router creates it and the watcher plans
  // one step on the worker.
  const submitted = await api(base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "请读取 README 第一行", target: "new" }));
  assert.equal(submitted.status, 202);
  const first = await worker.nextDispatch(1);
  const rootId = center.store.listRootTasks()[0].taskId;
  // 2. The native session asks a question; the worker reports it and waits.
  const startedFirst = worker.start(first);
  const questionReport = await worker.report(startedFirst, "question", "WORKER-QUESTION-DETAIL 读 main 还是 dev 分支？");
  await worker.result(first, "waiting", "WORKER-QUESTION-DETAIL 读 main 还是 dev 分支？", questionReport);
  // 3. The user answers on the web; the reply returns to the asking binding.
  const { questions } = await until(async () => {
    const value = await overview();
    return value.questions.length === 1 && value;
  }, "question visible to the web");
  assert.equal((await api(base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "读 main 分支", target: rootId, questionId: questions[0].id }))).status, 202);
  const second = await worker.nextDispatch(2);
  assert.equal(second.resumeBindingId, startedFirst.bindingId, "the answer goes back to the native session that asked");
  assert.equal(second.goal, "读 main 分支", "verbatim user reply");
  const startedSecond = worker.start(second, startedFirst.harnessSessionRef);
  await worker.result(second, "completed", "WORKER-RESULT-DETAIL README-LINE-1=Superagent");
  await until(() => center.store.getTask(rootId).status === "completed", "task completed");
  // 4. A follow-up console message after completion goes through the router;
  // the scripted router creates no second task here because the target hint
  // forwards it onto the finished task's graph only when asked. This script
  // uses the default router, which forwards to the single known task.
  assert.equal((await api(base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "谢谢，现在进展如何？", target: rootId }))).status, 202);
  await until(() => state.prompts.some(p => p.role === "watcher" && triggerOf(p).kind === "user_message"),
    "follow-up forwarded to the watcher");
  await until(() => center.pi.snapshot(rootId).events.find(e => e.kind === "user_message")?.processed, "follow-up answered");
  assert.deepEqual(state.decideErrors, [], "every scripted decision was accepted");
  assert.deepEqual(state.routeErrors, [], "every scripted route was accepted");
  const mainChars = state.prompts.filter(p => p.role === "main").reduce((sum, p) => sum + p.text.length, 0);
  return { stateDir, state, booted, worker, web, rootId, startedSecond, overview, mainChars };
}

test("the watcher keeps execution details out of the main session, forwards verbatim, persists and reopens", { timeout: 60000 }, async t => {
  const run = await runScriptedTask(t);
  const { state, rootId, booted, worker } = run;
  const center = booted.center;
  const mainPrompts = () => state.prompts.filter(p => p.role === "main");
  const watcherPrompts = () => state.prompts.filter(p => p.role === "watcher");

  // User messages only enter the router; the watcher owns every coordination
  // event. The router never sees a step-planning request or a report body.
  assert.deepEqual(watcherPrompts().map(p => triggerOf(p).kind), ["brief", "question", "user_reply", "completed", "user_message"]);
  assert.ok(mainPrompts().every(p => p.payload.routerEvent), "main prompts are router events only");
  assert.ok(mainPrompts().some(p => p.payload.routerEvent.kind === "user_message"), "the router saw the user messages");
  assert.ok(mainPrompts().some(p => p.payload.routerEvent.kind === "watcher_report"), "and the watcher reports");
  for (const prompt of mainPrompts()) {
    for (const marker of MARKERS) assert.ok(!prompt.text.includes(marker), `main prompt leaks ${marker}`);
  }
  assert.ok(watcherPrompts().some(p => p.text.includes("WORKER-QUESTION-DETAIL")), "the watcher sees the worker question");
  assert.ok(watcherPrompts().some(p => p.text.includes("WORKER-RESULT-DETAIL")), "the watcher sees the worker result");

  // The router still knows where the task stands — through summaries only.
  const taskView = mainPrompts().at(-1).payload.tasks.find(task => task.taskId === rootId);
  assert.equal(taskView.status, "completed");
  assert.deepEqual(taskView.steps.map(step => [step.id, step.state]), [["exec", "completed"], ["reply-1", "completed"]]);
  assert.ok(taskView.steps.every(step => !("resultSummary" in step) && !("evidence" in step)), "no result summaries or evidence");
  assert.equal(taskView.lastWatcherReport.type, "done");

  // The question report reached the main stream as a user-visible relay, and
  // the question-card reply went straight back to the original binding.
  const mainHistory = consoleHistoryPageSchema.parse((await api(booted.base, cli, "GET", `/console/history?limit=100`)).body);
  assert.ok(mainHistory.messages.some(m => m.role === "assistant" && m.text.includes("执行端想确认读取哪个分支")),
    "the router relayed the question report into the main conversation");
  const taskHistory = consoleHistoryPageSchema.parse((await api(booted.base, cli, "GET", `/console/history?taskId=${rootId}&limit=100`)).body);
  assert.ok(taskHistory.messages.some(m => m.kind === "question" && m.text === "执行端想确认读取哪个分支"), "task flow keeps the question");
  assert.ok(taskHistory.messages.some(m => m.text === "读 main 分支"), "and the user's answer");

  // forward preserved the user text verbatim in the graph event.
  const forwarded = center.pi.snapshot(rootId).events.find(e => e.kind === "user_message");
  assert.equal(forwarded.body.text, "谢谢，现在进展如何？", "forward attaches the verbatim user text");

  // Watcher session persistence.
  const savedFile = center.store.getMeta(`watcher.${rootId}`);
  assert.ok(savedFile && existsSync(savedFile), "the watcher session file is persisted on disk");
  assert.ok(savedFile.startsWith(join(run.stateDir, "pi-sessions", "watchers")));
  assert.notEqual(savedFile, center.store.getMeta("pi.sessionFile"), "watcher and router use separate session files");
  assert.deepEqual((await run.overview()).tasks.find(task => task.taskId === rootId).watcher.state, "active");

  // Reverse sync: a user change inside the native session reaches the watcher
  // and never wakes the router by itself.
  const mainsBefore = mainPrompts().length;
  const routerEventsBefore = center.store.routerEventsSince(50).filter(e => e.kind === "user_message").length;
  await worker.report(run.startedSecond, "user_change", "WORKER-BLOCKED-DETAIL 用户在原生会话里改口了");
  await until(() => watcherPrompts().some(p => triggerOf(p).kind === "user_change"), "user_change delivered to the watcher");
  await until(() => center.pi.snapshot(rootId).events.find(e => e.kind === "user_change")?.processed, "user_change consumed");
  // The only new router traffic is the escalation watcher_report; no
  // user_message inbox event was created for the native change.
  assert.equal(center.store.routerEventsSince(50).filter(e => e.kind === "user_message").length, routerEventsBefore,
    "native user_change never becomes a router user_message");
  await until(() => mainPrompts().some(p => p.payload.routerEvent.kind === "watcher_report"
    && p.payload.routerEvent.body.type === "escalation"), "router woken only by the escalation report");
  for (const prompt of mainPrompts().slice(mainsBefore)) {
    for (const marker of MARKERS) assert.ok(!prompt.text.includes(marker), `escalation-time main prompt leaks ${marker}`);
  }

  // Restart: the same watcher session file is reopened, not replaced, and the
  // router inbox recovers. Count the persisted lines only once the watcher is
  // idle — prompts keep appending while turns are in flight.
  await until(() => center.pi.snapshot(rootId).events.every(e => e.processed || !e.wake), "watcher idle before restart");
  await until(() => center.store.nextRouterEvent() === null, "router inbox drained before restart");
  const watcherLines = readFileSync(savedFile, "utf8").split("\n").filter(Boolean).length;
  await booted.close();
  const { state: after, factory } = fakeFactory({ decide: scriptedWatcherDecide });
  const rebooted = await bootCenter(t, run.stateDir, factory);
  await worker.disconnect();
  const reconnected = new FakeWorker(rebooted.center.port, [CLAUDE_PLUGIN]);
  Object.assign(reconnected, { instanceId: worker.instanceId, journalEpoch: worker.journalEpoch });
  t.after(() => reconnected.close());
  await reconnected.connect();
  const web = await webLogin(rebooted.base, run.stateDir); // web sessions are memory-only
  // The blocked-step question is pending again after the restart; answering
  // the card dispatches back onto the asking binding.
  const { body: overviewBody } = await api(rebooted.base, web, "GET", "/console");
  const question = consoleOverviewSchema.parse(overviewBody).questions.find(q => q.taskId === rootId);
  assert.ok(question, "the pending question survived the restart");
  assert.equal((await api(rebooted.base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "先只处理本任务", target: rootId, questionId: question.id }))).status, 202);
  const replay = await until(() => reconnected.dispatches.find(d => d.goal === "先只处理本任务"), "post-restart reply dispatch");
  assert.equal(replay.resumeBindingId, run.startedSecond.bindingId, "post-restart reply returns to the blocked binding");
  const reopened = after.created.find(record => record.role === "watcher" && record.rootId === rootId);
  assert.ok(reopened, "the watcher was recreated after restart");
  assert.equal(reopened.savedFile, savedFile, "with the persisted session file");
  assert.equal(reopened.reopenedLines, watcherLines, "and its earlier context still on disk");
  assert.equal(rebooted.center.store.getMeta(`watcher.${rootId}`), savedFile);
  assert.ok(!after.prompts.some(p => p.role === "main" && p.payload.coordination), "the main session never plans");
});

test("watcher failure rebuilds once, then stalls the task and reports to the router; restart recovers the inbox", { timeout: 60000 }, async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-accept-failure-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  // The watcher never commits a decision; the router relays reports.
  const { state, factory } = fakeFactory({ decide: () => null });
  const booted = await bootCenter(t, stateDir, factory);
  const { center, base } = booted;
  const web = await webLogin(base, stateDir);
  assert.equal((await api(base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "建立一个会失败的任务", target: "new" }))).status, 202);
  const rootId = await until(() => center.store.listRootTasks()[0]?.taskId, "task created");

  // First failure: the watcher is rebuilt with a fresh session file; the old
  // file is kept on disk for audit. With a silent watcher both failures can
  // unfold within milliseconds, so the evidence is the creation log, not the
  // mutable session-file meta.
  await until(() => center.store.getTask(rootId).status === "coordination_stalled", "task stalled");
  await until(() => center.store.getMeta(`watcher.${rootId}.rebuilt`), "watcher marked rebuilt");
  const watcherCreations = state.created.filter(record => record.role === "watcher" && record.rootId === rootId);
  assert.equal(watcherCreations.length, 2, "the watcher was created once, then rebuilt once");
  assert.equal(watcherCreations[0].savedFile, null, "the first creation starts fresh");
  assert.equal(watcherCreations[1].savedFile, null, "the rebuild also starts from a fresh file");
  assert.notEqual(watcherCreations[1].file, watcherCreations[0].file, "a different session file");
  assert.ok(existsSync(watcherCreations[0].file), "the original session file is kept for audit");

  // Second failure stalls the task terminally and the router is told.
  const watcherRow = consoleOverviewSchema.parse((await api(base, web, "GET", "/console")).body)
    .tasks.find(task => task.taskId === rootId).watcher;
  assert.equal(watcherRow.state, "failed");
  assert.equal(watcherRow.lastReport.type, "failed");
  await until(() => center.store.routerEventsSince(50).some(e => e.kind === "watcher_report" && e.body.type === "failed"),
    "failed report in the router inbox");
  await until(() => state.prompts.some(p => p.role === "main" && p.payload.routerEvent.kind === "watcher_report"
    && p.payload.routerEvent.body.type === "failed"), "router asked about the failure");
  const mainHistory = consoleHistoryPageSchema.parse((await api(base, cli, "GET", "/console/history?limit=100")).body);
  assert.ok(mainHistory.messages.some(m => m.role === "assistant"), "the router answered the user about the failure");
  // No decision was ever committed and no main takeover happened.
  assert.ok(state.prompts.filter(p => p.role === "main").every(p => !p.payload.coordination), "the main session never plans");

  // Restart with a sane watcher: the stalled task stays stalled (terminal),
  // and a fresh user message still routes — the inbox recovered.
  await booted.close();
  const rebootedFactory = fakeFactory({ decide: scriptedWatcherDecide });
  const rebooted = await bootCenter(t, stateDir, rebootedFactory.factory);
  assert.equal(rebooted.center.store.getTask(rootId).status, "coordination_stalled", "the stall is terminal across restart");
  const webAfter = await webLogin(rebooted.base, stateDir); // web sessions are memory-only
  assert.equal((await api(rebooted.base, webAfter, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "重启后的新消息", target: "new" }))).status, 202);
  await until(() => rebooted.center.store.listRootTasks().length >= 2, "post-restart message creates a task through the router");
  await until(() => rebooted.center.store.nextRouterEvent() === null, "inbox drains after restart");
});

test("worker report bodies never enter the router prompts", { timeout: 60000 }, async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m2-accept-context-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { state, factory } = fakeFactory({ decide: scriptedWatcherDecide });
  const booted = await bootCenter(t, stateDir, factory);
  const worker = new FakeWorker(booted.center.port, [CLAUDE_PLUGIN]);
  t.after(() => worker.close());
  await worker.connect();
  const web = await webLogin(booted.base, stateDir);
  await api(booted.base, web, "POST", "/console/messages",
    messageBody({ requestId: randomUUID(), text: "请读取 README 第一行", target: "new" }));
  const first = await worker.nextDispatch(1);
  const started = worker.start(first);
  const report = await worker.report(started, "question", "WORKER-QUESTION-DETAIL 读 main 还是 dev 分支？");
  await worker.result(first, "waiting", "WORKER-QUESTION-DETAIL 读 main 还是 dev 分支？", report);
  await until(() => state.prompts.some(p => p.role === "main" && p.payload.routerEvent.kind === "watcher_report"),
    "router informed of the question");
  const leaked = state.prompts.filter(p => p.role === "main")
    .reduce((total, p) => total + MARKERS.filter(marker => p.text.includes(marker)).length, 0);
  assert.equal(leaked, 0, "worker report bodies never enter the main context");
});

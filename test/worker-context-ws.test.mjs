import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { CenterStore } from "../dist/center/store.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const workerId = "context-worker";
const token = "context-token";

async function until(check, label) {
  // Generous deadline: the full-suite run spawns many worker child processes
  // in parallel and registration can be slow under load.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function userLine(text) {
  return JSON.stringify({ type: "user", message: { role: "user", content: text } });
}

function assistantLine(blocks) {
  return JSON.stringify({ type: "assistant", message: { role: "assistant", content: blocks } });
}

// Relay-based fixture: the worker connects through a WS relay in front of the
// real center hub, so the test can splice context_query frames into the
// center-to-worker stream (the hub's own query-sending API is the center-side
// merge task's scope) and capture context_result frames through the hub's
// onContextResult hook. The worker runs as a real child process with an
// isolated HOME carrying a fake ~/.claude/projects tree.
async function relayFixture(t) {
  const directory = realpathSync(mkdtempSync("/tmp/sa-context-relay-"));
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace);
  const home = path.join(directory, "home");
  mkdirSync(home, { recursive: true });

  const store = new CenterStore(path.join(directory, "center"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  const contextResults = new Map();
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, candidate) => id === workerId && candidate === token,
    onContextResult: (requestId, body) => contextResults.set(requestId, body),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  const relayUrl = `ws://127.0.0.1:${relay.address().port}/worker/ws`;
  const downstreams = new Set();
  relay.on("connection", (downstream, req) => {
    downstreams.add(downstream);
    const upstream = new WebSocket(`ws://127.0.0.1:${server.address().port}/worker/ws`, {
      headers: { Authorization: req.headers.authorization, "X-Superagent-Worker-Id": req.headers["x-superagent-worker-id"] },
    });
    const queued = [];
    downstream.on("message", data => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data.toString());
      else queued.push(data.toString());
    });
    upstream.on("open", () => { for (const frame of queued) upstream.send(frame); });
    upstream.on("message", data => downstream.send(data.toString()));
    upstream.on("close", () => downstream.terminate());
    downstream.on("close", () => { downstreams.delete(downstream); upstream.terminate(); });
    upstream.on("error", () => downstream.terminate());
  });

  const stateDir = path.join(directory, "worker-state");
  let child;
  let stderr = "";
  function startWorker() {
    child = spawn(process.execPath, [workerEntry, "run"], {
      env: {
        ...process.env, HOME: home,
        SUPERAGENT_WS_URL: relayUrl, SUPERAGENT_WORKER_ID: workerId,
        SUPERAGENT_WORKER_TOKEN: token, SUPERAGENT_WORKSPACE: workspace,
        SUPERAGENT_STATE_DIR: stateDir, SUPERAGENT_PLUGINS: "claude-code", SUPERAGENT_PLUGIN_PATHS: new URL("../node_modules/@cross-device-superagent/claude-code-worker-context", import.meta.url).pathname, SUPERAGENT_CLAUDE_BIN: "unused-claude",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
  }

  function injectCenterFrame(frame) {
    // Splice a center-to-worker message into every live downstream socket, as
    // if the hub had sent it.
    for (const downstream of downstreams) downstream.send(JSON.stringify(frame));
  }

  // Queries are idempotent reads, so the test resends until the worker picks
  // one up. This absorbs the registration race: the hub reports the worker
  // online slightly before the worker client processes its own "registered"
  // frame, and a query arriving in that window would terminate the not-yet-
  // ready socket. Real centers only send queries through the hub after
  // registration completes, so the resend loop emulates that ordering.
  async function queryContext(requestId, query, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (contextResults.has(requestId)) return contextResults.get(requestId);
      injectCenterFrame({ type: "context_query", requestId, query });
      await delay(150);
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
    for (const peer of relay.clients) peer.terminate();
    await new Promise(resolve => relay.close(resolve));
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    workspace, home, directory, contextResults, transport, injectCenterFrame, queryContext, startWorker, store,
    get child() { return child; },
    get stderr() { return stderr; },
    workerOffline() { return !transport.online(workerId); },
    disconnect() { for (const downstream of downstreams) downstream.terminate(); },
  };
}

function seedSession(home, workspace, sessionId, lines) {
  const slug = workspace.replace(/[^A-Za-z0-9]/g, "-");
  const dir = path.join(home, ".claude", "projects", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

test("list_sessions and read_session round-trip over the live worker socket", async t => {
  const f = await relayFixture(t);
  const sessionId = randomUUID();
  seedSession(f.home, f.workspace, sessionId, [
    userLine("relay integration title"),
    assistantLine([{ type: "text", text: "reply body" }, { type: "tool_use", name: "Bash" }]),
  ]);
  f.startWorker();
  await until(() => f.transport.online(workerId) || f.child?.exitCode !== null, "worker online");
  assert.equal(f.child.exitCode, null, f.stderr);
  // The registration advertises the context capability and the workspace
  // context declaration that the query gate enforces.
  const registered = f.store.getWorker(workerId);
  const claudePlugin = registered.plugins.find(entry => entry.id === "claude-code");
  assert.ok(claudePlugin.capabilities.includes("context"), "context capability registered");

  const listId = randomUUID();
  const list = await f.queryContext(listId, { kind: "list_sessions", workspace: f.workspace }, "list_sessions result");
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].sessionId, sessionId);
  assert.equal(list.sessions[0].title, "relay integration title");
  assert.equal(list.sessions[0].resumable, true);

  const readId = randomUUID();
  const read = await f.queryContext(readId,
    { kind: "read_session", workspace: f.workspace, sessionId, limitBytes: 4096 }, "read_session result");
  assert.equal(read.sessionId, sessionId);
  assert.match(read.excerpt, /\[user\] relay integration title/);
  assert.match(read.excerpt, /\[tool: Bash\]/);
  assert.equal(read.sourceFormat, "claude-code-jsonl");

  // Unauthorized workspace: rejected without touching the plugin.
  const deniedId = randomUUID();
  const denied = await f.queryContext(deniedId,
    { kind: "list_sessions", workspace: path.join(f.directory, "workspace-evil") }, "unauthorized rejection");
  assert.match(denied.error, /not authorized/);

  // Path traversal in the session id never reaches the filesystem layer
  // because the schema itself rejects the frame — the worker simply never
  // answers an invalid frame (the socket client terminates on parse failure
  // is the center's problem; here we only send schema-valid frames). A valid
  // UUID with no transcript yields an error body instead.
  const missingId = randomUUID();
  const missing = await f.queryContext(missingId,
    { kind: "read_session", workspace: f.workspace, sessionId: randomUUID() }, "missing session error");
  assert.match(missing.error, /ENOENT/);

  // The worker process survives all of the above and stays responsive.
  const aliveId = randomUUID();
  await f.queryContext(aliveId, { kind: "list_sessions", workspace: f.workspace }, "worker alive after errors");
  assert.equal(f.child.exitCode, null);
});

test("a disconnect recovery leaves the context query worker operational", async t => {
  const f = await relayFixture(t);
  const sessionId = randomUUID();
  seedSession(f.home, f.workspace, sessionId, [userLine("disconnect resilience")]);
  f.startWorker();
  await until(() => f.transport.online(workerId), "worker online");
  const first = await f.queryContext(randomUUID(), { kind: "list_sessions", workspace: f.workspace }, "first result");
  assert.equal(first.sessions.length, 1);

  f.disconnect();
  await until(() => f.workerOffline(), "worker disconnected");
  await until(() => f.transport.online(workerId), "worker reconnected");

  const second = await f.queryContext(randomUUID(), { kind: "list_sessions", workspace: f.workspace }, "post-disconnect result");
  assert.equal(second.sessions.length, 1);
  assert.equal(f.child.exitCode, null);
});

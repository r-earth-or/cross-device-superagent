import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { WebSocketServer } from "ws";
import { ConsoleClient } from "../dist/cli/console-client.js";

async function until(check, description) {
  const end = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < end, description);
    await delay(15);
  }
}

test("a focused terminal keeps global history across pagination, reconnect and creation of a new task", async t => {
  const token = randomUUID();
  const primary = randomUUID();
  const fresh = randomUUID();
  const otherTask = randomUUID();
  const ledger = new Map();
  const received = [];
  const history = [];
  const ws = new WebSocketServer({ noServer: true });
  const endpoint = createServer(async (req, res) => {
    const send = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== "Bearer " + token) return send({}, 401);
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/console") return send({
      agent: { ready: true, sessionId: "main", unavailableReason: null }, workers: [], tasks: [],
      counts: { onlineWorkers: 0, runningTasks: 0, pendingQuestions: 0 }, questions: [], defaultTaskId: primary,
    });
    if (url.pathname === "/console/history") {
      const p = url.searchParams;
      const forward = p.has("after");
      const rows = history.filter(m => (!p.has("taskId") || p.get("taskId") === m.taskId) &&
        (!p.has("before") || m.sequence < Number(p.get("before"))) &&
        (!forward || m.sequence > Number(p.get("after"))));
      const messages = forward ? rows.slice(0, 50) : rows.slice(-50);
      return send({ messages, hasMore: rows.length > messages.length, nextBefore: messages[0]?.sequence ?? null });
    }
    if (url.pathname !== "/console/messages") return send({}, 404);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString());
    received.push(msg);
    if (msg.questionId) return send({ error: "question already answered" }, 409);
    const prior = ledger.get(msg.requestId);
    const taskId = msg.newTask ? fresh : msg.taskId ?? primary;
    if (!prior) {
      ledger.set(msg.requestId, msg);
      append(msg.text, taskId);
    } else {
      assert.deepEqual(prior, msg);
    }
    if (msg.newTask && !prior) return res.destroy();
    return send({ taskId, requestId: msg.requestId, duplicate: !!prior }, 202);
  });
  let connectionsAllowed = true;
  endpoint.on("upgrade", (req, socket, head) => {
    if (!connectionsAllowed) return socket.destroy();
    assert.equal(req.url, "/console/events");
    assert.equal(req.headers.authorization, "Bearer " + token);
    ws.handleUpgrade(req, socket, head, peer => {
      peer.send(JSON.stringify({ type: "ready" }));
    });
  });
  function append(text, taskId = primary) {
    history.push({ id: randomUUID(), sequence: history.length + 1, role: "user", kind: "message", text,
      createdAt: new Date().toISOString(), taskId });
    for (const peer of ws.clients) peer.send(JSON.stringify({ type: "invalidate" }));
  }
  for (let i = 0; i < 62; i++) append("early " + i);
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const client = new ConsoleClient({ baseUrl: "http://127.0.0.1:" + endpoint.address().port, token }, "test terminal");
  t.after(async () => {
    client.stop();
    for (const peer of ws.clients) peer.terminate();
    await new Promise(resolve => ws.close(resolve));
    await new Promise(resolve => endpoint.close(resolve));
  });
  client.start();
  await until(() => client.state.connection === "online", "initial snapshot");
  assert.equal(client.state.messages.length, 50);
  assert.equal(client.state.hasOlder, true);
  client.setFocus(primary);
  assert.equal(client.state.messages.length, 50, "selecting the next message's task preserves the main conversation");
  await client.loadOlder();
  assert.equal(client.state.hasOlder, false);
  assert.equal(client.state.messages[0].sequence, 1);

  connectionsAllowed = false;
  for (const peer of ws.clients) peer.terminate();
  await until(() => client.state.connection === "offline", "socket disconnected");
  for (let i = 0; i < 121; i++) append("away " + i, i % 2 === 0 ? otherTask : primary);
  connectionsAllowed = true;
  await until(() => client.state.messages.length === 183, "all three missing pages recovered");
  assert.equal(new Set(client.state.messages.map(m => m.sequence)).size, 183);
  assert.equal(client.state.messages.filter(m => m.taskId === otherTask).length, 61);

  connectionsAllowed = false;
  for (const peer of ws.clients) peer.terminate();
  await until(() => client.state.connection === "offline", "second disconnect");
  client.submit("new task", { newTask: true });
  client.submit("  original\n follow-up\t ");
  assert.equal(received.length, 0);
  connectionsAllowed = true;
  await until(() => client.state.pending === 0 && client.state.messages.length === 185, "new task receipt retried");
  // /new is a target hint for the router: it drops the focus hint rather
  // than chaining input onto a creation receipt that no longer exists.
  assert.equal(client.state.focus, null);
  assert.equal(client.state.messages[0].sequence, 1);
  assert.equal(ledger.size, 2);
  assert.equal(received.filter(m => m.newTask).length, 2, "the destroyed first attempt is retried once");
  assert.equal(received.at(-1).taskId, undefined, "follow-up input carries no task hint after /new");
  assert.equal(received.at(-1).text, "  original\n follow-up\t ");
  append("sent from another window", primary);
  await until(() => client.state.messages.at(-1)?.text === "sent from another window", "live cross-task message");
  assert.equal(client.state.focus, null);
  client.submit("retain this stale answer", { taskId: fresh, questionId: "old" });
  await until(() => client.state.failedDrafts.length > 0, "refused answer remains editable");
  assert.equal(client.takeFailedDraft(), "retain this stale answer");
});

test("the session panel includes reports from each resumed dispatch, newest first", async t => {
  const taskId = randomUUID();
  const first = randomUUID();
  const resumed = randomUUID();
  const unrelated = randomUUID();
  const rows = [first, unrelated, resumed].map((bindingId, index) => ({
    bindingId, kind: "progress", body: { text: String(index) }, receivedAt: new Date(index * 1000).toISOString(),
  }));
  const server = createServer((req, res) => {
    assert.equal(req.url, "/tasks/" + taskId);
    res.end(JSON.stringify({ reports: rows }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new ConsoleClient({ baseUrl: "http://127.0.0.1:" + server.address().port, token: randomUUID() });
  t.after(async () => {
    client.stop();
    await new Promise(resolve => server.close(resolve));
  });
  client.state.snapshot = { tasks: [{ taskId, sessions: [{ bindingId: first, bindingIds: [first, resumed] }] }] };
  assert.deepEqual((await client.reports(taskId, first)).map(report => report.text), ["2", "0"]);
});

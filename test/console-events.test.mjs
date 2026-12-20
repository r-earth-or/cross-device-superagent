import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { ConsoleClient } from "../dist/cli/console-client.js";
import { attachConsoleEvents, CONSOLE_SUBPROTOCOL } from "../dist/center/console-events.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";
import { CenterStore } from "../dist/center/store.js";
import { startCenter } from "../dist/center/index.js";

function message(socket, matching = () => true) {
  return new Promise(resolve => {
    const onMessage = raw => {
      const frame = JSON.parse(raw.toString());
      if (!matching(frame)) return;
      socket.off("message", onMessage);
      resolve(frame);
    };
    socket.on("message", onMessage);
  });
}

function send(socket, event) {
  socket.send(JSON.stringify(event));
}

async function reject(url, protocols, headers, code) {
  const socket = new WebSocket(url, protocols, { headers });
  const [error] = await once(socket, "error");
  assert.match(error.message, new RegExp(`\\b${code}\\b`));
}

test("the console and Worker WebSockets isolate paths, credentials and visible events", { timeout: 6000 }, async t => {
  const stateDir = mkdtempSync("/tmp/sa-console-events-");
  const store = new CenterStore(stateDir);
  const server = createServer();
  const cliToken = randomUUID();
  const workerToken = randomUUID();
  const workerId = "visible-worker";
  const consoleEvents = attachConsoleEvents(server, { authorize: token => token === cliToken });
  const workerEvents = attachWorkerSockets(server, store, {
    authorize: (id, token) => id === workerId && token === workerToken,
    onVisibleChange: consoleEvents.invalidate,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await Promise.all([consoleEvents.close(), workerEvents.close()]);
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const address = `127.0.0.1:${server.address().port}`;
  const consoleUrl = `ws://${address}/console/events`;
  const workerUrl = `ws://${address}/worker/ws`;
  const bearer = token => ({ Authorization: `Bearer ${token}` });
  const workerHeaders = token => ({ ...bearer(token), "x-superagent-worker-id": workerId });
  const protocols = [CONSOLE_SUBPROTOCOL];
  const cookieHeader = (tok = cliToken) => ({});
  await reject(consoleUrl, [], bearer(workerToken), 401);
  await reject(workerUrl, [], workerHeaders(cliToken), 401);
  await reject(consoleUrl, [CONSOLE_SUBPROTOCOL, "bearer." + Buffer.from(cliToken).toString("base64url")], { Origin: `http://${address}` }, 401);
  // Cross-host origins are rejected; the scheme is not part of the comparison
  // because a TLS-terminating reverse proxy in front of the plain-HTTP center
  // would otherwise reject every browser connection (see sameOrigin).
  await reject(consoleUrl, protocols, { ...bearer(cliToken), Origin: "http://other.example" }, 401);
  await reject(consoleUrl, protocols, { ...bearer(cliToken), Origin: "http://127.0.0.1:1" }, 401);
  await reject(consoleUrl, [], {}, 401);
  await reject(`${consoleUrl}?token=${cliToken}`, [], {}, 404);
  void cookieHeader;

  const cli = new WebSocket(consoleUrl, { headers: bearer(cliToken) });
  assert.deepEqual(await message(cli), { type: "ready" });

  const browser = new WebSocket(consoleUrl, protocols, { headers: { ...bearer(cliToken), Origin: `http://${address}` } });
  assert.deepEqual(await message(browser), { type: "ready" });
  assert.equal(browser.protocol, CONSOLE_SUBPROTOCOL);

  // An https origin on the same host is accepted (reverse-proxy deployment).
  const proxied = new WebSocket(consoleUrl, protocols, { headers: { ...bearer(cliToken), Origin: `https://${address}` } });
  assert.deepEqual(await message(proxied), { type: "ready" });
  const proxiedClose = once(proxied, "close");
  proxied.close();
  await proxiedClose;

  const worker = new WebSocket(workerUrl, { headers: workerHeaders(workerToken) });
  await once(worker, "open");
  const registered = message(worker);
  const cliUpdate = message(cli);
  const browserUpdate = message(browser);
  send(worker, { type: "register", body: {
    protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "fixture", plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }],
  } });
  assert.deepEqual(await registered, { type: "registered" });
  assert.deepEqual(await cliUpdate, { type: "invalidate" });
  assert.deepEqual(await browserUpdate, { type: "invalidate" });
  assert.equal(store.getWorker(workerId).online, true);

  const cliClosed = once(cli, "close");
  cli.close();
  await cliClosed;

  const task = store.createTask("Read-only fixture");
  const outcome = store.createDispatch({ taskId: task.taskId, goal: task.text, workerId, pluginId: "claude-code" });
  assert.equal(outcome.ok, true);
  const dispatched = message(worker);
  const reserved = message(browser);
  workerEvents.notify(workerId);
  assert.equal((await dispatched).body.dispatchId, outcome.dispatchId);
  assert.deepEqual(await reserved, { type: "invalidate" });

  const recovered = new WebSocket(consoleUrl, { headers: bearer(cliToken) });
  assert.deepEqual(await message(recovered), { type: "ready" });
  assert.equal(store.getDispatch(outcome.dispatchId).status, "claimed");

  const acknowledged = message(recovered);
  send(worker, { type: "ack", body: { dispatchId: outcome.dispatchId } });
  assert.deepEqual(await acknowledged, { type: "invalidate" });

  const wentOffline = message(recovered);
  worker.close();
  assert.deepEqual(await wentOffline, { type: "invalidate" });
  assert.equal(store.getWorker(workerId).online, false);

  const policyClose = once(browser, "close");
  send(browser, { type: "submit", text: "must not mutate state" });
  assert.equal((await policyClose)[0], 1008);
  assert.equal(store.listTasks().length, 1);
});

test("browser and focused TUI share one live transcript and a reconnect catches up using its global cursor",
  { timeout: 12_000 }, async t => {
    const stateDir = mkdtempSync("/tmp/sa-console-catchup-");
    const agentDir = join(stateDir, "pi");
    mkdirSync(agentDir);
    const gated = Promise.withResolvers();
    const finishFirstDraft = Promise.withResolvers();
    const provider = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const userIndex = messages.findLastIndex(entry => entry.role === "user");
      const body = messages[userIndex].content;
      const payload = JSON.parse(typeof body === "string" ? body : body[0].text);
      const routerEvent = payload.routerEvent;
      const hasDecision = messages.slice(userIndex + 1).some(entry => entry.role === "tool");
      if (!hasDecision) await gated.promise;
      const delta = hasDecision ? { content: "Committed." } : { tool_calls: [{
        index: 0, id: "console-fixture-decision", type: "function", function: {
          name: "superagent_route",
          arguments: JSON.stringify({
            eventId: routerEvent.eventId,
            answer: "Fixture answer.",
          }),
        },
      }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const write = (chunk, reason) => response.write(`data: ${JSON.stringify({
        id: "console-fixture", object: "chat.completion.chunk", created: 1, model: "console-test",
        choices: [{ index: 0, delta: { role: "assistant", ...chunk }, finish_reason: reason }],
      })}\n\n`);
      if (!hasDecision && routerEvent.body.text === "First prompt") {
        const call = delta.tool_calls[0];
        const args = call.function.arguments;
        const tail = ' answer."}';
        assert.ok(args.endsWith(tail));
        write({ tool_calls: [{ ...call, function: { ...call.function, arguments: args.slice(0, -tail.length) } }] }, null);
        await finishFirstDraft.promise;
        write({ tool_calls: [{ index: 0, function: { arguments: tail } }] }, "tool_calls");
      } else {
        write(delta, hasDecision ? "stop" : "tool_calls");
      }
      response.end("data: [DONE]\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: { consoletest: {
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
        api: "openai-completions", apiKey: "fixture", models: [{ id: "console-test" }],
      } },
    }));

    const environment = {
      PI_CODING_AGENT_DIR: agentDir, SUPERAGENT_PI_PROVIDER: "consoletest",
      SUPERAGENT_PI_MODEL: "console-test", SUPERAGENT_CLI_TOKEN: randomUUID(),
      SUPERAGENT_WORKER_ID: "console-actual-worker", SUPERAGENT_WORKER_TOKEN: randomUUID(),
      SUPERAGENT_WORKERS_JSON: "",
    };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    let center;
    let terminal;
    t.after(async () => {
      terminal?.stop();
      gated.resolve();
      finishFirstDraft.resolve();
      await center?.close();
      await new Promise(resolve => provider.close(resolve));
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(stateDir, { recursive: true, force: true });
    });
    center = await startCenter({ stateDir, host: "127.0.0.1", port: 0 });
    await center.pi.init();
    assert.equal(center.pi.ready, true, center.pi.unavailableReason);
    const origin = `http://127.0.0.1:${center.port}`;
    terminal = new ConsoleClient({ baseUrl: origin, token: environment.SUPERAGENT_CLI_TOKEN }, "TUI");
    terminal.start();
    async function waitForTerminal(check) {
      const deadline = Date.now() + 4000;
      while (!check(terminal.state)) {
        assert.ok(Date.now() < deadline, "terminal did not receive the committed transcript");
        await delay(10);
      }
    }
    await waitForTerminal(state => state.connection === "online");
    const headers = { Authorization: `Bearer ${environment.SUPERAGENT_CLI_TOKEN}`, "Content-Type": "application/json" };
    function connect() {
      return new WebSocket(`ws://127.0.0.1:${center.port}/console/events`, [CONSOLE_SUBPROTOCOL], {
        origin,
        headers: { Authorization: `Bearer ${environment.SUPERAGENT_CLI_TOKEN}` },
      });
    }
    async function request(path, body) {
      const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
        headers, ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      assert.equal(response.status, body ? 202 : 200);
      return response.json();
    }
    function post(text) {
      return request("/console/messages", { requestId: randomUUID(), text, source: "Web", newTask: true });
    }

    const socket = connect();
    assert.deepEqual(await message(socket), { type: "ready" });
    const submitted = message(socket);
    const first = await post("First prompt");
    assert.deepEqual(await submitted, { type: "invalidate" });
    const initialHistory = await request("/console/history");
    assert.deepEqual(initialHistory.messages.map(p => p.text), ["First prompt"]);
    await waitForTerminal(state => state.messages.length === 1);
    assert.deepEqual(terminal.state.messages, initialHistory.messages, "the web user's message is visible before Pi replies");
    terminal.setFocus(first.taskId);

    const draftFrame = message(socket, frame => frame.type === "assistant_draft" && frame.draft !== null);
    gated.resolve();
    const draft = (await draftFrame).draft;
    assert.equal(draft.text, "Fixture");
    assert.deepEqual((await request("/console/history")).messages, initialHistory.messages, "drafts do not enter history");
    const peek = connect();
    const restoredDraft = await message(peek, frame => frame.type === "assistant_draft");
    assert.deepEqual(restoredDraft.draft, draft, "a reconnect sees the draft in progress");
    peek.close();
    const committed = message(socket, frame => frame.type === "invalidate");
    const cleared = message(socket, frame => frame.type === "assistant_draft" && frame.draft === null);
    finishFirstDraft.resolve();
    assert.deepEqual(await committed, { type: "invalidate" });
    await cleared;
    const live = await request(`/console/history?after=${initialHistory.messages[0].sequence}`);
    assert.deepEqual(live.messages.map(p => [p.taskId, p.role, p.text]), [[null, "assistant", "Fixture answer."]]);
    assert.equal(live.messages[0].id, draft.id);

    const worker = new WebSocket(`ws://127.0.0.1:${center.port}/worker/ws`, { headers: {
      Authorization: `Bearer ${environment.SUPERAGENT_WORKER_TOKEN}`,
      "x-superagent-worker-id": environment.SUPERAGENT_WORKER_ID,
    } });
    await once(worker, "open");
    const workerRegistered = message(worker);
    const online = message(socket);
    send(worker, { type: "register", body: {
      protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: environment.SUPERAGENT_WORKER_ID, hostname: "console-fixture",
      plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }],
    } });
    assert.deepEqual(await workerRegistered, { type: "registered" });
    assert.deepEqual(await online, { type: "invalidate" });
    assert.equal((await request("/console")).counts.onlineWorkers, 1);

    let redraws = 0;
    const count = () => { redraws++; };
    socket.on("message", count);
    send(worker, { type: "heartbeat" });
    await request("/console");
    await request("/console/history");
    await delay(100);
    socket.off("message", count);
    assert.equal(redraws, 0, "reading a snapshot and an unchanged Worker heartbeat do not cause an event loop");

    const wentOffline = message(socket);
    worker.close();
    assert.deepEqual(await wentOffline, { type: "invalidate" });
    assert.equal((await request("/console")).counts.onlineWorkers, 0);
    const disconnect = once(socket, "close");
    socket.close();
    await disconnect;

    const second = await post("Prompt while disconnected");
    let offline;
    const cursor = live.messages[0].sequence;
    const deadline = Date.now() + 4000;
    do {
      offline = await request(`/console/history?after=${cursor}`);
      if (offline.messages.length === 2) break;
      await delay(25);
    } while (Date.now() < deadline);
    assert.equal(offline.messages.length, 2);

    const reconnect = connect();
    assert.deepEqual(await message(reconnect), { type: "ready" });
    const snapshot = await request("/console");
    const page = await request(`/console/history?after=${cursor}&limit=1`);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.messages.map(p => [p.taskId, p.role, p.text]), [[null, "user", "Prompt while disconnected"]]);
    const more = await request(`/console/history?after=${page.messages[0].sequence}&limit=1`);
    assert.equal(more.hasMore, false);
    assert.deepEqual(more.messages.map(p => [p.taskId, p.role, p.text]), [[null, "assistant", "Fixture answer."]]);
    const older = await request(`/console/history?before=${more.messages[0].sequence}&limit=1`);
    assert.equal(older.messages[0].sequence, page.messages[0].sequence);
    assert.equal(older.nextBefore, page.messages[0].sequence);
    await waitForTerminal(state => state.messages.length === 4);
    assert.equal(terminal.state.focus, first.taskId, "another web task does not change the TUI's input target");
    assert.deepEqual(terminal.state.messages, (await request("/console/history")).messages);

    const fromTui = message(reconnect);
    terminal.submit("Typed in TUI");
    assert.deepEqual(await fromTui, { type: "invalidate" });
    await waitForTerminal(state => state.messages.length === 6);
    const transcript = (await request("/console/history")).messages;
    assert.deepEqual(transcript, terminal.state.messages);
    assert.deepEqual(transcript.slice(-2).map(m => [m.taskId, m.source, m.text]), [
      [null, "TUI", "Typed in TUI"], [null, undefined, "Fixture answer."],
    ]);
    reconnect.close();
  });

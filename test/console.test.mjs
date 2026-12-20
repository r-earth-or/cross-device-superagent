import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startCenter } from "../dist/center/index.js";
import { consoleHistoryPageSchema, consoleOverviewSchema } from "../dist/protocol/console.js";

async function eventually(read, condition) {
  const until = Date.now() + 4_000;
  while (Date.now() < until) {
    const value = await read();
    if (condition(value)) return value;
    await delay(25);
  }
  assert.fail("expected a committed console update");
}

test("console HTTP clients share durable conversation, explicit questions and idempotent turns across restart", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "console-http-test-"));
  const agentDir = join(stateDir, "pi-agent");
  mkdirSync(agentDir);
  const decisions = [];
  let serverError;
  const model = createServer(async (req, res) => {
    try {
      const buffers = [];
      for await (const buffer of req) buffers.push(buffer);
      const request = JSON.parse(Buffer.concat(buffers).toString("utf8"));
      const last = request.messages.at(-1);
      const done = last.role === "tool";
      let delta = { content: "INTERNAL_MODEL_TEXT" };
      if (!done) {
        const text = typeof last.content === "string" ? last.content : last.content[0].text;
        const payload = JSON.parse(text);
        let name;
        let args;
        if (payload.coordination) {
          // Watcher turn: brief plans a waiting question, user_reply finishes.
          const { taskId, eventId, trigger } = payload.coordination;
          name = "superagent_decide";
          decisions.push({ eventId, kind: trigger.kind });
          const waiting = { waiting: { question: "Which preset?" } };
          if (trigger.kind === "brief") {
            args = { taskId, eventId, ...waiting };
          } else if (trigger.kind === "user_reply") {
            args = { taskId, eventId, finish: { status: "completed", answer: "Answer to Follow-up\n中文" } };
          } else {
            // Forwarded follow-ups are acknowledged as progress: silently
            // noted by the router, so the main stream settles afterwards.
            args = { taskId, eventId, answer: "跟进已记录" };
          }
        } else {
          // Router turn: the first user message becomes a task mentioning the
          // question; later plain messages are forwarded to it; watcher
          // reports are relayed verbatim-ish.
          name = "superagent_route";
          const event = payload.routerEvent;
          decisions.push({ eventId: event.eventId, kind: event.kind });
          if (event.kind === "watcher_report") {
            args = event.body.type === "progress"
              ? { eventId: event.eventId }
              : { eventId: event.eventId, answer: event.body.type === "question" ? "Hello while waiting" : `转述：${event.body.text}` };
          } else {
            const active = payload.tasks.filter(task => !["completed", "failed", "cancelled"].includes(task.status));
            if (active.length) {
              args = { eventId: event.eventId, forward: [{ taskId: active[0].taskId }], answer: "已转告" };
            } else {
              args = {
                eventId: event.eventId, answer: "任务已建立",
                createTask: { title: event.body.text.slice(0, 60),
                  brief: { goal: "ask a question", scope: "chat", completion: "answered", evidence: "the answer" } },
              };
            }
          }
        }
        delta = { tool_calls: [{
          index: 0, id: `call_${decisions.length}`, type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }] };
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({
        id: "completion-test", object: "chat.completion.chunk", created: 1, model: "test-model",
        choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: done ? "stop" : "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      serverError = error;
      res.writeHead(500).end();
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { consolemodel: {
      baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      api: "openai-completions", apiKey: "local-test", models: [{ id: "test-model" }],
    } },
  }));
  const cliToken = "console-cli-test";
  const environment = {
    SUPERAGENT_STATE_DIR: stateDir, SUPERAGENT_CLI_TOKEN: cliToken, SUPERAGENT_PORT: "0",
    PI_CODING_AGENT_DIR: agentDir, SUPERAGENT_PI_PROVIDER: "consolemodel", SUPERAGENT_PI_MODEL: "test-model",
  };
  const original = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  let center = await startCenter();
  t.after(async () => {
    await center.close();
    await new Promise(resolve => model.close(resolve));
    rmSync(stateDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  async function request(endpoint, body, token = cliToken) {
    const response = await fetch(`http://127.0.0.1:${center.port}${endpoint}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const overview = async () => consoleOverviewSchema.parse((await request("/console")).body);
  const history = async query => consoleHistoryPageSchema.parse((await request(`/console/history${query ?? ""}`)).body);
  const send = body => request("/console/messages", body);
  assert.equal((await request("/console", undefined, "other-token")).status, 401);
  assert.equal((await request("/console/history?after=1&before=2")).status, 400);

  const first = { requestId: randomUUID(), text: "Ask a question", source: "终端 A" };
  const received = await send(first);
  assert.equal(received.status, 202);
  // The receipt carries no taskId: routing is asynchronous and this message
  // bore no task hint, so no task exists to report yet.
  assert.equal(received.body.taskId, undefined);
  assert.deepEqual((await send(first)).body, { requestId: first.requestId, duplicate: true });
  assert.equal((await send({ ...first, source: "终端 B" })).status, 409);

  // The router creates the task; the watcher plans it and asks the question.
  const created = await eventually(async () => (await request("/console")).body,
    body => consoleOverviewSchema.parse(body).tasks.length === 1);
  const taskId = consoleOverviewSchema.parse(created).tasks[0].taskId;
  const { questions } = await eventually(overview, state => state.questions.length === 1);
  const questionId = questions[0].id;
  // The question report is relayed in the main conversation.
  await eventually(history, page => page.messages.some(message => message.text === "Hello while waiting"));
  assert.equal((await overview()).questions[0].id, questionId);
  assert.equal((await send({ taskId, questionId: "unknown", requestId: randomUUID(), text: "violet" })).status, 404);

  const answer = { taskId, questionId, requestId: randomUUID(), text: "violet", source: "终端 B" };
  assert.equal((await send(answer)).status, 202);
  assert.equal((await send(answer)).body.duplicate, true);
  await eventually(async () => (await request(`/tasks/${taskId}`)).body, detail => detail.status === "completed");
  assert.equal((await send({ ...answer, requestId: randomUUID() })).status, 409);

  const continued = { taskId, requestId: randomUUID(), text: "Follow-up\n中文", source: "terminal-a" };
  assert.equal((await send(continued)).status, 202);
  await center.close();
  center = await startCenter();

  assert.equal((await send(continued)).body.duplicate, true);
  const overviewAfter = await overview();
  assert.equal(overviewAfter.defaultTaskId, undefined, "the default task concept is gone");
  // Let the persisted inbox drain before asserting on pagination: the router
  // processes events strictly in order, so an empty inbox means every answer
  // is already committed to the stream.
  await eventually(async () => center.store.nextRouterEvent() === null, idle => idle);
  await eventually(history, page => page.messages.some(message => message.text === "Follow-up\n中文" && message.role === "user"));
  // Pagination consistency is asserted on a single tail snapshot: the
  // question is still legitimately pending after the restart, so another
  // relayed answer can commit at any time. Comparing the live tail against
  // its own slices keeps the check exact without freezing the stream.
  const tail = await eventually(history, page => page.messages.length >= 4 && page);
  const page = await history(`?limit=2&before=${tail.messages.at(-1).sequence + 1}`);
  assert.equal(page.messages.length, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.messages, tail.messages.slice(-2));
  const older = await history(`?before=${page.nextBefore}&limit=100`);
  const merged = [...older.messages, ...page.messages];
  assert.ok(merged.some(message => message.source === "终端 A"));
  assert.ok(merged.some(message => message.source === "终端 B"));
  assert.ok(!merged.some(message => message.text === "INTERNAL_MODEL_TEXT"));
  assert.equal(new Set(merged.map(message => message.sequence)).size, merged.length);
  // Main-stream entries carry no task id; task flows are under ?taskId=.
  assert.ok(merged.every(message => message.taskId === null), "the main stream is the global conversation");
  const taskFlow = await history(`?taskId=${taskId}&limit=100`);
  assert.ok(taskFlow.messages.some(message => message.kind === "question" && message.text === "Which preset?"),
    "the task flow keeps the question card");
  assert.ok(taskFlow.messages.some(message => message.text === "violet"), "and the user's answer");
  // after= may legitimately include newly committed relays, so only the
  // prefix anchored to the snapshot is compared.
  const after = await history(`?after=${page.messages[0].sequence}`);
  assert.deepEqual(after.messages.slice(0, 1), page.messages.slice(1));
  // The watcher asked once; the reply reached the watcher exactly once.
  assert.equal(decisions.filter(decision => decision.kind === "brief").length >= 1, true);
  assert.equal(decisions.filter(decision => decision.kind === "user_reply").length, 1);
  assert.equal(serverError, undefined);
});

test("console groups resumed bindings by native session while preserving each report", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "console-session-test-"));
  const savedToken = process.env.SUPERAGENT_CLI_TOKEN;
  const cliToken = "console-session-test-token";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir });
  t.after(async () => {
    await center.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.SUPERAGENT_CLI_TOKEN;
    else process.env.SUPERAGENT_CLI_TOKEN = savedToken;
  });

  const { store } = center;
  store.setWorkerPresence(() => true);
  for (const workerId of ["desk", "other"]) {
    store.upsertWorker({
      protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: `${workerId}-host`,
      plugins: ["claude-code", "other-harness"].map(id => ({ id, capabilities: ["review", "resume", "reply"], source: { kind: "local" } })),
    });
  }
  const root = store.createTask("Root with resumed sessions");
  const nativeRef = randomUUID();
  const request = async path => {
    const response = await fetch(`http://127.0.0.1:${center.port}${path}`, {
      headers: { authorization: `Bearer ${cliToken}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const overview = async () => consoleOverviewSchema.parse(await request("/console"));
  const sessions = async () => (await overview()).tasks.find(task => task.taskId === root.taskId).sessions;
  function create(workerId, pluginId, resumeBindingId, taskId = root.taskId) {
    const step = store.createTask("A session invocation", taskId);
    const dispatch = store.createDispatch({
      taskId: step.taskId, goal: step.text, workerId, pluginId, resumeBindingId,
    });
    assert.equal(dispatch.ok, true, dispatch.error);
    assert.equal(store.reservePush(workerId, dispatch.dispatchId), true);
    return dispatch.dispatchId;
  }
  function start(workerId, dispatchId) {
    const bindingId = randomUUID();
    const result = store.markStarted(workerId, { dispatchId, bindingId, harnessSessionRef: nativeRef });
    assert.equal(result.ok, true, result.error);
    return bindingId;
  }
  function saveReport(workerId, bindingId, kind, text) {
    const reportId = randomUUID();
    const result = store.saveReport({ bindingId, harnessSessionRef: nativeRef, reportId, kind, body: { text } }, workerId);
    assert.equal(result.ok, true, result.error);
    return reportId;
  }

  const first = create("desk", "claude-code");
  const firstBinding = start("desk", first);
  const question = "Which preset?";
  const firstReport = saveReport("desk", firstBinding, "question", question);
  assert.equal(store.markResult("desk", { dispatchId: first, status: "waiting", summary: question, reportId: firstReport }).ok, true);
  assert.equal((await sessions())[0].status, "waiting");

  const resumed = create("desk", "claude-code", firstBinding);
  assert.equal((await sessions())[0].status, "waiting", "an unstarted resume does not replace the visible state");
  const resumedBinding = start("desk", resumed);
  const resumedReport = saveReport("desk", resumedBinding, "progress", "Continued with the requested preset");
  let visible = await sessions();
  assert.equal(visible.length, 1);
  assert.deepEqual(visible[0].bindingIds, [firstBinding, resumedBinding]);
  assert.equal(visible[0].bindingId, firstBinding);
  assert.equal(visible[0].status, "started");
  assert.equal(store.markResult("desk", { dispatchId: resumed, status: "completed", summary: "Completed" }).ok, true);

  const otherHost = start("other", create("other", "claude-code"));
  const otherHarness = start("desk", create("desk", "other-harness"));
  const anotherRoot = store.createTask("A separate root");
  start("desk", create("desk", "claude-code", resumedBinding, anotherRoot.taskId));
  visible = await sessions();
  assert.equal(visible.length, 3);
  assert.deepEqual(visible.find(session => session.bindingId === otherHost)?.bindingIds, [otherHost]);
  assert.deepEqual(visible.find(session => session.bindingId === otherHarness)?.bindingIds, [otherHarness]);
  assert.deepEqual(visible.find(session => session.bindingId === firstBinding), {
    bindingId: firstBinding, bindingIds: [firstBinding, resumedBinding], workerId: "desk",
    hostname: "desk-host", pluginId: "claude-code", harnessSessionRef: nativeRef, status: "completed",
  });

  const detail = await request(`/tasks/${root.taskId}`);
  assert.deepEqual(new Set(detail.reports.map(report => report.reportId)), new Set([firstReport, resumedReport]));
  assert.deepEqual(new Set(detail.reports.map(report => report.bindingId)), new Set([firstBinding, resumedBinding]));
});

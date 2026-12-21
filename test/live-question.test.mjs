import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startCenter } from "../dist/center/index.js";
import { consoleOverviewSchema } from "../dist/protocol/console.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const PLUGIN_ID = "mock-ask";

async function until(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** A plugin that asks the center mid-turn (askCenter) the way Claude Code / Codex plugins do. */
function writeMockPlugin(rootDir) {
  const pluginDir = path.join(rootDir, "mock-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({
    name: "@test/mock-ask", version: "0.1.0", type: "module",
    superagent: { apiVersion: 1, id: PLUGIN_ID, entry: "./index.mjs" },
  }));
  writeFileSync(path.join(pluginDir, "index.mjs"), `
export function createWorkerPlugin() {
  return {
    id: "${PLUGIN_ID}",
    harness: "mock-harness",
    capabilities: ["execute", "reply", "resume", "report", "plan_first"],
    sessions: { list: async () => [], read: async () => { throw new Error("no sessions"); } },
    discoverWorkspaces: async () => [],
    async run(_action, input) {
      input.onNativeStarted(input.harnessSessionRef);
      const mode = process.env.MOCK_MODE;
      if (mode === "question") {
        const answer = await input.askCenter({ kind: "question", text: "Which database?", options: ["postgres", "mysql"] });
        if (!answer) return { summary: "Which database?", report: { kind: "question", text: "Which database?" } };
        return { summary: "chose " + answer.text };
      }
      if (mode === "plan") {
        if (!input.brief.planFirst) throw new Error("expected planFirst");
        let feedback = "";
        for (let round = 0; round < 3; round++) {
          const answer = await input.askCenter({ kind: "plan_approval", text: "PLAN v" + round + feedback });
          if (!answer) return { summary: "plan pending", report: { kind: "question", text: "approve the plan?" } };
          if (answer.approved) return { summary: "executed plan v" + round };
          feedback = " (" + answer.text + ")";
        }
        throw new Error("plan never approved");
      }
      throw new Error("unknown mode " + mode);
    },
    async attach() { return 0; },
  };
}
`);
  return pluginDir;
}

function fakePiFactory(decideFn, routeFn) {
  const decisions = [];
  const factory = async input => ({
    sessionId: `pi-${randomUUID()}`,
    sessionFile: input.savedFile ?? `fake-${input.role}-${randomUUID()}`,
    async prompt(text) {
      const payload = JSON.parse(text);
      if (input.role === "main") {
        const ev = payload.routerEvent;
        const customRoute = routeFn?.(ev, payload);
        const routeParams = customRoute ?? (ev.kind === "user_message"
          ? {
            eventId: ev.eventId, answer: "ok",
            createTask: { title: ev.body.text.slice(0, 60), brief: { goal: ev.body.text, scope: "ws", completion: "done", evidence: "output" } },
          }
          : { eventId: ev.eventId, ...(ev.body?.type !== "progress" && { answer: "noted" }) });
        const outcome = input.route(routeParams);
        if (!outcome.ok) throw new Error(`route rejected: ${outcome.message}`);
        return;
      }
      const decision = decideFn(payload.coordination, payload);
      if (!decision) return;
      const outcome = input.decide({ taskId: payload.coordination.taskId, eventId: payload.coordination.eventId, ...decision });
      decisions.push({ trigger: payload.coordination.trigger, decision, outcome });
      if (!outcome.ok) throw new Error(`decide rejected: ${outcome.message}`);
    },
    async abort() {},
    dispose() {},
  });
  return { factory, decisions };
}

async function harness(t, { mode, decide, route, leaseMs, watcherCheckIntervalMs, memory }) {
  const dir = mkdtempSync("/tmp/sa-live-question-");
  const workspace = path.join(realpathSync(dir), "ws");
  mkdirSync(workspace);
  const pluginDir = writeMockPlugin(dir);
  const envKeys = ["SUPERAGENT_CLI_TOKEN", "SUPERAGENT_WORKER_TOKEN", "SUPERAGENT_WORKER_ID", "SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL", "SUPERAGENT_WORKSPACE_DIR"];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const cliToken = randomUUID();
  const workerToken = randomUUID();
  const workerId = "ask-worker";
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_WORKER_TOKEN = workerToken;
  process.env.SUPERAGENT_WORKER_ID = workerId;
  delete process.env.SUPERAGENT_PI_PROVIDER;
  delete process.env.SUPERAGENT_PI_MODEL;
  delete process.env.SUPERAGENT_WORKSPACE_DIR;
  if (memory !== undefined) {
    const memoryDir = path.join(dir, "center", "workspace", "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(path.join(memoryDir, "MEMORY.md"), memory, "utf8");
  }
  const pi = fakePiFactory((coord, payload) => decide(coord, workerId, payload), route);
  const center = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: path.join(dir, "center"),
    sessionFactory: pi.factory,
    ...(watcherCheckIntervalMs && { watcherCheckIntervalMs }),
  });
  let stderr = "";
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
      MOCK_MODE: mode,
      ...(leaseMs && { SUPERAGENT_RUN_LEASE_MS: String(leaseMs) }),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  worker.stderr.on("data", chunk => { stderr += chunk; });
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
  assert.equal(worker.exitCode, null, stderr);
  const submit = async text => {
    const res = await fetch(`http://127.0.0.1:${center.port}/tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 202);
  };
  return { center, cliToken, decisions: pi.decisions, submit, stderr: () => stderr };
}

const step = (workerId, extra = {}) => ({
  id: "work", workerId, pluginId: PLUGIN_ID, goal: "do it", dependsOn: [],
  brief: { operation: "execute", scope: "ws", completion: "done", evidence: "output", ...extra },
});

function finishOnCompleted(coord) {
  if (coord.trigger.kind !== "completed") return null;
  const text = coord.trigger.body.summary;
  return { accept: [{ id: coord.trigger.body.stepId, evidence: text }], finish: { status: "completed", answer: text } };
}

test("a mid-turn question reaches the watcher and its answer goes back into the same running turn", async t => {
  const { center, decisions, submit } = await harness(t, {
    mode: "question",
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId)] };
      if (coord.trigger.kind === "live_question") {
        const body = coord.trigger.body;
        assert.equal(body.text, "Which database?");
        assert.deepEqual(body.options, ["postgres", "mysql"]);
        return { answerQuestion: [{ questionId: body.questionId, text: "postgres" }] };
      }
      return finishOnCompleted(coord) ?? { answer: "noted" };
    },
  });
  await submit("pick a database");
  const task = await until(() => center.store.listTasks().find(item => item.text === "pick a database" && item.status === "completed"), "task completion");
  assert.ok(decisions.some(item => item.trigger.kind === "live_question" && item.outcome.ok));
  const finished = decisions.find(item => item.decision.finish);
  assert.equal(finished.decision.finish.answer, "chose postgres");
  const dialogue = center.pi.dialogue(task.taskId);
  const texts = JSON.stringify(dialogue);
  assert.match(texts, /执行端提问/);
  assert.match(texts, /答复执行端/);
});

test("planFirst: a rejected plan comes back with feedback and only an approved plan executes", async t => {
  let round = 0;
  const { center, decisions, submit } = await harness(t, {
    mode: "plan",
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId, { planFirst: true })] };
      if (coord.trigger.kind === "live_question") {
        const body = coord.trigger.body;
        assert.equal(body.kind, "plan_approval");
        if (round++ === 0) {
          return { answerQuestion: [{ questionId: body.questionId, text: "add tests first", approved: false }] };
        }
        assert.match(body.text, /add tests first/);
        return { answerQuestion: [{ questionId: body.questionId, text: "", approved: true }] };
      }
      return finishOnCompleted(coord) ?? { answer: "noted" };
    },
  });
  await submit("plan then build");
  await until(() => center.store.listTasks().find(item => item.text === "plan then build" && item.status === "completed"), "task completion");
  assert.equal(decisions.find(item => item.decision.finish).decision.finish.answer, "executed plan v1");
});

test("with too little lease left the question falls back to an end-of-turn report", async t => {
  const { center, decisions, submit } = await harness(t, {
    mode: "question",
    leaseMs: 30_000, // below the one-minute margin: askCenter resolves null at once
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId)] };
      if (coord.trigger.kind === "question") return { waiting: { question: coord.trigger.body.text, bindingId: coord.trigger.source.bindingId } };
      return { answer: "noted" };
    },
  });
  await submit("ask late");
  await until(() => decisions.some(item => item.trigger.kind === "question"), "question report");
  assert.ok(!decisions.some(item => item.trigger.kind === "live_question"));
  const root = center.store.listTasks().find(item => item.text === "ask late");
  await until(() => center.store.dispatchesForTask(center.store.childTaskIds(root.taskId)[0])[0]?.status === "waiting",
    "dispatch waiting on the reported question");
});

test("watcher receives MEMORY.md and can settle an unanswered waiting live_question on step_check", async t => {
  const memory = "# MEMORY.md\n\n## 用户工作风格与偏好\n- 数据库默认偏好 PostgreSQL。\n";
  const { center, decisions, submit } = await harness(t, {
    mode: "question",
    watcherCheckIntervalMs: 250,
    memory,
    decide: (coord, workerId, payload) => {
      if (coord.trigger.kind === "brief") {
        assert.match(payload.memory ?? "", /数据库默认偏好 PostgreSQL/);
        return { steps: [step(workerId)] };
      }
      if (coord.trigger.kind === "live_question") {
        const body = coord.trigger.body;
        return { waiting: { question: "选哪个数据库？", liveQuestionId: body.questionId } };
      }
      if (coord.trigger.kind === "step_check") {
        const liveQuestionId = payload.task.waiting?.liveQuestionId;
        if (liveQuestionId) {
          assert.match(payload.memory ?? "", /数据库默认偏好 PostgreSQL/);
          return {
            answerQuestion: [{ questionId: liveQuestionId, text: "postgres" }],
            answer: "用户暂未回复，按过往习惯选择 postgres",
          };
        }
        return { renewLease: [coord.trigger.body.stepId] };
      }
      return finishOnCompleted(coord) ?? { answer: "noted" };
    },
  });
  await submit("pick database with memory");
  const task = await until(
    () => center.store.listTasks().find(item => item.text === "pick database with memory" && item.status === "completed"),
    "task completion",
  );
  assert.equal(decisions.find(item => item.decision.finish).decision.finish.answer, "chose postgres");
  assert.ok(decisions.some(item => item.trigger.kind === "live_question" && item.decision.waiting?.liveQuestionId));
  assert.ok(decisions.some(item => item.trigger.kind === "step_check" && item.decision.answerQuestion?.length === 1));
  assert.deepEqual(center.pi.dialogue(task.taskId).questions, []);
});

test("main router answers a live_question watcher report on behalf of an unavailable user", async t => {
  const { center, decisions, submit } = await harness(t, {
    mode: "question",
    route: ev => {
      if (ev.kind === "watcher_report" && ev.body?.type === "question") {
        return {
          eventId: ev.eventId,
          answerQuestion: {
            taskId: ev.body.taskId,
            questionId: ev.body.questionId,
            text: "用户正在开车，按习惯用 postgres",
          },
        };
      }
      return undefined;
    },
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId)] };
      if (coord.trigger.kind === "live_question") {
        const body = coord.trigger.body;
        return { waiting: { question: "选哪个数据库？", liveQuestionId: body.questionId } };
      }
      if (coord.trigger.kind === "user_reply") {
        assert.equal(coord.trigger.body.source, "router");
        return { answerQuestion: [{ questionId: coord.trigger.body.liveQuestionId, text: "postgres" }] };
      }
      return finishOnCompleted(coord) ?? { answer: "noted" };
    },
  });
  await submit("pick database while driving");
  const task = await until(
    () => center.store.listTasks().find(item => item.text === "pick database while driving" && item.status === "completed"),
    "task completion",
  );
  assert.equal(decisions.find(item => item.decision.finish).decision.finish.answer, "chose postgres");
  assert.deepEqual(center.pi.dialogue(task.taskId).questions, []);
  const replyEvent = center.pi.snapshot(task.taskId).events.find(item => item.kind === "user_reply");
  assert.equal(replyEvent?.body.source, "router");
});

test("escalating a live_question inherits its options and defaults plan_approval to approve/reject", async t => {
  const { center, cliToken, submit } = await harness(t, {
    mode: "question",
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId)] };
      if (coord.trigger.kind === "live_question") {
        return { waiting: { question: "选哪个数据库？", liveQuestionId: coord.trigger.body.questionId } };
      }
      return { answer: "noted" };
    },
  });
  await submit("escalate live question options");
  const overview = await until(() => {
    const root = center.store.listTasks().find(item => item.text === "escalate live question options");
    const questions = root ? center.pi.dialogue(root.taskId).questions : [];
    return questions.length ? questions : null;
  }, "escalated question");
  assert.deepEqual(overview[0].options, [{ label: "postgres" }, { label: "mysql" }]);
  const res = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { authorization: `Bearer ${cliToken}` },
  });
  assert.equal(res.status, 200);
  const parsed = consoleOverviewSchema.parse(await res.json());
  assert.deepEqual(parsed.questions[0].options, [{ label: "postgres" }, { label: "mysql" }]);

  const plan = await harness(t, {
    mode: "plan",
    decide: (coord, workerId) => {
      if (coord.trigger.kind === "brief") return { steps: [step(workerId, { planFirst: true })] };
      if (coord.trigger.kind === "live_question") {
        return { waiting: { question: "请确认是否执行该计划", liveQuestionId: coord.trigger.body.questionId } };
      }
      return { answer: "noted" };
    },
  });
  await plan.submit("escalate plan approval");
  const planQuestions = await until(() => {
    const root = plan.center.store.listTasks().find(item => item.text === "escalate plan approval");
    const questions = root ? plan.center.pi.dialogue(root.taskId).questions : [];
    return questions.length ? questions : null;
  }, "escalated plan question");
  assert.deepEqual(planQuestions[0].options, [
    { label: "批准", description: "按当前计划继续执行" },
    { label: "拒绝", description: "退回计划，可在下方补充修改意见" },
  ]);
  const planRes = await fetch(`http://127.0.0.1:${plan.center.port}/console`, {
    headers: { authorization: `Bearer ${plan.cliToken}` },
  });
  assert.equal(planRes.status, 200);
  const parsedPlan = consoleOverviewSchema.parse(await planRes.json());
  assert.deepEqual(parsedPlan.questions[0].options.map(item => item.label), ["批准", "拒绝"]);
});

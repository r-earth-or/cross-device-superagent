import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { DeviceRegistry, SUMMARY_MAX_CHARS, SUMMARY_SOFT_CHARS, SUMMARY_SPEC } from "../dist/center/devices.js";
import { DreamManager } from "../dist/center/dream.js";
import { SessionIndex } from "../dist/center/sessions.js";
import { sessionListDigest } from "../dist/shared/session-digest.js";

async function until(check, label, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const WORKSPACE = "/tmp/dream-edge-workspace";

async function setupEnv(t, { dreamClock, sessionFactoryOverride } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-dream-"));
  mkdirSync(join(dir, "release"));
  const cliToken = randomUUID();
  const saved = { ...process.env };
  Object.assign(process.env, {
    SUPERAGENT_CLI_TOKEN: cliToken,
    SUPERAGENT_RELEASE_DIR: join(dir, "release"),
    SUPERAGENT_DREAM_ENABLED: "0",
  });
  for (const key of ["SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL", "SUPERAGENT_WORKER_ID", "SUPERAGENT_WORKER_TOKEN", "SUPERAGENT_WORKERS_JSON"]) {
    delete process.env[key];
  }

  const state = {
    mainPayloads: [],
    dreamPrompts: [],
    dreamExtraTools: [],
    mainTools: [],
    dreamScript: async () => {},
    watcherScript: async ({ input, text }) => {
      const payload = JSON.parse(text);
      const { taskId, eventId, trigger } = payload.coordination;
      if (trigger.kind === "brief") {
        input.decide({
          taskId,
          eventId,
          steps: [{
            id: "step-1",
            workerId: workerIdRef.current,
            pluginId: "claude-code",
            goal: "Inspect repository and run unit checks",
            dependsOn: [],
            brief: { operation: "execute", scope: WORKSPACE, completion: "checks pass", evidence: "exit code 0", workspace: WORKSPACE },
          }],
        });
      } else {
        input.decide({ taskId, eventId, answer: "noted" });
      }
    },
  };

  const sessionFactory = sessionFactoryOverride ?? (async input => {
    if (input.role === "dream") {
      state.dreamExtraTools.push((input.extraTools ?? []).map(tool => tool.name));
    }
    if (input.role === "main") state.mainTools = input.extraTools ?? [];
    let lastAssistant = "";
    return {
      sessionId: `fake-${input.role}-${randomUUID().slice(0, 8)}`,
      sessionFile: input.savedFile ?? join(input.sessionDir, `${input.role}-${randomUUID()}.jsonl`),
      async prompt(text) {
        if (input.role === "main") {
          const payload = JSON.parse(text);
          state.mainPayloads.push(payload);
          const ev = payload.routerEvent;
          if (ev.kind === "user_message" && String(ev.body.text).includes("创建任务")) {
            input.route({
              eventId: ev.eventId,
              answer: "已创建任务跟踪",
              createTask: {
                title: "Edge execution task",
                brief: { goal: "Run edge work", scope: WORKSPACE, completion: "done", evidence: "stdout" },
              },
            });
            lastAssistant = "已创建任务跟踪";
          } else {
            input.route({ eventId: ev.eventId, answer: "收到" });
            lastAssistant = "收到";
          }
          return;
        }
        if (input.role === "watcher") {
          await state.watcherScript({ input, text });
          return;
        }
        if (input.role === "dream") {
          state.dreamPrompts.push(JSON.parse(text));
          await state.dreamScript({ input, text });
          lastAssistant = "Dream consolidation finished.";
        }
      },
      getLastAssistantText() { return lastAssistant; },
      async abort() {},
      dispose() {},
    };
  });

  const handle = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: join(dir, "center"),
    sessionFactory,
    indexModel: async () => "初始项目摘要",
    sessionSyncReplyMs: 250,
    dream: { autoLoop: false, ...(dreamClock && { now: dreamClock }) },
  });
  t.after(async () => {
    await handle.close();
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${handle.port}`;
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${cliToken}`,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, payload: await res.json() };
  };

  const enrolled = await api("POST", "/console/devices/enroll", {
    deviceName: "edge-mac",
    autoPlugins: true,
    allowProfile: true,
    allowBrief: true,
  });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const envText = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(envText)[1];
  const workerId = enrolled.payload.workerId;
  const workerIdRef = { current: workerId };

  const boundSessionId = randomUUID();
  const bypassSessionId = randomUUID();

  const edge = {
    sessions: [
      { sessionId: boundSessionId, updatedAt: "2026-12-07T09:00:00Z", sizeBytes: 1200, title: "Center Task Session", resumable: true, pluginId: "claude-code" },
      { sessionId: bypassSessionId, updatedAt: "2026-12-07T11:30:00Z", sizeBytes: 2400, title: "Direct Auth Refactor", resumable: true, pluginId: "codex" },
    ],
    outlines: {
      [bypassSessionId]: {
        sessionId: bypassSessionId,
        updatedAt: "2026-12-07T11:30:00Z",
        sizeBytes: 2400,
        aiTitle: "Direct Auth Refactor",
        firstPrompt: "帮我直接在这台机器上把登录认证改成 mTLS 并补单测",
        recentPrompts: ["再把 token 过期检查加上", "顺便跑一下 auth 测试"],
        compactSummary: "User refactored auth directly on edge-mac using mTLS and added unit tests.",
        userTurns: 3,
        fromCenter: false,
        goal: { objective: "Finish mTLS rollout and tests", status: "active" },
        forkedFromId: null,
      },
      [boundSessionId]: {
        sessionId: boundSessionId,
        updatedAt: "2026-12-07T09:00:00Z",
        sizeBytes: 1200,
        aiTitle: "Center Task Session",
        firstPrompt: "Center brief",
        recentPrompts: ["只跑测试不要部署"],
        compactSummary: "Center dispatched task.",
        userTurns: 2,
        fromCenter: true,
      },
    },
    excerpts: {
      [bypassSessionId]: "USER: 帮我直接在这台机器上把登录认证改成 mTLS 并补单测\nASSISTANT: 已完成 mTLS 校验改造。",
    },
    files: {
      [`${WORKSPACE}/README.md`]: "# Edge Auth Repo\nmTLS authentication refactor & tests.",
    },
    seenOutlinePluginIds: [],
  };

  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/worker/ws`, {
    headers: { authorization: `Bearer ${token}`, "x-superagent-worker-id": workerId },
  });
  const wsMessages = [];
  ws.on("error", () => {});
  ws.on("message", raw => {
    const msg = JSON.parse(raw.toString());
    wsMessages.push(msg);
    if (msg.type === "dispatch") {
      const dispatch = msg.body;
      const bindingId = randomUUID();
      ws.send(JSON.stringify({ type: "ack", body: { dispatchId: dispatch.dispatchId } }));
      ws.send(JSON.stringify({
        type: "started",
        body: { dispatchId: dispatch.dispatchId, bindingId, harnessSessionRef: boundSessionId },
      }));
      ws.send(JSON.stringify({
        type: "report",
        eventId: randomUUID(),
        body: {
          bindingId,
          reportId: randomUUID(),
          harnessSessionRef: boundSessionId,
          kind: "session_brief",
          body: { text: "用户又在原会话里要求补充边缘用例断言" },
        },
      }));
    } else if (msg.type === "context_query") {
      const q = msg.query;
      if (q.kind === "list_sessions") {
        ws.send(JSON.stringify({ type: "context_result", requestId: msg.requestId, body: { sessions: edge.sessions } }));
      } else if (q.kind === "session_outline") {
        if (q.pluginId) edge.seenOutlinePluginIds.push(q.pluginId);
        ws.send(JSON.stringify({
          type: "context_result",
          requestId: msg.requestId,
          body: { outline: edge.outlines[q.sessionId] },
        }));
      } else if (q.kind === "read_session") {
        ws.send(JSON.stringify({
          type: "context_result",
          requestId: msg.requestId,
          body: {
            sessionId: q.sessionId,
            workspace: q.workspace,
            excerpt: edge.excerpts[q.sessionId] ?? "",
            truncated: false,
            totalBytes: 120,
            servedBytes: 120,
            offsetBytes: 0,
            nextOffsetBytes: 120,
            sourceFormat: "codex-thread-items",
            fetchedAt: "2026-12-07T11:35:00Z",
          },
        }));
      } else if (q.kind === "project_docs") {
        ws.send(JSON.stringify({
          type: "context_result",
          requestId: msg.requestId,
          body: { docs: { workspace: q.workspace, files: [{ path: "README.md", bytes: 20, truncated: false, text: "# Edge Auth Repo" }], subdirs: [] } },
        }));
      }
    } else if (msg.type === "fs_list") {
      ws.send(JSON.stringify({
        type: "fs_result",
        requestId: msg.requestId,
        listing: {
          path: msg.path,
          entries: [
            { name: "README.md", path: `${WORKSPACE}/README.md`, kind: "file", size: 64 },
            { name: "src", path: `${WORKSPACE}/src`, kind: "dir" },
          ].filter(entry => !msg.query || entry.name.toLowerCase().includes(msg.query.toLowerCase())),
          truncated: false,
        },
      }));
    } else if (msg.type === "file_read") {
      const content = edge.files[msg.path];
      if (!content) {
        ws.send(JSON.stringify({ type: "file_error", requestId: msg.requestId, status: 404, message: "not found" }));
      } else {
        const buf = Buffer.from(content, "utf8");
        ws.send(JSON.stringify({ type: "file_head", requestId: msg.requestId, size: buf.length, name: "README.md", mime: "text/markdown" }));
        ws.send(JSON.stringify({ type: "file_chunk", requestId: msg.requestId, seq: 0, data: buf.toString("base64") }));
        ws.send(JSON.stringify({ type: "file_end", requestId: msg.requestId }));
      }
    } else if (msg.type === "sync_sessions") {
      ws.send(JSON.stringify({
        type: "session_digest",
        body: {
          requestId: msg.requestId,
          workspaces: [{ workspace: WORKSPACE, hash: sessionListDigest(edge.sessions), count: edge.sessions.length }],
          plugins: [
            { id: "claude-code", workspaces: [WORKSPACE] },
            { id: "codex", workspaces: [WORKSPACE] },
          ],
        },
      }));
    }
  });
  ws.on("open", () => {
    ws.send(JSON.stringify({
      type: "register",
      body: {
        protocolVersion: 1,
        runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId,
        hostname: "edge-mac-host",
        plugins: [
          {
            id: "claude-code",
            capabilities: ["execute", "context", "index_read", "session_sync"], source: { kind: "local" },
            contexts: [{ kind: "workspace", path: WORKSPACE, readable: true, resumable: true, writable: true }],
          },
          {
            id: "codex",
            capabilities: ["execute", "context", "index_read", "session_sync"], source: { kind: "local" },
            contexts: [{ kind: "workspace", path: WORKSPACE, readable: true, resumable: true, writable: true }],
          },
        ],
      },
    }));
  });
  t.after(() => ws.terminate());
  await until(() => wsMessages.some(m => m.type === "registered"), "worker registered");
  await until(() => wsMessages.some(m => m.type === "session_sync_config"), "sync config pushed");

  // Push initial session digest so session_index is populated.
  ws.send(JSON.stringify({
    type: "session_digest",
    body: {
      workspaces: [{ workspace: WORKSPACE, hash: sessionListDigest(edge.sessions), count: edge.sessions.length }],
      plugins: [
        { id: "claude-code", workspaces: [WORKSPACE] },
        { id: "codex", workspaces: [WORKSPACE] },
      ],
    },
  }));
  await until(() => handle.store.db.prepare("SELECT COUNT(*) AS cnt FROM session_index WHERE worker_id = ?").get(workerId).cnt === 2, "session_index synced");
  await until(async () => {
    const cat = await api("GET", "/console/catalog");
    const dev = cat.payload.devices.find(d => d.workerId === workerId);
    const summary = dev?.plugins?.[0]?.contexts?.find(c => c.path === WORKSPACE)?.summary;
    return summary?.state === "ready" && summary?.text === "初始项目摘要";
  }, "initial project summary ready");

  return { dir, base, api, handle, state, workerId, boundSessionId, bypassSessionId, edge, ws };
}

test("dream: isolated dream Pi session reads main, watcher, and multi-harness edge instructions to update MEMORY.md and project summary", { timeout: 20000 }, async t => {
  const { dir, api, handle, state, workerId, boundSessionId, bypassSessionId, edge } = await setupEnv(t);

  // Add user note (must remain untouched).
  await api("POST", `/console/devices/${workerId}/note`, { note: "办公 Mac，优先跑认证仓库，不要改此备注" });
  // Trigger a main message creating a task so watcher & binding & session_brief exist.
  await api("POST", "/console/messages", { requestId: randomUUID(), text: "请帮我创建任务检查边缘仓库", source: "web" });
  await until(() => handle.store.listRootTasks().length === 1, "root task created");
  await until(() => {
    const rootId = handle.store.listRootTasks()[0].taskId;
    return [rootId, ...handle.store.childTaskIds(rootId)].flatMap(id => handle.store.reportsForTask(id)).length >= 1;
  }, "session_brief report recorded");

  const toolCalls = [];
  state.dreamScript = async ({ input }) => {
    assert.ok(input.systemPrompt.includes(SUMMARY_SPEC));
    const tools = Object.fromEntries((input.extraTools ?? []).map(tool => [tool.name, tool]));
    const call = async (name, params) => {
      const res = await tools[name].execute(randomUUID(), params);
      toolCalls.push({ name, isError: !!res.isError, text: res.content[0]?.text ?? "" });
      return JSON.parse(res.content[0].text);
    };

    const overview = await call("dream_read_memory", { target: "overview" });
    assert.equal(overview.index, null);

    const mainCtx = await call("dream_read_main_context", { limit: 20 });
    assert.ok(mainCtx.messages.some(m => m.text.includes("创建任务")));

    const taskList = await call("dream_read_watcher_context", {});
    assert.equal(taskList.tasks.length, 1);
    assert.equal(taskList.tasks[0].hasNativeFollowup, true);
    const taskDetail = await call("dream_read_watcher_context", { taskId: taskList.tasks[0].taskId });
    assert.ok(taskDetail.reports.some(r => r.kind === "session_brief"));

    const devAct = await call("dream_list_device_activity", { refreshLive: true });
    const dev = devAct.devices.find(d => d.workerId === workerId);
    assert.equal(dev.userNote, "办公 Mac，优先跑认证仓库，不要改此备注");
    assert.equal(dev.userNoteReadOnly, true);
    const wsInfo = dev.workspaces[0];
    assert.deepEqual(wsInfo.harnesses, ["claude-code", "codex"]);
    assert.equal(wsInfo.summary?.text, "初始项目摘要");
    assert.equal(wsInfo.summaryBusy, false);
    const bypassed = wsInfo.sessions.find(s => s.sessionId === bypassSessionId);
    const bound = wsInfo.sessions.find(s => s.sessionId === boundSessionId);
    assert.equal(bypassed.bypassedCenter, true);
    assert.equal(bypassed.isNewOrUpdated, true);
    assert.equal(bypassed.pluginId, "codex");
    assert.equal(bound.bypassedCenter, false);
    assert.equal(bound.hasNativeFollowup, true);
    assert.equal(bound.pluginId, "claude-code");

    const outline = await call("dream_inspect_edge_session", {
      workerId, workspace: WORKSPACE, sessionId: bypassSessionId, pluginId: "codex", mode: "outline",
    });
    assert.match(outline.firstPrompt, /mTLS/);
    assert.equal(outline.fromCenter, false);
    assert.equal(outline.goal?.objective, "Finish mTLS rollout and tests");
    assert.equal(outline.goal?.status, "active");

    const excerpt = await call("dream_inspect_edge_session", {
      workerId, workspace: WORKSPACE, sessionId: bypassSessionId, pluginId: "codex", mode: "excerpt", limitBytes: 2048,
    });
    assert.match(excerpt.excerpt, /mTLS/);
    assert.equal(excerpt.sourceFormat, "codex-thread-items");

    const dirList = await call("dream_inspect_edge_session", {
      workerId, workspace: WORKSPACE, mode: "list_dir",
    });
    assert.ok(dirList.entries.some(e => e.name === "README.md"));

    const readme = await call("dream_inspect_edge_session", {
      workerId, workspace: WORKSPACE, mode: "read_file", path: "README.md",
    });
    assert.match(readme.text, /Edge Auth Repo/);

    await call("dream_write_memory", {
      target: "topic",
      slug: "recent-focus",
      content: "# 2026-12-07 近期动态\n- 用户在 edge-mac 上绕过中心直接在 Codex 推进认证 mTLS 改造并补充单测。",
    });
    await call("dream_write_memory", {
      target: "index",
      content: "# Superagent Memory Index\n\n## 近期在做 (2026-12-07)\n- edge-mac (`/tmp/dream-edge-workspace`)：用户直接与 Codex / Claude Code 推进 mTLS 认证改造与测试。\n\n## 专题索引\n- `topics/recent-focus.md`：近期跨设备详情\n",
    });
    await call("dream_update_project_summary", {
      workerId,
      workspace: WORKSPACE,
      text: "认证服务仓库（2026-12-07 正在 Codex/Claude Code 双端推进 mTLS 改造与单测）。习惯：常在原生端直接续聊。",
    });
    await call("dream_finish", {
      summary: "已整合主对话、Watcher 简报与 edge-mac 绕过中心原生会话（mTLS 改造），更新 MEMORY.md 与项目摘要。",
      highlights: ["edge-mac: 发现绕过中心 Codex 会话 Direct Auth Refactor (mTLS 改造)"],
    });
  };

  const runRes = await api("POST", "/console/dream/run", { wait: true, reason: "test-e2e" });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.payload.run.status, "completed");
  assert.equal(runRes.payload.run.canRollback, true);
  assert.equal(runRes.payload.run.stats.inspectedSessions, 2);
  assert.equal(runRes.payload.run.stats.updatedIndex, true);
  assert.deepEqual(runRes.payload.run.stats.updatedTopics, ["recent-focus"]);
  assert.deepEqual(runRes.payload.run.stats.updatedProjects, [{ workerId, workspace: WORKSPACE }]);
  assert.deepEqual(runRes.payload.run.stats.updatedDevices, [workerId]);
  assert.deepEqual(edge.seenOutlinePluginIds, ["codex"]);

  // Verify isolated dream tool set (strictly 8 tools, no bash/route/decide).
  assert.deepEqual([...state.dreamExtraTools[0]].sort(), [
    "dream_read_memory",
    "dream_read_main_context",
    "dream_read_watcher_context",
    "dream_list_device_activity",
    "dream_inspect_edge_session",
    "dream_write_memory",
    "dream_update_project_summary",
    "dream_finish",
  ].sort());

  const memDir = join(dir, "center", "workspace", "memory");
  assert.ok(existsSync(join(memDir, "MEMORY.md")));
  assert.ok(existsSync(join(memDir, "topics", "recent-focus.md")));
  assert.ok(existsSync(join(memDir, "DREAMS.md")));
  assert.match(readFileSync(join(memDir, "MEMORY.md"), "utf8"), /mTLS 认证改造/);
  const outputs = (await api("GET", "/console/outputs")).payload.outputs;
  assert.ok(!outputs.some(output => output.source === "dream" || /^(memory\/|outputs\/dream\/)/.test(output.path ?? "")));
  assert.ok(!existsSync(join(dir, "center", "workspace", "outputs", "dream")));

  // The user's device note is untouched while the catalog summary updates.
  const dreamStatus = await api("GET", "/console/dream");
  assert.equal(dreamStatus.status, 200);
  assert.match(dreamStatus.payload.memoryPreview, /Superagent Memory Index/);
  assert.ok(dreamStatus.payload.runs.some(run => run.status === "completed"));
  assert.ok(dreamStatus.payload.watermark.seenSessions[`${workerId}::${WORKSPACE}::${bypassSessionId}`]);

  const topicRes = await api("GET", "/console/dream/memory?topic=recent-focus");
  assert.equal(topicRes.status, 200);
  assert.match(topicRes.payload.content, /edge-mac/);

  const catRes = await api("GET", "/console/catalog");
  const catDev = catRes.payload.devices.find(d => d.workerId === workerId);
  assert.equal(catDev.note, "办公 Mac，优先跑认证仓库，不要改此备注");
  for (const plugin of catDev.plugins) {
    const ctxSummary = plugin.contexts?.find(c => c.path === WORKSPACE)?.summary;
    assert.equal(ctxSummary?.state, "ready");
    assert.match(ctxSummary?.text ?? "", /mTLS 改造与单测/);
  }

  // The current index is visible immediately. Project summaries require a lookup.
  const beforePayloads = state.mainPayloads.length;
  await api("POST", "/console/messages", { requestId: randomUUID(), text: "我最近在忙啥？", source: "web" });
  await until(() => state.mainPayloads.length > beforePayloads, "main payload after dream");
  const latestPayload = state.mainPayloads.at(-1);
  assert.ok(latestPayload.memory);
  assert.match(latestPayload.memory.index, /mTLS 认证改造/);
  assert.equal(latestPayload.memory.topicsDir, "memory/topics");
  const routedDev = latestPayload.workers.find(w => w.workerId === workerId);
  assert.ok(routedDev);
  assert.equal(routedDev.projects, undefined);
  const projects = state.mainTools.find(tool => tool.name === "superagent_projects");
  const lookup = await projects.execute("read", { workerId, workspace: WORKSPACE });
  assert.match(JSON.parse(lookup.content[0].text).summary, /认证服务仓库/);
});

test("main output tool publishes a named file, local website routes, and deployed links", async t => {
  const { dir, api, handle, state } = await setupEnv(t);
  await until(() => handle.pi.ready, "main output tool initialized");
  const tool = state.mainTools.find(item => item.name === "superagent_publish_output");
  assert.ok(tool);
  const workspace = join(dir, "center", "workspace");
  mkdirSync(join(workspace, "outputs", "demo", "nested"), { recursive: true });
  const relative = "outputs/demo/nested/Report 1.md";
  writeFileSync(join(workspace, relative), "# Demo output");
  assert.ok(!(await tool.execute("file", { kind: "file", path: relative, title: "Published report" })).isError);
  for (const path of ["/docs", "/metrics"]) {
    assert.ok(!(await tool.execute(path, { kind: "web", port: 5173, path })).isError);
  }
  assert.ok(!(await tool.execute("public", { kind: "web", url: "https://example.test/demo", title: "Public demo" })).isError);
  assert.ok((await tool.execute("unsafe-site", { kind: "web", url: "javascript:alert(1)" })).isError);
  assert.ok((await tool.execute("missing", { kind: "file", path: "missing.md" })).isError);
  const all = (await api("GET", "/console/outputs")).payload.outputs;
  const index = all.filter(item => item.source === "published");
  assert.deepEqual(index.filter(item => item.port === 5173).map(item => item.path).sort(), ["/docs", "/metrics"]);
  assert.equal(index.find(item => item.path === relative)?.title, "Published report");
  assert.equal(index.find(item => item.title === "Public demo")?.url, "https://example.test/demo");
});

test("dream: enforces guardrails, per-device consent, concurrency lock, and exact rollback of memory & project summary", { timeout: 20000 }, async t => {
  const { dir, api, handle, state, workerId, bypassSessionId } = await setupEnv(t);
  handle.dream.memoryStore.writeIndex("# Baseline Memory\n- initial line\n");
  handle.dream.memoryStore.writeTopic("baseline", "# Baseline Topic\n");
  const prevProfile = handle.dream.memoryStore.readIndex();
  assert.ok(prevProfile);

  // Disable dreaming on this device.
  const setRes = await api("POST", "/console/dream/settings", {
    devices: { [workerId]: { allowDream: false } },
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.payload.settings.devices[workerId].allowDream, false);

  // Validate soft prompt constraints & safety guardrails inside dream session.
  state.dreamScript = async ({ input }) => {
    const tools = Object.fromEntries((input.extraTools ?? []).map(tool => [tool.name, tool]));
    // 1. > 200 lines is allowed (soft constraint) and returns a non-blocking warning
    const tooLong = Array.from({ length: 205 }, (_, i) => `- line ${i}`).join("\n");
    const overRes = await tools.dream_write_memory.execute(randomUUID(), { target: "index", content: tooLong });
    assert.equal(overRes.isError, false);
    const overBody = JSON.parse(overRes.content[0].text);
    assert.match(overBody.warning, /205 lines/);

    // 2. Chinese topic slugs work; path traversal is still blocked
    const cnTopic = await tools.dream_write_memory.execute(randomUUID(), { target: "topic", slug: "近期动态", content: "# 近期动态\n" });
    assert.equal(cnTopic.isError, false);
    const badSlug = await tools.dream_write_memory.execute(randomUUID(), { target: "topic", slug: "../escape", content: "bad" });
    assert.equal(badSlug.isError, true);

    // 3. disallowed device excluded & blocked
    const act = JSON.parse((await tools.dream_list_device_activity.execute(randomUUID(), {})).content[0].text);
    assert.equal(act.devices.find(d => d.workerId === workerId).dreamAllowed, false);
    const inspectBlocked = await tools.dream_inspect_edge_session.execute(randomUUID(), {
      workerId, workspace: WORKSPACE, sessionId: bypassSessionId, mode: "outline",
    });
    assert.equal(inspectBlocked.isError, true);
    const sumBlocked = await tools.dream_update_project_summary.execute(randomUUID(), {
      workerId, workspace: WORKSPACE, text: "should not overwrite",
    });
    assert.equal(sumBlocked.isError, true);

    await tools.dream_finish.execute(randomUUID(), { summary: "soft constraints & safety verified" });
  };

  const guardRun = await api("POST", "/console/dream/run", { wait: true });
  assert.equal(guardRun.status, 200);
  assert.equal(guardRun.payload.run.canRollback, true);
  // Restore clean baseline before testing concurrency & rollback.
  await api("POST", `/console/dream/runs/${guardRun.payload.run.runId}/rollback`, {});
  assert.match(handle.dream.memoryStore.readIndex(), /Baseline Memory/);
  assert.equal(handle.dream.memoryStore.readTopic("近期动态"), null);

  // Re-enable device, test path traversal in project file read, soft project summary constraint, concurrency 409 & exact rollback.
  await api("POST", "/console/dream/settings", { devices: { [workerId]: { allowDream: true } } });
  let releaseDream;
  const gate = new Promise(resolve => { releaseDream = resolve; });
  const longSummary = "认证服务。\n【近期进展】".padEnd(SUMMARY_SOFT_CHARS + 1, "字");
  state.dreamScript = async ({ input }) => {
    const tools = Object.fromEntries((input.extraTools ?? []).map(tool => [tool.name, tool]));
    await gate;
    const traversalRes = await tools.dream_inspect_edge_session.execute(randomUUID(), {
      workerId, workspace: WORKSPACE, mode: "read_file", path: "../escape.txt",
    });
    assert.equal(traversalRes.isError, true);

    await tools.dream_write_memory.execute(randomUUID(), {
      target: "index",
      content: "# Mutated Memory\n- temporary line\n",
    });
    await tools.dream_write_memory.execute(randomUUID(), {
      target: "topic",
      slug: "new-temp",
      content: "# Temp Topic\n",
    });
    // The guideline is advisory, and the hard limit reports the actual saved length.
    const update = async text => {
      const result = await tools.dream_update_project_summary.execute(randomUUID(), { workerId, workspace: WORKSPACE, text });
      assert.equal(result.isError, false);
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await update(longSummary.slice(0, SUMMARY_SOFT_CHARS))).warning, undefined);
    const capped = await update("字".repeat(SUMMARY_MAX_CHARS + 1));
    assert.equal(capped.chars, SUMMARY_MAX_CHARS);
    assert.match(capped.warning, /truncated/);
    assert.equal(handle.store.getProjectSummary(workerId, WORKSPACE).text.length, SUMMARY_MAX_CHARS);
    assert.match((await update(longSummary)).warning, /soft guideline/i);

    await tools.dream_finish.execute(randomUUID(), { summary: "mutated state" });
  };

  const firstRunRes = await api("POST", "/console/dream/run", {});
  assert.equal(firstRunRes.status, 202);
  const runId = firstRunRes.payload.run.runId;

  const conflictRes = await api("POST", "/console/dream/run", {});
  assert.equal(conflictRes.status, 409);

  releaseDream();
  await handle.dream.waitForActive();

  const memDir = join(dir, "center", "workspace", "memory");
  assert.match(readFileSync(join(memDir, "MEMORY.md"), "utf8"), /Mutated Memory/);
  assert.ok(existsSync(join(memDir, "topics", "new-temp.md")));
  const mutatedCat = await api("GET", "/console/catalog");
  const mutatedSum = mutatedCat.payload.devices.find(d => d.workerId === workerId)
    ?.plugins?.[0]?.contexts?.find(c => c.path === WORKSPACE)?.summary;
  assert.equal(mutatedSum?.text, longSummary);

  const rbRes = await api("POST", `/console/dream/runs/${runId}/rollback`, {});
  assert.equal(rbRes.status, 200);
  assert.equal(rbRes.payload.run.status, "rolled_back");
  assert.match(readFileSync(join(memDir, "MEMORY.md"), "utf8"), /Baseline Memory/);
  assert.equal(existsSync(join(memDir, "topics", "new-temp.md")), false);
  assert.ok(existsSync(join(memDir, "topics", "baseline.md")));
  assert.match(readFileSync(join(memDir, "DREAMS.md"), "utf8"), /已回滚做梦批次/);
  const restoredCat = await api("GET", "/console/catalog");
  const restoredSum = restoredCat.payload.devices.find(d => d.workerId === workerId)
    ?.plugins?.[0]?.contexts?.find(c => c.path === WORKSPACE)?.summary;
  assert.equal(restoredSum?.text, "初始项目摘要");
});

test("dream: configurable schedule interval and startTime compute drift-free nextScheduledAt and gate autoDream", { timeout: 20000 }, async t => {
  const localTs = (year, month, day, hour, min) => new Date(year, month - 1, day, hour, min, 0, 0).getTime();
  let fakeNow = localTs(2026, 12, 7, 20, 0);
  const { api, handle, state, edge, ws, workerId } = await setupEnv(t, { dreamClock: () => fakeNow });

  let dreamCount = 0;
  state.dreamScript = async ({ input }) => {
    dreamCount++;
    const finish = input.extraTools.find(tool => tool.name === "dream_finish");
    await finish.execute(randomUUID(), { summary: `auto dream #${dreamCount}` });
  };

  // Default schedule is every 24h starting at 03:00; at 20:00 it points to tomorrow 03:00.
  const initialStatus = await api("GET", "/console/dream");
  assert.equal(initialStatus.payload.settings.minIntervalHours, 24);
  assert.equal(initialStatus.payload.settings.startTime, "03:00");
  assert.equal(Date.parse(initialStatus.payload.nextScheduledAt), localTs(2026, 12, 8, 3, 0));

  // Configure custom schedule: every 24h at 03:30.
  const schedRes = await api("POST", "/console/dream/settings", { minIntervalHours: 24, startTime: "03:30" });
  assert.equal(schedRes.status, 200);
  assert.equal(Date.parse(schedRes.payload.nextScheduledAt), localTs(2026, 12, 8, 3, 30));

  // At 20:30 (idle 30m, signals ready) -> before 03:30 next day -> does NOT trigger.
  fakeNow = localTs(2026, 12, 7, 20, 30);
  assert.equal(await handle.dream.maybeAutoDream(), null);

  fakeNow = localTs(2026, 12, 8, 3, 20);
  await api("POST", "/console/messages", { requestId: randomUUID(), text: "Recent user activity", source: "web" });
  await until(() => state.mainPayloads.length && !handle.pi.busy, "main message answered");
  fakeNow = localTs(2026, 12, 8, 3, 33);
  assert.equal(await handle.dream.maybeAutoDream(), null, "recent user activity delays a due run");

  // A routine digest at the next tick must not restart the idle countdown.
  fakeNow = localTs(2026, 12, 8, 3, 35);
  const previousSync = handle.sessions.lastSync(workerId)?.at;
  ws.send(JSON.stringify({
    type: "session_digest",
    body: { workspaces: [{ workspace: WORKSPACE, hash: sessionListDigest(edge.sessions), count: edge.sessions.length }], plugins: [{ id: "claude-code", workspaces: [WORKSPACE] }] },
  }));
  await until(() => handle.sessions.lastSync(workerId)?.at !== previousSync, "periodic digest processed");
  const firstAuto = await handle.dream.maybeAutoDream();
  assert.ok(firstAuto);
  assert.equal(firstAuto.trigger, "auto");
  assert.equal(firstAuto.status, "completed");
  assert.equal(dreamCount, 1);

  // Drift-free check: even though run completed at 03:35, next run anchors cleanly to 2026-12-09 03:30.
  assert.equal(Date.parse(handle.dream.nextScheduledAt()), localTs(2026, 12, 9, 3, 30));

  // Clearing startTime (null) falls back to pure interval mode.
  const noStart = await api("POST", "/console/dream/settings", { minIntervalHours: 6, startTime: null });
  assert.equal(noStart.status, 200);
  assert.equal(noStart.payload.settings.startTime, null);
  assert.equal(Date.parse(noStart.payload.nextScheduledAt), localTs(2026, 12, 8, 3, 35) + 6 * 3600_000);

  // Push 2 brand-new edge sessions and advance past 6h + idle -> triggers pure-interval run.
  edge.sessions.push(
    { sessionId: randomUUID(), updatedAt: "2026-12-08T08:00:00Z", sizeBytes: 500, title: "New edge 1", resumable: true, pluginId: "claude-code" },
    { sessionId: randomUUID(), updatedAt: "2026-12-08T08:30:00Z", sizeBytes: 500, title: "New edge 2", resumable: true, pluginId: "claude-code" },
  );
  ws.send(JSON.stringify({
    type: "session_digest",
    body: { workspaces: [{ workspace: WORKSPACE, hash: sessionListDigest(edge.sessions), count: edge.sessions.length }], plugins: [{ id: "claude-code", workspaces: [WORKSPACE] }] },
  }));
  await until(() => handle.store.db.prepare("SELECT COUNT(*) AS cnt FROM session_index WHERE worker_id = ?").get(workerId).cnt === 4, "4 sessions synced");

  fakeNow = localTs(2026, 12, 8, 10, 0);
  const secondAuto = await handle.dream.maybeAutoDream();
  assert.ok(secondAuto);
  assert.equal(dreamCount, 2);

  // 36h and 7-day schedules use exact interval math without rounding 36h to 48h or truncating at 5 days.
  fakeNow = localTs(2026, 12, 8, 12, 0);
  const h36 = await api("POST", "/console/dream/settings", { enabled: true, minIntervalHours: 36, startTime: "03:00" });
  assert.equal(Date.parse(h36.payload.nextScheduledAt), localTs(2026, 12, 9, 15, 0));
  const d7 = await api("POST", "/console/dream/settings", { enabled: true, minIntervalHours: 168, startTime: "03:00" });
  assert.equal(Date.parse(d7.payload.nextScheduledAt), localTs(2026, 12, 15, 3, 0));

  // Disable via settings -> nextScheduledAt becomes null and maybeAutoDream returns null.
  const disabled = await api("POST", "/console/dream/settings", { enabled: false });
  assert.equal(disabled.payload.nextScheduledAt, null);
  assert.equal(await handle.dream.maybeAutoDream(), null);
});

test("dream: after a restart the idle countdown resumes from stored user activity", async t => {
  const { dir, api, handle, state } = await setupEnv(t);
  await api("POST", "/console/dream/settings", { startTime: null });
  await api("POST", "/console/messages", { requestId: randomUUID(), text: "Last activity before restart", source: "web" });
  await until(() => state.mainPayloads.length && !handle.pi.busy, "main message answered");
  const lastActivity = Date.parse(handle.store.db.prepare(
    "SELECT MAX(created_at) AS at FROM router_events WHERE kind = 'user_message'",
  ).get().at);
  let fakeNow = lastActivity + 14 * 60_000;
  const stateDir = join(dir, "center");
  const restarted = new DreamManager({
    store: handle.store,
    devices: new DeviceRegistry(handle.store),
    sessionIndex: new SessionIndex(handle.store),
    pi: handle.pi,
    workspaceDir: join(stateDir, "workspace"),
    stateDir,
    queryContext: async () => ({ sessions: [] }),
    workerOnline: () => true,
    autoLoop: false,
    now: () => fakeNow,
  });
  assert.equal(await restarted.maybeAutoDream(), null);
  fakeNow = lastActivity + 16 * 60_000;
  try {
    const run = await restarted.maybeAutoDream();
    assert.equal(run?.trigger, "auto");
    assert.equal(run?.status, "completed");
  } finally {
    await restarted.dispose();
  }
});

test("dream localClock derives todayDate in the user's time zone, not UTC", async () => {
  const { localClock } = await import("../dist/center/dream/prompt.js");
  // 2026-12-09T19:00:43Z is 03:00:43 on 2026-12-10 in Asia/Shanghai.
  const ms = Date.parse("2026-12-09T19:00:43.770Z");
  assert.deepEqual(localClock(ms, "Asia/Shanghai"), {
    now: "2026-12-10T03:00:43+08:00", todayDate: "2026-12-10", timeZone: "Asia/Shanghai",
  });
  assert.equal(localClock(ms, "UTC").now, "2026-12-09T19:00:43+00:00");
  assert.equal(localClock(ms, "America/New_York").todayDate, "2026-12-09");
  assert.equal(localClock(ms, "America/New_York").now, "2026-12-09T14:00:43-05:00");
  assert.equal(localClock(ms, "Asia/Kolkata").now, "2026-12-10T00:30:43+05:30");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { CONSOLE_SUBPROTOCOL } from "../dist/center/console-events.js";
import {
  arrangeTasks, backoffDelay, buildTimeline, cleanSessionTitle, describeError, excerptProgress,
  folderBaseName, formatQuestionAnswer, friendlyPluginName, isSendShortcut, lastSequence, mergeHistory, messageBody,
  parseResourceUrl, parseSessionTurns, sessionChip, taskListQuery, visibleQuestions,
} from "../dist/web-static/core.js";

// The browser client is TypeScript compiled by tsc into dist/web-static;
// these checks scan the built output the center actually serves.
const STATIC_DIR = fileURLToPath(new URL("../dist/web-static/", import.meta.url));

function fixtureEnv(t, dir) {
  const agentDir = join(dir, "pi");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { localtest: {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
    models: [{ id: "unused", name: "Unused in web workbench test" }],
  } } }));
  const env = {
    SUPERAGENT_CLI_TOKEN: randomUUID(),
    SUPERAGENT_PI_PROVIDER: "localtest",
    SUPERAGENT_PI_MODEL: "unused",
    PI_CODING_AGENT_DIR: agentDir,
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

const message = (sequence, text = `m${sequence}`) => ({
  id: `t:${sequence}`, sequence, taskId: "00000000-0000-4000-8000-000000000001",
  role: "user", kind: "message", text, createdAt: new Date(sequence * 1000).toISOString(),
});

test("workbench helpers: history merge dedupes by sequence across overlapping pages", () => {
  const first = mergeHistory([], [message(3), message(1), message(2)]);
  assert.deepEqual(first.map(item => item.sequence), [1, 2, 3]);
  // Reconnect replays an overlapping after= page plus an older before= page.
  const merged = mergeHistory(mergeHistory(first, [message(3), message(4), message(5)]), [message(1), message(0.5)]);
  assert.deepEqual(merged.map(item => item.sequence), [1, 2, 3, 4, 5], "non-integer sequence ignored, each once");
  assert.equal(lastSequence(merged), 5);
  assert.equal(lastSequence([]), 0);
  // A re-fetched entry replaces the earlier copy instead of duplicating it.
  assert.equal(mergeHistory(merged, [message(2, "edited")]).find(item => item.sequence === 2).text, "edited");
});

test("workbench helpers: visibleQuestions hides replyPending and dismissed questions", () => {
  const questions = [
    { id: "q1", taskId: "t1", text: "first", replyPending: false },
    { id: "q2", taskId: "t1", text: "second", replyPending: true },
    { id: "q3", taskId: "t2", text: "third", replyPending: false },
    { id: "q4", taskId: "t2", text: "fourth", replyPending: false },
  ];
  assert.deepEqual(visibleQuestions(questions).map(q => q.id), ["q1", "q3", "q4"]);
  assert.deepEqual(visibleQuestions(questions, new Set(["q3"])).map(q => q.id), ["q1", "q4"]);
  assert.deepEqual(visibleQuestions([], new Set(["q1"])), []);
});

test("workbench helpers: formatQuestionAnswer combines options and custom notes", () => {
  assert.equal(formatQuestionAnswer(["postgres"], ""), "postgres");
  assert.equal(formatQuestionAnswer(["postgres"], "  需要开启连接池  "), "postgres\n需要开启连接池");
  assert.equal(formatQuestionAnswer(["A", "B"], ""), "A, B");
  assert.equal(formatQuestionAnswer(["A", "B"], "优先做 A"), "A, B\n优先做 A");
  assert.equal(formatQuestionAnswer([], "  自定义答案  "), "自定义答案");
  assert.equal(formatQuestionAnswer(["  ", ""], "   "), "");
});

test("workbench helpers: task arrangement, queries, bodies, timeline, errors", () => {
  const rows = [
    { taskId: "a", text: "done", status: "completed", updatedAt: "2026-01-03T00:00:00.000Z", archived: false, root: true },
    { taskId: "b", text: "run", status: "running", updatedAt: "2026-01-01T00:00:00.000Z", archived: false, root: true },
    { taskId: "c", text: "ask", status: "failed", updatedAt: "2026-01-02T00:00:00.000Z", archived: true, root: true },
  ];
  const arranged = arrangeTasks(rows, [{ taskId: "c", pendingQuestionCount: 1, watcher: { state: "active" }, sessions: [] }]);
  assert.deepEqual(arranged.map(task => task.taskId), ["c", "b", "a"], "pinned first, newest first within group");
  assert.equal(arranged[0].watcher.state, "active");

  assert.equal(taskListQuery({}), "");
  assert.equal(taskListQuery({ status: "running,waiting", archived: "false", q: "  hi  " }), "?status=running%2Cwaiting&archived=false&q=hi");

  const requestId = randomUUID();
  assert.deepEqual(messageBody({ requestId, text: "x" }), { requestId, text: "x", source: "web" });
  assert.deepEqual(messageBody({ requestId, text: "x", target: "new" }), { requestId, text: "x", source: "web", newTask: true });
  assert.deepEqual(messageBody({ requestId, text: "x", target: "t1", questionId: "q1" }),
    { requestId, text: "x", source: "web", taskId: "t1", questionId: "q1" });

  const timeline = buildTimeline({
    dispatches: [{ dispatchId: "d1", taskId: "t", workerId: "w", pluginId: "p", status: "completed",
      createdAt: "2026-01-01T00:00:01.000Z", finishedAt: "2026-01-01T00:00:05.000Z", resultStatus: "completed", resultSummary: "ok" }],
    bindings: [{ taskId: "t", bindingId: "b", harnessSessionRef: "s", createdAt: "2026-01-01T00:00:02.000Z" }],
    reports: [{ taskId: "t", kind: "progress", body: { text: "half" }, receivedAt: "2026-01-01T00:00:03.000Z" }],
    conversation: [{ taskId: "t", role: "user", kind: "message", text: "go", createdAt: "2026-01-01T00:00:00.000Z" }],
  });
  assert.deepEqual(timeline.map(event => event.kind), ["message", "dispatch", "binding", "report", "result"]);
  assert.equal(timeline[3].body, "half");

  assert.match(describeError(409, { error: "already finished" }), /冲突.*already finished/);
  assert.match(describeError(503, { error: "worker offline" }), /503.*worker offline/);
  assert.equal(backoffDelay(0), 500);
  assert.equal(backoffDelay(100), 30_000);
});

test("the timeline separates native activity from worker connectivity and renders progress", () => {
  const dispatch = {
    dispatchId: "d", taskId: "t", status: "started", workerOnline: true, pluginId: "codex",
    createdAt: "2026-12-15T01:00:00Z",
    activity: {
      lastEvent: "tool", eventCount: 5, lastEventAt: "2026-12-15T01:00:10Z",
      observedAt: "2026-12-15T01:02:00Z", activeTool: "Bash", leaseRemainingMs: 650_000,
    },
    progress: [
      { kind: "commentary", text: "正在检查认证模块", at: "2026-12-15T01:00:05Z", seq: 0, receivedAt: "2026-12-15T01:00:06Z" },
      { kind: "tools", text: "Bash ×3", count: 3, at: "2026-12-15T01:01:00Z", seq: 1, receivedAt: "2026-12-15T01:01:01Z" },
    ],
  };
  const events = buildTimeline({ dispatches: [dispatch] });
  assert.equal(events.length, 4);
  assert.equal(events[1].at, dispatch.progress[0].receivedAt);
  assert.match(events[1].title, /过程进展/);
  assert.equal(events[1].body, "正在检查认证模块");
  assert.match(events[2].title, /工具活动/);
  assert.equal(events[2].body, "Bash ×3");
  assert.equal(events[3].at, dispatch.activity.observedAt);
  assert.match(events[3].body, /心跳/);
  assert.match(events[3].body, /当前工具：Bash/);
  assert.match(events[3].body, /租约剩余约 11 分钟/);
  const offline = buildTimeline({ dispatches: [{ ...dispatch, progress: [], workerOnline: false }] });
  assert.equal(offline.length, 1);
  assert.match(offline[0].title, /设备离线/);
});

test("workbench helpers: session tree chips distinguish running/history/unknown", () => {
  // Sessions carry dispatch statuses; the tree must not test task statuses
  // like "running"/"waiting" — active dispatches are claimed/started.
  assert.equal(sessionChip("claimed").label, "运行中");
  assert.equal(sessionChip("started").label, "运行中");
  assert.equal(sessionChip("claimed").tone, "tone-active");
  assert.equal(sessionChip("pending").label, "执行状态未知");
  assert.equal(sessionChip("execution_unknown").label, "执行状态未知");
  // waiting is a live session paused on a question, not a finished one.
  assert.equal(sessionChip("waiting").label, "待答复");
  assert.match(sessionChip("completed").label, /^历史会话/);
  assert.match(sessionChip("cancelled").label, /^历史会话/);
  assert.equal(sessionChip("failed").tone, "tone-muted");
});

test("workbench helpers: excerpt progress is the scanned source position", () => {
  // Redaction shrinks content, so served bytes understate consumption;
  // nextOffsetBytes (scanner position in the source file) is authoritative.
  assert.equal(excerptProgress({ offsetBytes: 0, servedBytes: 300, nextOffsetBytes: 1000, totalBytes: 2000 }), 1000);
  assert.equal(excerptProgress({ offsetBytes: 500, servedBytes: 300, nextOffsetBytes: 1300, totalBytes: 2000 }), 1300);
  // A shrinking transcript (or a missing nextOffset) never exceeds totalBytes.
  assert.equal(excerptProgress({ offsetBytes: 500, servedBytes: 300, nextOffsetBytes: 5000, totalBytes: 2000 }), 2000);
  assert.equal(excerptProgress({ offsetBytes: 500, servedBytes: 300, nextOffsetBytes: 0, totalBytes: 2000 }), 800);
});

test("workbench helpers: parseResourceUrl classifies cross-worker files and port links", () => {
  assert.deepEqual(parseResourceUrl("sa-file://home-cloud/home/dev/out.png"), {
    kind: "file", workerId: "home-cloud", path: "/home/dev/out.png", fileKind: "image",
  });
  assert.deepEqual(parseResourceUrl("sa-file://win-pc/C:/Users/me/report.pdf"), {
    kind: "file", workerId: "win-pc", path: "C:/Users/me/report.pdf", fileKind: "pdf",
  });
  assert.deepEqual(parseResourceUrl("sa-file://center/report.docx"), {
    kind: "file", workerId: "center", path: "report.docx", fileKind: "docx",
  });
  assert.deepEqual(parseResourceUrl("sa-file://center//tmp/spec.pdf"), {
    kind: "file", workerId: "center", path: "/tmp/spec.pdf", fileKind: "pdf",
  });
  assert.deepEqual(parseResourceUrl("sa-port://home-cloud:5173/dashboard"), {
    kind: "web", workerId: "home-cloud", port: 5173, path: "/dashboard",
  });
  assert.deepEqual(parseResourceUrl("/console/files/w1?path=%2Ftmp%2Fnotes.md"), {
    kind: "file", workerId: "w1", path: "/tmp/notes.md", fileKind: "markdown",
  });
  assert.deepEqual(parseResourceUrl("/console/proxy/w1/8080"), {
    kind: "web", workerId: "w1", port: 8080, path: "/",
  });
  assert.equal(parseResourceUrl("https://example.com"), null);
});

test("workbench helpers: session transcript parser and friendly names hide harness noise", () => {
  assert.equal(friendlyPluginName("claude-code"), "Claude Code");
  assert.equal(folderBaseName("/home/dev/work/my-app/"), "my-app");
  assert.equal(folderBaseName("D:\\code\\companion"), "companion");
  assert.equal(folderBaseName("C:\\Users\\Administrator\\Documents\\Codex\\"), "Codex");
  assert.equal(folderBaseName("/"), "/");
  assert.equal(cleanSessionTitle("<system-reminder>secret</system-reminder>  修复 登录 bug "), "修复 登录 bug");

  const raw = [
    "[user] <system-reminder>internal prompt</system-reminder>请帮我分析日志",
    "[assistant] 好的，先看下错误：",
    "[tool: Read]",
    "[user] [tool_result x1]",
    "[assistant] **原因**：端口被占用。",
    "建议改为 `8787`。<local-command-caveat>hidden</local-command-caveat>",
  ].join("\n");
  assert.deepEqual(parseSessionTurns(raw), [
    { role: "user", text: "请帮我分析日志" },
    { role: "assistant", text: "好的，先看下错误：\n\n**原因**：端口被占用。\n建议改为 `8787`。" },
  ]);
  const claude = { sourceFormat: "claude-code-jsonl" };
  assert.deepEqual(parseSessionTurns(raw, claude), [
    { role: "user", text: "请帮我分析日志" },
    { role: "assistant", text: "**原因**：端口被占用。\n建议改为 `8787`。" },
  ]);
  assert.deepEqual(parseSessionTurns(
    "[user] 处理一下\n[assistant:final_answer] 已完成。\n[assistant] 接下来我查一下", { ...claude, truncated: true },
  ), [
    { role: "user", text: "处理一下" },
    { role: "assistant", text: "已完成。" },
  ]);
  assert.deepEqual(parseSessionTurns([
    "[user] 看一下失败原因",
    "[assistant:commentary] 我先查看日志",
    "多行中间输出不应出现在结果中。",
    "[assistant:thinking] 临时推理",
    "[command] npm test",
    "[assistant] 结论：测试数据缺失。",
    "[assistant:commentary] 正在处理另外一轮。",
  ].join("\n")), [
    { role: "user", text: "看一下失败原因" },
    { role: "assistant", text: "结论：测试数据缺失。" },
  ]);
});

test("composer send shortcut respects modifiers and input methods", () => {
  const enter = { key: "Enter", keyCode: 13, isComposing: false, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
  assert.equal(isSendShortcut(enter, "enter"), true);
  assert.equal(isSendShortcut(enter, "ctrl-enter"), false);
  assert.equal(isSendShortcut({ ...enter, ctrlKey: true }, "ctrl-enter"), true);
  assert.equal(isSendShortcut({ ...enter, ctrlKey: true }, "enter"), false);
  assert.equal(isSendShortcut({ ...enter, shiftKey: true }, "enter"), false);
  assert.equal(isSendShortcut({ ...enter, isComposing: true }, "enter"), false);
  assert.equal(isSendShortcut({ ...enter, keyCode: 229, ctrlKey: true }, "ctrl-enter"), false);
});

test("workbench assets: served with CSP, no inline code, modules parse, ids resolve", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-workbench-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir });
  t.after(() => center.close());
  const base = `http://127.0.0.1:${center.port}`;
  const password = readFileSync(join(dir, "initial-password.txt"), "utf8").trim();
  const login = await fetch(`${base}/web/login`, {
    method: "POST", headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const pending = await login.json();
  const changed = await fetch(`${base}/web/password`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1", cookie: `superagent_web=${pending.token}` },
    body: JSON.stringify({ currentPassword: password, newPassword: "workbench-password-1" }),
  });
  assert.equal(changed.status, 200);
  const relogin = await fetch(`${base}/web/login`, {
    method: "POST", headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: JSON.stringify({ password: "workbench-password-1" }),
  });
  assert.equal(relogin.status, 200);
  const { token } = await relogin.json();
  const cookie = `superagent_web=${token}`;

  const shell = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get("content-type"), /^text\/html/);
  const csp = shell.headers.get("content-security-policy") ?? "";
  for (const directive of ["default-src 'self'", "img-src", "style-src", "frame-src"]) {
    assert.ok(csp.includes(directive), `CSP includes ${directive}`);
  }
  const html = await shell.text();
  assert.match(html, /id="workbench-app"/);
  assert.match(html, /<script type="module" src="\/web\/static\/workbench\.js"><\/script>/);

  // CSP keeps script-src 'self': no inline scripts, styles or event handlers.
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "no inline <script>");
  assert.doesNotMatch(html, /<style/i);
  assert.doesNotMatch(html, /\s(on[a-z]+|style)\s*=/i);

  // Every referenced asset (and every module those import) is served correctly.
  const assets = new Set([...html.matchAll(/(?:src|href)="(\/web\/static\/[^"]+)"/g)].map(match => match[1]));
  for (const file of readdirSync(STATIC_DIR).filter(name => name.endsWith(".js"))) {
    const source = readFileSync(join(STATIC_DIR, file), "utf8");
    for (const match of source.matchAll(/from\s+"\.\/([^"]+)"/g)) assets.add(`/web/static/${match[1]}`);
  }
  assets.add("/web/static/vendor/mermaid.min.js");
  assert.ok(assets.has("/web/static/core.js") && assets.has("/web/static/dom.js") && assets.has("/web/static/style.css"));
  for (const asset of assets) {
    const response = await fetch(base + asset);
    assert.equal(response.status, 200, asset);
    assert.equal(response.headers.get("content-security-policy"), "default-src 'self'", asset);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", asset);
    const expected = asset.endsWith(".css") ? /^text\/css/ : /^text\/javascript/;
    assert.match(response.headers.get("content-type"), expected, asset);
    assert.ok((await response.text()).length > 0, asset);
  }

  for (const entry of readdirSync(STATIC_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    const source = readFileSync(join(STATIC_DIR, file), "utf8");
    if (file.endsWith(".js")) {
      // Server data must never be parsed as HTML, and browser popup dialogs are forbidden.
      assert.doesNotMatch(source, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/, file);
      assert.doesNotMatch(source, /\beval\(|new Function\(/, file);
      assert.doesNotMatch(source, /(?:window\.|globalThis\.|\b)(?:alert|confirm)\s*\(/, file);
      const check = spawnSync(process.execPath, ["--check", join(STATIC_DIR, file)], { encoding: "utf8" });
      assert.equal(check.status, 0, `${file}: ${check.stderr}`);
    }
    if (file.endsWith(".html")) {
      assert.doesNotMatch(source, /\s(on[a-z]+|style)\s*=|<style/i, file);
      // Every <script src> pointing at a module (uses import/export) must load
      // with type="module": a classic-script load is a SyntaxError in the
      // browser, the handlers never bind, and a native form GET would leak
      // credentials into the URL. Forms must also be POST so even that
      // fallback never puts secrets in the query string.
      for (const [tag, src] of source.matchAll(/<script\b[^>]*?\bsrc="([^"]+)"[^>]*>/g)) {
        const target = join(STATIC_DIR, src.replace(/^\/web\/static\//, ""));
        const usesModules = /\bimport\b|\bexport\b/.test(readFileSync(target, "utf8"));
        if (usesModules) assert.match(tag, /\btype="module"/, `${file}: ${src} uses import/export but is not type="module"`);
      }
      for (const [form] of source.matchAll(/<form\b[^>]*>/g)) {
        assert.match(form, /\bmethod="post"/i, `${file}: form without method="post" leaks fields into the URL when JS fails`);
      }
    }
    if (file.endsWith(".css")) assert.doesNotMatch(source, /@import|url\(\s*["']?https?:/i, file);
  }

  // Every element id any workbench module looks up exists in the shell. The
  // pattern covers both $("id") and the typed $("id", "tag") form.
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  for (const file of readdirSync(STATIC_DIR).filter(name => name.endsWith(".js") && name !== "login.js")) {
    const script = readFileSync(join(STATIC_DIR, file), "utf8");
    for (const [, id] of script.matchAll(/\$\("([^"]+)"(?:\s*,\s*"[^"]+")?\)/g)) {
      assert.ok(ids.has(id), `missing #${id} in workbench.html (${file})`);
    }
  }

  // Bearer header authentication is accepted on /console/events.
  const ws = new WebSocket(`ws://127.0.0.1:${center.port}/console/events`, [CONSOLE_SUBPROTOCOL], {
    headers: { origin: base, authorization: `Bearer ${token}` },
  });
  const [data] = await once(ws, "message");
  assert.deepEqual(JSON.parse(String(data)), { type: "ready" });
  ws.close();
  await once(ws, "close");

  // The page connects with only the HttpOnly session cookie (no stored token).
  const cookieWs = new WebSocket(`ws://127.0.0.1:${center.port}/console/events`, [CONSOLE_SUBPROTOCOL], {
    headers: { origin: base, cookie },
  });
  const [cookieData] = await once(cookieWs, "message");
  assert.deepEqual(JSON.parse(String(cookieData)), { type: "ready" });
  cookieWs.close();
  await once(cookieWs, "close");

  // A cross-site page riding the cookie is rejected by the origin check.
  const foreign = new WebSocket(`ws://127.0.0.1:${center.port}/console/events`, [CONSOLE_SUBPROTOCOL], {
    headers: { origin: "http://evil.example", cookie },
  });
  const [, response] = await once(foreign, "unexpected-response");
  assert.equal(response.statusCode, 401);
  foreign.on("error", () => {});
  foreign.terminate();

  // Without any credential the upgrade fails.
  const anonymous = new WebSocket(`ws://127.0.0.1:${center.port}/console/events`, [CONSOLE_SUBPROTOCOL], {
    headers: { origin: base },
  });
  const [, anonResponse] = await once(anonymous, "unexpected-response");
  assert.equal(anonResponse.statusCode, 401);
  anonymous.on("error", () => {});
  anonymous.terminate();

  // Task detail is available to the web session under /console/tasks/:id.
  const { taskId } = center.store.createTask("detail probe");
  const detail = await fetch(`${base}/console/tasks/${taskId}`, { headers: { cookie } });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.ok(Array.isArray(detailBody.dispatches));
  const missing = await fetch(`${base}/console/tasks/00000000-0000-4000-8000-00000000ffff`, { headers: { cookie } });
  assert.equal(missing.status, 404);
  const unauthorized = await fetch(`${base}/console/tasks/00000000-0000-4000-8000-00000000ffff`);
  assert.equal(unauthorized.status, 401);
});

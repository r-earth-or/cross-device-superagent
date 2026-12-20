import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { handleContextQuery } from "../dist/worker/context-sessions.js";
import { centerMessageSchema, workerMessageSchema, CONTEXT_READ_MAX_BYTES } from "../dist/protocol/worker-ws.js";

function fixtureDir(t) {
  const directory = mkdtempSync("/tmp/sa-context-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function userLine(text) {
  return JSON.stringify({ type: "user", message: { role: "user", content: text } });
}

function assistantLine(blocks) {
  return JSON.stringify({ type: "assistant", message: { role: "assistant", content: blocks } });
}

// Seed a fake ~/.claude/projects tree and point the plugin at it through the
// sessions accessor options. The worker module itself takes any provider; the
// plugin-backed provider is exercised end to end in the WS integration test.
function seedProjects(root, workspace, sessionId, lines) {
  const slug = workspace.replace(/[^A-Za-z0-9]/g, "-");
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

test("context_query and context_result validate against the wire schemas", () => {
  const requestId = randomUUID();
  const list = centerMessageSchema.parse({
    type: "context_query", requestId, query: { kind: "list_sessions", workspace: "/tmp/ws" },
  });
  assert.equal(list.query.kind, "list_sessions");
  const read = centerMessageSchema.parse({
    type: "context_query", requestId,
    query: { kind: "read_session", workspace: "/tmp/ws", sessionId: randomUUID(), offsetBytes: 0, limitBytes: 1024 },
  });
  assert.equal(read.query.kind, "read_session");

  // Bad inputs are rejected at the schema layer before reaching the worker.
  for (const bad of [
    { type: "context_query", requestId, query: { kind: "list_sessions", workspace: "" } },
    { type: "context_query", requestId, query: { kind: "list_sessions", workspace: "x".repeat(4097) } },
    { type: "context_query", requestId, query: { kind: "read_session", workspace: "/tmp/ws", sessionId: "../escape" } },
    { type: "context_query", requestId, query: { kind: "read_session", workspace: "/tmp/ws", sessionId: randomUUID(), limitBytes: CONTEXT_READ_MAX_BYTES + 1 } },
    { type: "context_query", requestId, query: { kind: "read_session", workspace: "/tmp/ws", sessionId: randomUUID(), offsetBytes: -1 } },
    { type: "context_query", requestId: "not-a-uuid", query: { kind: "list_sessions", workspace: "/tmp/ws" } },
  ]) {
    assert.equal(centerMessageSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }

  for (const body of [
    { sessions: [] },
    { error: "workspace is not authorized" },
    {
      sessionId: randomUUID(), workspace: "/tmp/ws", excerpt: "x", truncated: false,
      totalBytes: 10, servedBytes: 1, offsetBytes: 0, nextOffsetBytes: 10,
      sourceFormat: "claude-code-jsonl", fetchedAt: new Date().toISOString(),
    },
  ]) {
    const message = workerMessageSchema.parse({ type: "context_result", requestId, body });
    assert.equal(message.requestId, requestId);
  }
  assert.equal(workerMessageSchema.safeParse({
    type: "context_result", requestId, body: { error: "x", extra: true },
  }).success, false);
});

test("handleContextQuery rejects workspaces outside the authorized list", async t => {
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(workspace);
  const sessions = {
    list: async () => { throw new Error("must not be called"); },
    read: async () => { throw new Error("must not be called"); },
  };
  const options = { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] };
  for (const query of [
    { kind: "list_sessions", workspace: path.join(directory, "other") },
    { kind: "list_sessions", workspace: `${workspace}/nested` },
    { kind: "list_sessions", workspace: "/" },
    { kind: "read_session", workspace: "/etc", sessionId: randomUUID() },
  ]) {
    const body = await handleContextQuery(query, options);
    assert.match(body.error, /not authorized/);
    assert.equal(body.sessions, undefined);
  }
});

test("handleContextQuery lists sessions for an authorized workspace", async t => {
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(workspace);
  const entry = {
    sessionId: randomUUID(), updatedAt: new Date().toISOString(), sizeBytes: 100,
    title: "a session title", resumable: true,
  };
  const sessions = {
    list: async requested => {
      assert.equal(requested, workspace);
      return [entry];
    },
    read: async () => { throw new Error("unused"); },
  };
  const body = await handleContextQuery(
    { kind: "list_sessions", workspace }, { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] },
  );
  assert.deepEqual(body.sessions, [{ ...entry, pluginId: "claude-code" }]);
  // Relative spellings of the same path resolve to the authorized entry.
  const relative = await handleContextQuery(
    { kind: "list_sessions", workspace: path.join(workspace, "..", path.basename(workspace)) },
    { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] },
  );
  assert.equal(relative.sessions.length, 1);
});

test("handleContextQuery reads with offset and limit passthrough and sanitizes failures", async t => {
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(workspace);
  const sessionId = randomUUID();
  const readResult = {
    sessionId, workspace, excerpt: "[user] hi", truncated: false, totalBytes: 50, servedBytes: 9,
    offsetBytes: 0, nextOffsetBytes: 50, sourceFormat: "claude-code-jsonl", fetchedAt: new Date().toISOString(),
  };
  const calls = [];
  const sessions = {
    list: async () => [],
    read: async (ws, id, options) => {
      calls.push([ws, id, options]);
      return readResult;
    },
  };
  const body = await handleContextQuery(
    { kind: "read_session", workspace, sessionId, offsetBytes: 128, limitBytes: 2048 },
    { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] },
  );
  assert.deepEqual(calls, [[workspace, sessionId, { offsetBytes: 128, limitBytes: 2048 }]]);
  assert.equal(body.excerpt, "[user] hi");
  assert.equal(body.sourceFormat, "claude-code-jsonl");

  // IO failures surface as error bodies, never as thrown exceptions.
  const secret = "worker-secret-token-value";
  process.env.SUPERAGENT_TEST_SECRET = secret;
  t.after(() => delete process.env.SUPERAGENT_TEST_SECRET);
  const failing = {
    list: async () => { throw new Error(`disk died reading ${secret}`); },
    read: async () => { throw new Error(`disk died reading ${secret}`); },
  };
  const options = { plugins: [{ id: "claude-code", sessions: failing }], authorizedWorkspaces: [workspace] };
  const listBody = await handleContextQuery({ kind: "list_sessions", workspace }, options);
  assert.match(listBody.error, /disk died/);
  assert.ok(!listBody.error.includes(secret), "error bodies redact environment secrets");
  const readBody = await handleContextQuery({ kind: "read_session", workspace, sessionId }, options);
  assert.match(readBody.error, /disk died/);
  assert.ok(!readBody.error.includes(secret));
});

test("handleContextQuery redacts session titles and caps the session count", async t => {
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(workspace);
  const many = Array.from({ length: 1100 }, (_, index) => ({
    sessionId: randomUUID(), updatedAt: new Date().toISOString(), sizeBytes: 1,
    title: index === 0 ? " Bearer abc123 secret title" : `session ${index}`, resumable: true,
  }));
  const sessions = { list: async () => many, read: async () => { throw new Error("unused"); } };
  const body = await handleContextQuery(
    { kind: "list_sessions", workspace }, { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] },
  );
  assert.equal(body.sessions.length, 1024);
  assert.equal(body.sessions[0].title, " Bearer [redacted] secret title");
});

test("plugin-backed provider serves real session files end to end", async t => {
  // The full plugin parse path against a fake projects tree, going through the
  // same provider shape the worker wires up in run.ts.
  const { createClaudeCodePlugin } = await import("@cross-device-superagent/claude-code-worker-context");
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(workspace);
  const projectsRoot = path.join(directory, "projects");
  const sessionId = randomUUID();
  seedProjects(projectsRoot, workspace, sessionId, [
    userLine("end to end title"),
    assistantLine([{ type: "text", text: "working on it" }, { type: "tool_use", name: "Bash" }]),
  ]);
  const plugin = createClaudeCodePlugin({ command: "unused" });
  const sessions = {
    list: ws => plugin.sessions.list(ws, { projectsRoot }),
    read: (ws, id, options) => plugin.sessions.read(ws, id, { ...options, projectsRoot }),
  };
  const options = { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] };
  const list = await handleContextQuery({ kind: "list_sessions", workspace }, options);
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].title, "end to end title");
  const read = await handleContextQuery({ kind: "read_session", workspace, sessionId }, options);
  assert.match(read.excerpt, /\[user\] end to end title/);
  assert.match(read.excerpt, /\[tool: Bash\]/);
  const missing = await handleContextQuery({ kind: "read_session", workspace, sessionId: randomUUID() }, options);
  assert.match(missing.error, /ENOENT/);
});

test("index reads: session outlines and project docs pass through the handler and the wire schema", async t => {
  const { createClaudeCodePlugin } = await import("@cross-device-superagent/claude-code-worker-context");
  const directory = fixtureDir(t);
  const workspace = path.join(directory, "ws");
  mkdirSync(path.join(workspace, "api"), { recursive: true });
  writeFileSync(path.join(workspace, "README.md"), "# 示例工作区\n");
  writeFileSync(path.join(workspace, "api", "AGENTS.md"), "用 pnpm，先写测试。\n");
  const projectsRoot = path.join(directory, "projects");
  const sessionId = randomUUID();
  seedProjects(projectsRoot, workspace, sessionId, [
    userLine("把登录改成 OAuth"),
    assistantLine([{ type: "text", text: "好的" }]),
    JSON.stringify({ type: "ai-title", aiTitle: "登录改 OAuth", sessionId }),
    userLine("再补测试"),
  ]);
  const plugin = createClaudeCodePlugin({ command: "unused" });
  const sessions = {
    list: ws => plugin.sessions.list(ws, { projectsRoot }),
    read: (ws, id, options) => plugin.sessions.read(ws, id, { ...options, projectsRoot }),
    outline: (ws, id) => plugin.sessions.outline(ws, id, { projectsRoot }),
    projectDocs: ws => plugin.sessions.projectDocs(ws),
  };
  const options = { plugins: [{ id: "claude-code", sessions }], authorizedWorkspaces: [workspace] };
  const outline = await handleContextQuery({ kind: "session_outline", workspace, sessionId }, options);
  assert.equal(outline.outline.aiTitle, "登录改 OAuth");
  assert.equal(outline.outline.firstPrompt, "把登录改成 OAuth");
  assert.deepEqual(outline.outline.recentPrompts, ["再补测试"]);
  const docs = await handleContextQuery({ kind: "project_docs", workspace }, options);
  assert.deepEqual(docs.docs.files.map(file => file.path), ["README.md", "api/AGENTS.md"]);
  for (const body of [outline, docs]) {
    workerMessageSchema.parse({ type: "context_result", requestId: randomUUID(), body });
  }
  centerMessageSchema.parse({ type: "context_query", requestId: randomUUID(), query: { kind: "project_docs", workspace } });

  // A plugin without the index reads answers with an error, not a crash.
  const bare = { plugins: [{ id: "claude-code", sessions: { list: sessions.list, read: sessions.read } }], authorizedWorkspaces: [workspace] };
  assert.match((await handleContextQuery({ kind: "project_docs", workspace }, bare)).error, /not supported/);
  assert.match((await handleContextQuery({ kind: "project_docs", workspace: "/etc" }, options)).error, /not authorized/);
});

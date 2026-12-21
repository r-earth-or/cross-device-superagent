import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleContextQuery } from "../dist/worker/context-sessions.js";
import { loadWorkerPlugins } from "../dist/worker/plugins.js";
import { registerSchema } from "../dist/protocol/index.js";
import { contextResultBodySchema } from "../dist/protocol/worker-ws.js";
import { handleCatalogRoute } from "../dist/center/routes/catalog.js";
import { CenterStore } from "../dist/center/store.js";
import { friendlyPluginName, parseSessionTurns } from "../dist/web-static/core.js";

const sessionId = randomUUID();

test("registerSchema accepts plugin-reported harness.label and quota capability", () => {
  const parsed = registerSchema.safeParse({
    protocolVersion: 1,
    workerId: "w1",
    hostname: "host",
    runtime: { version: "0.1.0", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
    plugins: [{
      id: "custom-agent",
      capabilities: ["execute", "context", "quota", "session_goal"],
      harness: { name: "custom-agent", label: "Custom Agent" },
      source: { kind: "local" },
      contexts: [{ kind: "workspace", path: "/ws", readable: true, resumable: true, writable: true }],
    }],
  });
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
});

test("contextResultBodySchema accepts plugin-reported sourceFormat and offsetUnit", () => {
  for (const [sourceFormat, offsetUnit] of [["agy-jsonl", "bytes"], ["agy-acp-items", "items"], ["my-format", "bytes"]]) {
    const res = contextResultBodySchema.safeParse({
      sessionId,
      workspace: "/ws",
      excerpt: "[user] hi\n[assistant:final_answer] hello",
      truncated: false,
      totalBytes: 10,
      servedBytes: 10,
      offsetBytes: 0,
      nextOffsetBytes: 10,
      sourceFormat,
      offsetUnit,
      fetchedAt: "2026-12-21T00:00:00.000Z",
    });
    assert.equal(res.success, true, `${sourceFormat}/${offsetUnit}: ${res.success ? "" : JSON.stringify(res.error.issues)}`);
  }
});

test("handleContextQuery serves read_quota without requiring a workspace and redacts secrets", async () => {
  const noSessions = {
    list: async () => [],
    read: async () => { throw new Error("unused"); },
  };
  const options = {
    authorizedWorkspaces: [],
    plugins: [
      { id: "no-quota", sessions: noSessions },
      {
        id: "agy",
        sessions: noSessions,
        quota: async () => [{
          limitId: "gemini",
          label: "Gemini Models Bearer sk-secret-12345678901234",
          primary: { usedPercent: 96, remainingPercent: 4, windowMinutes: 300, resetsAt: "2026-12-20T17:21:07Z" },
          secondary: { usedPercent: 24.5, remainingPercent: 75.5, windowMinutes: 10080, resetsAt: "2026-12-27T04:45:54Z" },
          usageAllowed: true,
          limitReached: null,
          fetchedAt: "2026-12-21T00:00:00.000Z",
        }],
      },
    ],
  };

  const ok = await handleContextQuery({ kind: "read_quota", pluginId: "agy" }, options);
  assert.equal(contextResultBodySchema.safeParse(ok).success, true);
  assert.ok(!ok.quotas[0].label.includes("sk-secret-"));
  assert.equal(ok.quotas[0].primary.remainingPercent, 4);

  const unsupported = await handleContextQuery({ kind: "read_quota", pluginId: "no-quota" }, options);
  assert.match(unsupported.error, /not supported/);

  const missing = await handleContextQuery({ kind: "read_quota", pluginId: "unknown" }, options);
  assert.match(missing.error, /not available/);
});

test("friendlyPluginName prefers plugin-reported label and parseSessionTurns handles agy-jsonl", () => {
  assert.equal(friendlyPluginName("custom-id", "My Custom Harness"), "My Custom Harness");
  assert.equal(friendlyPluginName("agy"), "Antigravity CLI");
  assert.equal(friendlyPluginName("codex"), "Codex");
  assert.equal(friendlyPluginName("claude-code"), "Claude Code");

  const turns = parseSessionTurns(
    "[user] hello\n[assistant:commentary] checking\n[tool: run_command]\n[tool_result]\n[assistant:final_answer] done",
    { sourceFormat: "agy-jsonl" },
  );
  assert.deepEqual(turns, [
    { role: "user", text: "hello" },
    { role: "assistant", text: "done" },
  ]);
});

test("registerSchema accepts workerCapabilities and up to 48 plugin capabilities", () => {
  const caps = Array.from({ length: 38 }, (_, i) => `cap_${i}`);
  const parsed = registerSchema.safeParse({
    protocolVersion: 1,
    workerId: "w1",
    hostname: "host",
    runtime: { version: "0.1.0", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
    workerCapabilities: ["run_activity", "lease_supervision"],
    plugins: [{
      id: "big-plugin",
      capabilities: caps,
      source: { kind: "local" },
      contexts: [{ kind: "workspace", path: "/ws", readable: true, resumable: true, writable: true }],
    }],
  });
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
});

test("handleContextQuery rejects malformed quota payload instead of returning invalid frame", async () => {
  const noSessions = { list: async () => [], read: async () => { throw new Error("unused"); } };
  const result = await handleContextQuery(
    { kind: "read_quota", pluginId: "bad-quota" },
    {
      authorizedWorkspaces: [],
      plugins: [{
        id: "bad-quota",
        sessions: noSessions,
        quota: async () => [{
          limitId: "x",
          primary: { usedPercent: 150, windowMinutes: 0, resetsAt: "" },
          secondary: null,
          fetchedAt: "2026-12-21T00:00:00.000Z",
        }],
      }],
    },
  );
  assert.match(result.error, /invalid quota payload/);
});

test("goal route selects codex (or session_goal plugin) over agy when both coexist", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sa-goal-route-"));
  const store = new CenterStore(dir);
  const queried = [];
  try {
    store.upsertWorker({
      protocolVersion: 1,
      workerId: "w1",
      hostname: "host",
      runtime: { version: "0.1.0", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
      plugins: [
        {
          id: "agy",
          capabilities: ["execute", "context", "index_read"],
          source: { kind: "local" },
          contexts: [{ kind: "workspace", path: "/ws", readable: true, resumable: true, writable: true }],
        },
        {
          id: "codex",
          capabilities: ["execute", "context", "index_read", "session_goal"],
          source: { kind: "local" },
          contexts: [{ kind: "workspace", path: "/ws", readable: true, resumable: true, writable: true }],
        },
      ],
    });
    const res = {
      statusCode: 200,
      headers: {},
      body: "",
      writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
      end(chunk) { this.body = String(chunk ?? ""); },
    };
    const url = new URL(`http://localhost/console/catalog/sessions/${sessionId}/goal?workerId=w1&workspace=%2Fws`);
    const handled = await handleCatalogRoute(
      {
        store,
        refreshConsole() {},
        onSessionAppend() {},
        workerOnline: () => true,
        sessionListCache: new Map(),
        queryContext: async (_workerId, query) => {
          queried.push(query);
          return {
            outline: {
              sessionId, updatedAt: "2026-12-21T00:00:00.000Z", sizeBytes: 1, aiTitle: null,
              firstPrompt: null, recentPrompts: [], compactSummary: null, userTurns: 0, fromCenter: false,
              goal: { objective: "ship it", status: "active" },
            },
          };
        },
      },
      {},
      res,
      "GET",
      ["console", "catalog", "sessions", sessionId, "goal"],
      url,
    );
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(queried[0].pluginId, "codex");
    assert.deepEqual(JSON.parse(res.body), { goal: { objective: "ship it", status: "active" } });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadWorkerPlugins rejects a plugin declaring quota capability without quota()", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sa-bad-cap-"));
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "bad-quota-plugin",
    version: "0.0.1",
    type: "module",
    superagent: { apiVersion: 1, id: "bad-quota-plugin", entry: "index.mjs" },
  }));
  writeFileSync(path.join(dir, "index.mjs"), `
    export function createWorkerPlugin() {
      return {
        id: "bad-quota-plugin",
        harness: "bad-quota-plugin",
        capabilities: ["execute", "quota"],
        sessions: { list: async () => [], read: async () => ({}) },
        discoverWorkspaces: async () => [],
        run: async () => ({ summary: "ok" }),
        attach: async () => 0,
      };
    }
  `);
  try {
    const loaded = await loadWorkerPlugins({ pluginPaths: [dir], stateDir, allowBrief: false, plugins: [] });
    assert.equal(loaded.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

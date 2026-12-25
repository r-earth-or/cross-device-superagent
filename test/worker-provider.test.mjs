import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadWorkerPlugins } from "../dist/worker/plugins.js";
import { newBinding, openState, loadBinding } from "../dist/worker/state.js";
import { nativeSessionIdSchema, registerSchema, startedSchema } from "../dist/protocol/index.js";
import { CenterStore } from "../dist/center/store.js";
import { SessionIndex, SessionSync } from "../dist/center/sessions.js";
import { inspectListSessions, inspectReadSession } from "../dist/center/edge-inspect.js";
import { handleContextQuery } from "../dist/worker/context-sessions.js";

function temp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "sa-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("provider registration is opt-in, reserves official names and restores independent choices", async t => {
  const dir = temp(t);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    type: "module", name: "provider-test", version: "1.0.0",
    superagent: { apiVersion: 1, id: "acp", entry: "provider.mjs" },
  }));
  writeFileSync(path.join(dir, "provider.mjs"), `
    export function createWorkerProvider() {
      return {
        discover: () => ["codex", "dsh", "other"].map(id => ({id,label:id})),
        async open(id) {
          return {id,harness:id,capabilities:["execute"],sessions:{list:async()=>[]},
            discoverWorkspaces:async()=>[], run:async()=>({summary:id})};
        },
      };
    }
  `);
  const load = async () => {
    const providers = [];
    const plugins = await loadWorkerPlugins({stateDir: dir, workspace: dir, pluginPaths:[dir]}, { providers });
    assert.equal(providers.length,1);
    return { provider:providers[0], plugins };
  };
  const first = await load();
  assert.deepEqual(first.plugins,[]);
  await assert.rejects(first.provider.open("codex"), /dedicated/);
  await assert.rejects(first.provider.open("unknown"), /unknown/);
  first.provider.select("dsh", true);
  first.provider.select("other", true);
  const next = await load();
  assert.deepEqual(next.plugins.map(p=>[p.id,p.providerId]),[["dsh","acp"],["other","acp"]]);
  next.provider.select("other", false);
  const third = await load();
  assert.deepEqual(third.plugins.map(p=>p.id),["dsh"]);
  assert.deepEqual(await third.provider.restore(new Set(["dsh"])),[]);
  third.provider.setDisabled(true);
  const off = await load();
  assert.ok(off.provider.disabled);
  assert.deepEqual(off.plugins, []);
  await assert.rejects(off.provider.open("other"), /disabled/);
  assert.throws(() => off.provider.select("other", true), /disabled/);
  off.provider.setDisabled(false);
  assert.deepEqual((await load()).plugins.map(p => p.id), ["dsh"]);
});

test("opaque native IDs survive binding storage, without weakening internal UUIDs", t => {
  const state = openState(temp(t));
  const binding = newBinding(state,{taskId:randomUUID(), dispatchId:randomUUID(), goal:"test",workspace:state.stateDir,
    pluginId:"opencode",providerId:"acp",harnessSessionRef:"ses_x-1"});
  assert.deepEqual(loadBinding(state,binding.bindingId),binding);
  for (const id of ["../escape","a/b","x\ny",".","", "a".repeat(129)]) assert.equal(nativeSessionIdSchema.safeParse(id).success,false);
  assert.equal(startedSchema.safeParse({dispatchId:"ses_x",bindingId:binding.bindingId,harnessSessionRef:"ses_x-1"}).success,false);
});

test("provider summaries gate by session_read capability instead of providerId", async t => {
  const store = new CenterStore(temp(t));
  t.after(() => store.close());
  const workerId = "provider-worker";
  const workspace = "/project";
  const plugin = (id, extra = {}) => ({
    id, capabilities: ["context", "resume"], source: { kind: "local" },
    contexts: [{ kind: "workspace", path: workspace, readable: true, resumable: true, writable: true }], ...extra,
  });
  const listOnlyAcp = plugin("list-only", { providerId: "acp" });
  const readableAcp = plugin("dsh", { providerId: "acp", capabilities: ["context", "resume", "session_read"] });
  const register = plugins => store.upsertWorker(registerSchema.parse({
    protocolVersion: 1, workerId, hostname: "test",
    runtime: { version: "test", build: null, node: "24", platform: "test", arch: "test", updatable: false }, plugins,
  }));
  register([listOnlyAcp]);
  const index = new SessionIndex(store);
  const requested = [];
  const session = pluginId => ({ pluginId, sessionId: randomUUID(), updatedAt: "unknown", sizeBytes: 0, title: null, resumable: true });
  const listed = [session("list-only")];
  const deps = {
    store, index, devices: { options: () => ({ allowProfile: true }), projectSummaries: () => new Map() },
    queryContext: async () => ({ sessions: listed }),
    requestSummaries: (_, paths) => { requested.push(...paths); return paths; }, onChange() {},
  };
  const sync = new SessionSync(deps);
  const digest = { plugins: [{ id: "list-only", workspaces: [workspace] }], workspaces: [{ workspace, hash: "new", count: 1 }] };
  await sync.onDigest(workerId, digest);
  assert.equal(index.list(workerId, workspace).length, 1);
  // Authorized workspace still participates in summaries even with only an ACP plugin.
  assert.deepEqual(requested, [workspace]);
  // Without session_read, list-only ACP sessions are excluded from session inspection.
  assert.deepEqual(await inspectListSessions(deps, workerId, workspace), []);
  await assert.rejects(inspectReadSession(deps, workerId, workspace, listed[0].sessionId, 1024, "list-only"), /does not support reading sessions/);

  // Adding a session_read-capable ACP plugin (e.g. dsh) and a dedicated plugin includes both.
  register([listOnlyAcp, readableAcp, plugin("codex")]);
  const dshSession = session("dsh");
  const codexSession = session("codex");
  listed.push(dshSession, codexSession);
  const calls = [];
  const source = entry => ({
    id: entry.pluginId, sessions: {
      async list() { calls.push(entry.pluginId); return [entry]; },
      async read() { calls.push(entry.pluginId); return { sessionId: entry.sessionId, excerpt: "transcript" }; },
    },
  });
  deps.queryContext = (_, query) => handleContextQuery(query, {
    plugins: listed.map(source), authorizedWorkspaces: [workspace],
  });
  assert.deepEqual(await inspectListSessions(deps, workerId, workspace), [dshSession, codexSession]);
  const dshRead = await inspectReadSession(deps, workerId, workspace, dshSession.sessionId, 1024, "dsh");
  assert.equal(dshRead.excerpt, "transcript");
  await inspectReadSession(deps, workerId, workspace, codexSession.sessionId, 1024, "codex");
  await assert.rejects(inspectReadSession(deps, workerId, workspace, listed[0].sessionId, 1024, "list-only"), /does not support reading sessions/);
  assert.deepEqual(calls, ["dsh", "codex", "dsh", "codex"]);
  sync.dispose();
});

test("project icons follow indexed and live ACP sessions without narrowing dispatch roots", async t => {
  const { startCenter } = await import("../dist/center/index.js");
  const { showProjectHarness } = await import("../dist/web-static/core.js");
  const stateDir = mkdtempSync(path.join(tmpdir(), "sa-projects-"));
  const center = await startCenter({ stateDir, host: "127.0.0.1", port: 0 });
  t.after(async () => { await center.close(); rmSync(stateDir, {recursive:true, force:true}); });
  const workerId = "provider-projects";
  const contexts = ["/one", "/two"].map(path => ({kind:"workspace", path, readable:true, resumable:true, writable:true}));
  const source = {kind:"local"};
  const plugins = ["codex", "dsh", "kimi"].map(id => ({
    id, contexts, source, capabilities:["execute", "context"], ...(id !== "codex" && {providerId:"acp"}),
  }));
  center.store.upsertWorker(registerSchema.parse({protocolVersion:1,workerId,hostname:"test",
    runtime:{version:"test",build:null,node:"24",platform:"test",arch:"test",updatable:false},plugins}));
  const index = new SessionIndex(center.store);
  const row = pluginId => ({pluginId,sessionId:"session-1",updatedAt:"unknown",sizeBytes:0,title:null,resumable:true});
  index.recordList(workerId, "/one", [row("dsh")]);
  index.recordList(workerId, "/two", [row("kimi")]);
  index.recordList("other-device", "/two", [row("dsh")]);
  const token = process.env.SUPERAGENT_CLI_TOKEN || readFileSync(path.join(stateDir,"cli-token"),"utf8").trim();
  const catalog = async () => {
    const response = await fetch("http://127.0.0.1:" + center.port + "/console/catalog", {
      headers: { authorization: "Bearer " + token },
    });
    assert.equal(response.status, 200);
    return (await response.json()).devices.find(d => d.workerId === workerId).plugins;
  };
  const [codex, dsh, kimi] = await catalog();
  assert.deepEqual(dsh.contexts.map(c => [c.path, c.writable, c.hasSessions]), [["/one", true, true], ["/two", true, false]]);
  assert.equal(showProjectHarness(codex, "/two", []), true);
  assert.equal(showProjectHarness(kimi, "/one"), false);
  assert.equal(showProjectHarness(dsh, "/one"), true);
  assert.equal(showProjectHarness(dsh, "/two"), false);
  assert.equal(showProjectHarness(dsh, "/one", []), false);
  assert.equal(showProjectHarness(dsh, "/two", [row("dsh")]), true);
  index.recordList(workerId, "/one", [row("codex")]);
  assert.equal(showProjectHarness((await catalog())[1], "/one"), false);
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { createSdkSessionFactory } from "../dist/center/pi/session-factory.js";
import { trimSavedSnapshots } from "../dist/center/pi/routing-context.js";
import { historyTool, projectsTool } from "../dist/center/pi/routing-tools.js";
import { CenterStore } from "../dist/center/store.js";
import { DeviceRegistry } from "../dist/center/devices.js";

const snapshot = (role, id) => ({
  ...(role === "main" ? {
    routerEvent: { eventId: id, kind: "user_message", body: { text: "request " + id } },
    pendingProgressReports: [{ text: "progress " + id }],
    tasks: [{ title: "active " + id }],
    recentTasksWithSessions: [{ taskId: "recent " + id }],
  } : {
    coordination: { taskId: "task", eventId: id, trigger: { text: "request " + id } },
    task: { id: "task", steps: [{ goal: "active " + id }] },
  }),
  workers: [{ note: "availability " + id }],
  memory: "preferences " + id,
});

test("saved sessions trim only projected routing snapshots and retain original entries and images", () => {
  const manager = SessionManager.inMemory();
  const add = content => manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  const legacy = { ...snapshot("main", "original"), conversation: [{ text: "duplicate" }], retry: "retry" };
  const image = { type: "image", data: "AA==", mimeType: "image/png" };
  const id = add([{ type: "text", text: JSON.stringify(legacy) }, image]);
  add("ordinary message");
  add(JSON.stringify({ workers: [], tasks: [], memory: "unrelated" }));
  const omitted = add(JSON.stringify(snapshot("main", "hidden")));
  manager.appendContextEdit(omitted, null);
  const edited = add(JSON.stringify(snapshot("main", "edited")));
  manager.appendContextEdit(edited, { content: "manual edit" });
  trimSavedSnapshots(manager, "main");
  const before = manager.getLeafId();
  trimSavedSnapshots(manager, "main");
  assert.equal(manager.getLeafId(), before);
  assert.equal(JSON.parse(manager.getEntry(id).message.content[0].text).conversation.length, 1);
  const messages = manager.buildSessionContext().messages;
  assert.equal(messages.length, 4);
  assert.deepEqual(JSON.parse(messages[0].content[0].text), {
    routerEvent: legacy.routerEvent, pendingProgressReports: legacy.pendingProgressReports, retry: "retry",
  });
  assert.deepEqual(messages[0].content[1], image);
  assert.equal(messages[1].content, "ordinary message");
  assert.equal(JSON.parse(messages[2].content).memory, "unrelated");
  assert.equal(messages[3].content, "manual edit");
});

// Exercise actual Pi prompt persistence, extension hooks and tool continuations.
// Only the provider is scripted. No request leaves the process.
test("Pi keeps one live snapshot through tool calls, later wakes and session reopen", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-pi-context-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { localtest: {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
    models: [{ id: "scripted", name: "Scripted" }],
  } } }));
  const runtime = await ModelRuntime.create();
  const requests = [];
  runtime.streamSimple = (model, context) => {
    requests.push(structuredClone(context.messages.filter(m => m.role !== "system")));
    const tool = requests.length === 1;
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      content: tool ? [{ type: "toolCall", id: "lookup", name: "superagent_devices", arguments: { workerId: "one" } }]
        : [{ type: "text", text: "done" }],
      stopReason: tool ? "toolUse" : "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    return stream;
  };
  const factory = createSdkSessionFactory({
    cwd: dir, stateDir: dir, runtime: async () => runtime,
    models: { resolveCandidates: () => [{ provider: "localtest", model: "scripted" }], compactionThresholdPercent: () => null },
  });
  for (const role of ["main", "watcher"]) {
    requests.length = 0;
    const open = savedFile => factory({
      role, rootId: role === "main" ? null : "task", systemPrompt: "Handle the routing fixture.", sessionDir: dir, savedFile,
      inspect: () => ({ ok: true, message: "inspection result" }),
    });
    let session = await open(null);
    try {
      await session.prompt(JSON.stringify(snapshot(role, "first")));
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests[1]), /inspection result/);
      for (const request of requests) assert.match(JSON.stringify(request), /preferences first/);
      await session.prompt(JSON.stringify(snapshot(role, "second")));
      const file = session.sessionFile;
      const saved = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line))
        .filter(entry => entry.message?.role === "user");
      assert.equal(saved.length, 2);
      assert.doesNotMatch(JSON.stringify(saved), /availability |preferences |active |recent /);
      session.dispose();
      session = await open(file);
      await session.prompt(JSON.stringify(snapshot(role, "third")));
      assert.equal(requests.length, 4);
      for (const [i, id] of ["second", "third"].entries()) {
        const sent = JSON.stringify(requests[i + 2]);
        assert.match(sent, /request first/);
        assert.match(sent, /request second/);
        if (role === "main") assert.match(sent, /progress first/);
        for (const field of ["preferences ", "availability ", "active "]) {
          assert.ok(sent.includes(field + id));
          assert.equal(sent.split(field).length, 2);
        }
      }
    } finally {
      session.dispose();
    }
  }
});

test("project and main history lookups page independently without leaking other tasks or attachment data", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-routing-tools-"));
  const store = new CenterStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const contexts = Array.from({ length: 9 }, (_, i) => ({
    kind: "workspace", path: "/project/" + i, readable: true, writable: true, resumable: true,
  }));
  store.upsertWorker({ protocolVersion: 1, workerId: "desk", hostname: "desk",
    runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
    plugins: ["a", "b"].map(id => ({ id, source: { kind: "local" }, capabilities: ["execute"], contexts })),
  });
  const query = (tool, params) => JSON.parse(tool.execute("page", params).content[0].text);
  const projects = projectsTool(store, new DeviceRegistry(store));
  const page = query(projects, {});
  assert.equal(page.projects.length, 8);
  assert.equal(page.nextOffset, 8);
  const last = query(projects, { offset: page.nextOffset });
  assert.deepEqual(last.projects.map(p => p.workspace), ["/project/8"]);
  assert.equal(last.nextOffset, undefined);
  const entry = { role: "user", kind: "message", createdAt: new Date().toISOString() };
  store.saveDialogue(null, [
    { ...entry, id: "a", text: "first", attachments: [{ path: "uploads/a", name: "a", data: "hidden" }] },
    { ...entry, id: "b", text: "second" },
  ]);
  store.saveDialogue("task", [{ ...entry, id: "c", text: "private" }]);
  const history = historyTool(store);
  const recent = query(history, { limit: 1 });
  assert.equal(recent.messages[0].text, "second");
  const earlier = query(history, { before: recent.nextBefore });
  assert.deepEqual(earlier.messages.map(m => m.text), ["first"]);
  assert.deepEqual(earlier.messages[0].attachments, [{ name: "a", path: "uploads/a" }]);
  assert.equal(earlier.nextBefore, undefined);
});

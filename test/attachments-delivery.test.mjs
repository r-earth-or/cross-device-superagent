import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import WebSocket from "ws";
import { CenterStore } from "../dist/center/store.js";
import { Coordination } from "../dist/center/coordination.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";
import { openUpload, UPLOADS_DIR } from "../dist/center/uploads.js";

const workerEntry = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const brief = { operation: "review", scope: "Process the attached file", completion: "Report its content", evidence: "Quote the content" };

async function until(check, label, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** Write an upload exactly as POST /console/uploads does. */
function seedUpload(workspaceDir, name, bytes) {
  const id = randomUUID();
  const dir = path.join(workspaceDir, UPLOADS_DIR, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), bytes);
  const attachment = {
    id, name, mime: name.endsWith(".png") ? "image/png" : "text/plain; charset=utf-8", size: bytes.length,
    path: `${UPLOADS_DIR}/${id}/${name}`, sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  writeFileSync(path.join(dir, ".meta.json"), JSON.stringify(attachment));
  return attachment;
}

const deliverable = ({ id, name, mime, size, sha256 }) => ({ id, name, mime, size, sha256 });

test("watcher steps deliver only attachments the task received, resolved into the dispatch", t => {
  const state = mkdtempSync(path.join(tmpdir(), "attach-steps-"));
  const store = new CenterStore(state);
  store.setWorkerPresence(() => true);
  t.after(() => {
    store.close();
    rmSync(state, { recursive: true, force: true });
  });
  store.upsertWorker({ workerId: "one", hostname: "one", protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }] });
  const graph = new Coordination(store, () => {});
  const logo = seedUpload(path.join(state, "ws"), "logo.png", Buffer.from("png-bytes"));
  const shot = seedUpload(path.join(state, "ws"), "error.png", Buffer.from("screenshot"));
  const created = graph.createTaskFromRoute("route-1", {
    title: "Put the logo in", brief: { goal: "g", scope: "s", completion: "c", evidence: "e" },
    userText: "把 logo 放进项目，报错截图见附件", attachments: [logo, shot],
  });
  assert.equal(created.ok, true);
  const rootId = created.taskId;
  const eventId = graph.next(rootId).id;
  const step = (id, attachments) => ({ id, workerId: "one", pluginId: "claude-code", goal: "place the logo", brief, dependsOn: [], ...(attachments && { attachments }) });

  assert.throws(() => graph.apply(rootId, eventId, { steps: [step("a", [randomUUID()])] }), /unknown attachment/);
  assert.throws(() => graph.apply(rootId, eventId, { steps: [step("a", [logo.id, logo.id])] }), /once per step/);
  graph.apply(rootId, eventId, { steps: [step("place", [logo.id]), step("plain")] });
  graph.release(rootId);
  const [placed, plain] = ["place", "plain"].map(id => {
    const childId = graph.snapshot(rootId).steps.find(entry => entry.id === id).childId;
    return store.dispatchesForTask(childId)[0];
  });
  // Only the file the step works on travels; the description-only screenshot does not.
  assert.deepEqual(placed.attachments, [deliverable(logo)]);
  assert.equal(plain.attachments, null);
  const pushed = store.pendingPush("one").find(row => row.dispatchId === placed.dispatchId);
  assert.deepEqual(pushed.attachments, [deliverable(logo)]);
});

async function centerFixture(t) {
  const directory = mkdtempSync("/tmp/sa-attach-");
  const workspaceDir = path.join(directory, "center-workspace");
  const store = new CenterStore(path.join(directory, "center"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  const credentials = new Map([["worker-a", "token-a"], ["worker-b", "token-b"]]);
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, candidate) => credentials.get(id) === candidate,
    openAttachment: id => {
      const opened = openUpload(workspaceDir, id);
      return opened && { size: opened.attachment.size, stream: opened.stream };
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const url = `ws://127.0.0.1:${server.address().port}/worker/ws`;
  return { directory, workspaceDir, store, transport, url, cleanups };
}

function dispatchWith(store, workerId, goal, attachments) {
  const task = store.createTask(goal);
  const outcome = store.createDispatch({ taskId: task.taskId, workerId, pluginId: "claude-code", goal, brief, attachments });
  assert.equal(outcome.ok, true, outcome.error);
  return outcome.dispatchId;
}

test("the center streams an attachment only to the worker whose dispatch lists it", async t => {
  const f = await centerFixture(t);
  const bytes = Buffer.alloc(700 * 1024, 7); // several socket chunks
  bytes.write("head");
  const file = seedUpload(f.workspaceDir, "data.bin", bytes);
  const other = seedUpload(f.workspaceDir, "other.txt", Buffer.from("not yours"));
  for (const workerId of ["worker-a", "worker-b"]) {
    f.store.upsertWorker({ workerId, hostname: workerId, protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }] });
  }
  const frames = [];
  const ws = new WebSocket(f.url, { headers: { Authorization: "Bearer token-a", "X-Superagent-Worker-Id": "worker-a" } });
  f.cleanups.push(() => ws.terminate());
  ws.on("message", data => frames.push(JSON.parse(data.toString())));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "register", body: { protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId: "worker-a", hostname: "a",
    plugins: [{ id: "claude-code", capabilities: ["review"], source: { kind: "local" } }] } }));
  await until(() => frames.some(frame => frame.type === "registered"), "registration");
  f.store.setWorkerPresence(() => true);
  const mine = dispatchWith(f.store, "worker-a", "process data", [deliverable(file)]);
  const theirs = dispatchWith(f.store, "worker-b", "process other", [deliverable(other)]);

  const read = (dispatchId, attachmentId) => {
    const requestId = randomUUID();
    ws.send(JSON.stringify({ type: "attachment_read", requestId, dispatchId, attachmentId }));
    return requestId;
  };
  const settled = requestId => until(() => frames.find(frame => frame.requestId === requestId &&
    (frame.type === "attachment_end" || frame.type === "attachment_error")), `attachment ${requestId}`);

  const ok = read(mine, file.id);
  assert.equal((await settled(ok)).type, "attachment_end");
  const ownFrames = frames.filter(frame => frame.requestId === ok);
  assert.deepEqual(ownFrames[0], { type: "attachment_head", requestId: ok, size: bytes.length });
  const chunks = ownFrames.filter(frame => frame.type === "attachment_chunk");
  assert.deepEqual(chunks.map(frame => frame.seq), chunks.map((_frame, index) => index));
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks.map(frame => Buffer.from(frame.data, "base64"))), bytes);

  // Not listed on this dispatch, another worker's dispatch, an unknown dispatch.
  for (const [dispatchId, attachmentId] of [[mine, other.id], [theirs, other.id], [randomUUID(), file.id]]) {
    const denied = await settled(read(dispatchId, attachmentId));
    assert.equal(denied.type, "attachment_error");
    assert.equal(denied.status, 403);
  }
  assert.equal(frames.filter(frame => frame.type === "attachment_chunk" &&
    Buffer.from(frame.data, "base64").toString().includes("not yours")).length, 0);

  // A deleted upload is reported, not hung.
  rmSync(path.join(f.workspaceDir, UPLOADS_DIR, file.id), { recursive: true, force: true });
  const gone = await settled(read(mine, file.id));
  assert.equal(gone.status, 404);
});

test("a worker pulls and verifies dispatch attachments into its workspace before the harness runs", async t => {
  const f = await centerFixture(t);
  const workspace = path.join(f.directory, "workspace");
  mkdirSync(workspace);
  const native = path.join(f.directory, "claude.cjs");
  const nativeLog = path.join(f.directory, "native.ndjson");
  // The fake harness reads the first delivered path from its goal and quotes it.
  writeFileSync(native, `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const session = args[args.indexOf("--session-id") + 1];
let input = "";
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const { goal } = JSON.parse(input);
  const match = /^- (\\/.+?) \\(/m.exec(goal);
  const content = match ? readFileSync(match[1], "utf8") : "(none)";
  appendFileSync(${JSON.stringify(nativeLog)}, JSON.stringify({ goal, content }) + "\\n");
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: session, permissionMode: "auto",
    tools: args[args.indexOf("--tools") + 1].split(","), mcp_servers: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: session, result: "content: " + content }));
});
`, { mode: 0o700 });
  let stderr = "";
  const child = spawn(process.execPath, [workerEntry, "run"], {
    env: {
      ...process.env, SUPERAGENT_WS_URL: f.url, SUPERAGENT_WORKER_ID: "worker-a", SUPERAGENT_WORKER_TOKEN: "token-a",
      SUPERAGENT_WORKSPACE: workspace, SUPERAGENT_STATE_DIR: path.join(f.directory, "worker"),
      SUPERAGENT_PLUGINS: "claude-code", SUPERAGENT_PLUGIN_PATHS: new URL("../node_modules/@cross-device-superagent/claude-code-worker-context", import.meta.url).pathname, SUPERAGENT_CLAUDE_BIN: native, SUPERAGENT_CLAUDE_MODE: "print",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  f.cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
  });
  await until(() => f.transport.online("worker-a") || child.exitCode !== null, "worker registration");
  assert.equal(child.exitCode, null, stderr);
  const runs = () => existsSync(nativeLog) ? readFileSync(nativeLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

  const notes = seedUpload(f.workspaceDir, "需求说明.txt", Buffer.from("第一行：替换首页标题"));
  const dispatchId = dispatchWith(f.store, "worker-a", "按附件修改标题", [deliverable(notes)]);
  f.transport.notify("worker-a");
  await until(() => ["completed", "failed"].includes(f.store.getDispatch(dispatchId).status), "attachment dispatch result");
  const row = f.store.getDispatch(dispatchId);
  assert.equal(row.status, "completed", `${row.resultSummary}\n${stderr}`);
  const local = path.join(workspace, ".superagent", "attachments", dispatchId, "需求说明.txt");
  assert.equal(readFileSync(local, "utf8"), "第一行：替换首页标题");
  assert.equal(readFileSync(path.join(workspace, ".superagent", ".gitignore"), "utf8"), "*\n");
  assert.equal(runs().length, 1);
  assert.ok(runs()[0].goal.startsWith("按附件修改标题\n"));
  assert.ok(runs()[0].goal.includes(local), "the harness receives the local path");
  assert.equal(runs()[0].content, "第一行：替换首页标题");
  assert.match(row.resultSummary, /替换首页标题/);

  // Bytes that do not match the declared hash fail the dispatch before any native run.
  const tampered = seedUpload(f.workspaceDir, "tampered.txt", Buffer.from("original"));
  writeFileSync(path.join(f.workspaceDir, tampered.path), "modified"); // same length, different bytes
  const bad = dispatchWith(f.store, "worker-a", "use the tampered file", [deliverable(tampered)]);
  f.transport.notify("worker-a");
  await until(() => ["completed", "failed"].includes(f.store.getDispatch(bad).status), "tampered dispatch result");
  assert.equal(f.store.getDispatch(bad).status, "failed");
  assert.match(f.store.getDispatch(bad).resultSummary, /failed verification/);
  assert.equal(runs().length, 1, "the harness never ran for an unverified file");
  assert.equal(existsSync(path.join(workspace, ".superagent", "attachments", bad, "tampered.txt")), false);
});

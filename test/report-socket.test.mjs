import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { newBinding, openState, saveBinding, workerIpcEndpoint } from "../dist/worker/state.js";
import { shellQuote } from "../dist/worker/run.js";
import { serveReportSocket, sendReportToSocket } from "../dist/worker/report-socket.js";

test("a resumed native session receives the center's asynchronous receipt after the initial result",
  { skip: process.platform === "win32" && "uses a Unix socket" }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "m1-"));
    let server;
    t.after(async () => {
      if (server) await server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const state = openState(dir);
    const binding = newBinding(state, { taskId: randomUUID(), dispatchId: randomUUID(),
      goal: "说明用途", workspace: dir, pluginId: "claude-code" });
    binding.status = "completed";
    saveBinding(state, binding);
    const secondBinding = newBinding(state, { taskId: randomUUID(), dispatchId: randomUUID(),
      goal: "另一个任务", workspace: dir, pluginId: "claude-code" });
    const reports = [];
    const receivedAt = new Date().toISOString();
    const client = { async report(report) {
      await new Promise(resolve => setTimeout(resolve, 10));
      reports.push({ report });
      return { status: "saved", reportId: report.reportId, receivedAt, duplicate: reports.length > 1 };
    } };
    server = await serveReportSocket(state, client);
    const wire = { bindingId: binding.bindingId, capability: binding.capability, reportId: randomUUID(), kind: "user_change",
      body: { text: "后续只读" } };
    const first = await sendReportToSocket(state.reportSocketPath, wire);
    assert.equal(first.status, "saved");
    const second = await sendReportToSocket(state.reportSocketPath, wire);
    assert.equal(second.duplicate, true);
    assert.equal(second.receivedAt, first.receivedAt);
    const otherReply = await sendReportToSocket(state.reportSocketPath, {
      bindingId: secondBinding.bindingId,
      capability: secondBinding.capability,
      reportId: randomUUID(),
      kind: "progress",
      body: { text: "第二个绑定复用同一个守护进程套接字" },
    });
    assert.equal(otherReply.status, "saved");
    const denied = await sendReportToSocket(state.reportSocketPath, { ...wire, capability: "invalid" });
    assert.notEqual(denied.status, "saved");
    assert.equal(reports[0].report.bindingId, binding.bindingId);
    assert.equal(reports[0].report.harnessSessionRef, binding.harnessSessionRef);
    const original = "后续只读。请保留 'draft' 以及换行。\n-- 完毕";
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("SUPERAGENT_")),
    );
    const cli = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
    const report = (...args) => promisify(execFile)(process.execPath,
      [cli, "report", "--state-dir", dir, binding.bindingId, ...args], { env, timeout: 5000 });
    const firstId = (await report("new-id")).stdout.trim();
    const nextId = (await report("new-id")).stdout.trim();
    assert.match(firstId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(firstId, nextId);
    assert.equal(reports.length, 3);
    const submitted = await report(firstId, "user_change", "--text", original);
    assert.equal(JSON.parse(submitted.stdout).status, "saved");
    assert.equal(reports.at(-1).report.body.text, original);
  });

test("workerIpcEndpoint and shellQuote adapt between POSIX and Windows", () => {
  assert.equal(workerIpcEndpoint("/tmp/sa-state", "daemon", "linux"), "/tmp/sa-state/daemon.sock");
  assert.equal(workerIpcEndpoint("/tmp/sa-state", "report", "darwin"), "/tmp/sa-state/report.sock");
  const pipeA = workerIpcEndpoint("/tmp/SA-State", "report", "win32");
  const pipeB = workerIpcEndpoint("/tmp/sa-state", "report", "win32");
  assert.match(pipeA, /^\\\\\.\\pipe\\superagent-[0-9a-f]{24}-report$/);
  assert.equal(pipeA, pipeB, "Windows pipe names are deterministic and case-insensitive");
  assert.notEqual(pipeA, workerIpcEndpoint("/tmp/sa-state", "daemon", "win32"));
  assert.equal(shellQuote("it's ok", "linux"), "'it'\\''s ok'");
  assert.equal(shellQuote('C:\\Program Files\\node "x"', "win32"), '"C:\\Program Files\\node \\"x\\""');
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { logError, sanitizeSecrets } from "../dist/shared/diagnostics.js";
import { openState, newBinding, loadBinding, listBindings, WorkerJournal } from "../dist/worker/state.js";

test("local diagnostics include the cause while masking credentials", t => {
  const token = randomUUID();
  t.mock.method(process.stderr, "write", () => true);
  const err = new Error("claude run failed", { cause:
    `exit=1 model missing Bearer ${token} {"apiKey":"private value"} https://u:pass@host/v1?access_token=abc` });
  logError("dispatch 123", err);
  const output = process.stderr.write.mock.calls[0].arguments[0];
  assert.match(output, /dispatch 123.*claude run failed/s);
  assert.match(output, /exit=1 model missing/);
  for (const secret of [token, "private value", "u:pass@", "=abc"]) assert.ok(!output.includes(secret));
});

test("a short credential value stays readable in ordinary result text", t => {
  const secret = "fixture-account-key";
  const values = { X_SHORT_API_KEY: "test", X_LONG_API_KEY: secret };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  assert.equal(sanitizeSecrets("All test cases passed."), "All test cases passed.");
  assert.equal(sanitizeSecrets(`test cases passed (configured value ${secret})`), "test cases passed (configured value [redacted])");
  assert.equal(sanitizeSecrets("Bearer test api_key=test"), "Bearer [redacted] api_key=[redacted]");
  assert.equal(
    sanitizeSecrets("usage input_tokens: 1200 output_tokens=340 max_tokens=4096 cache_read_input_tokens: 800 auth_token=secret123"),
    "usage input_tokens: 1200 output_tokens=340 max_tokens=4096 cache_read_input_tokens: 800 auth_token=[redacted]",
  );
});

test("direct lookup and startup scan identify corrupt bindings without echoing file contents", t => {
  const dir = mkdtempSync(join(tmpdir(), "m1-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = openState(dir);
  const input = { taskId: randomUUID(), dispatchId: randomUUID(), goal: "read", workspace: dir, pluginId: "claude-code" };
  const good = newBinding(state, input);
  const bad = newBinding(state, input);
  const db = new DatabaseSync(state.dbPath);
  db.prepare("UPDATE bindings SET status = 'PRIVATE' WHERE binding_id = ?").run(bad.bindingId);
  db.close();
  assert.throws(() => loadBinding(state, bad.bindingId), /invalid binding .*status/);
  t.mock.method(process.stderr, "write", () => true);
  assert.deepEqual(listBindings(state), [good]);
  const message = process.stderr.write.mock.calls[0].arguments[0];
  assert.ok(message.includes(bad.bindingId));
  assert.ok(!message.includes("PRIVATE"));
  assert.throws(() => loadBinding(state, "-".repeat(36)), /invalid binding id/);
});

test("an existing Worker journal gains one stable epoch with its accepted work intact", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "m1-journal-upgrade-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const state = openState(stateDir);
  const dispatch = { dispatchId: randomUUID(), taskId: randomUUID(), pluginId: "claude-code", goal: "Existing work" };
  const db = new DatabaseSync(join(stateDir, "worker-journal.db"));
  db.exec(`
    CREATE TABLE identity (worker_id TEXT PRIMARY KEY);
    INSERT INTO identity VALUES ('desk');
    CREATE TABLE deliveries (dispatch_id TEXT PRIMARY KEY, record TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0);
  `);
  db.prepare("INSERT INTO deliveries(dispatch_id, record) VALUES(?, ?)")
    .run(dispatch.dispatchId, JSON.stringify({ dispatch }));
  db.close();

  const original = new WorkerJournal(state, "desk");
  const epoch = original.epoch;
  original.close();
  const reopened = new WorkerJournal(state, "desk");
  try {
    assert.match(epoch, /^[a-f0-9-]{36}$/);
    assert.equal(reopened.epoch, epoch);
    assert.deepEqual(reopened.get(dispatch.dispatchId), { dispatch });
  } finally {
    reopened.close();
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listDirectory, searchFiles } from "../dist/shared/fs-list.js";
import { createWorkerTunnelHandler } from "../dist/worker/file-proxy.js";

function tree(t) {
  const root = mkdtempSync(path.join(tmpdir(), "sa-fs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "src", "web"), { recursive: true });
  mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(path.join(root, "README.md"), "# hi\n");
  writeFileSync(path.join(root, "src", "web", "preview.ts"), "export {}\n");
  writeFileSync(path.join(root, "node_modules", "dep", "preview.js"), "\n");
  return root;
}

test("a listing puts folders first and sizes files", async t => {
  const root = tree(t);
  const listing = await listDirectory(root);
  assert.deepEqual(listing.entries.map(entry => [entry.name, entry.kind]), [["node_modules", "dir"], ["src", "dir"], ["README.md", "file"]]);
  assert.equal(listing.entries[2].size, 5);
  assert.equal(listing.entries[2].path, path.join(root, "README.md"));
  await assert.rejects(listDirectory(path.join(root, "README.md")), /not a directory/);
  await assert.rejects(listDirectory(path.join(root, "missing")), error => error.status === 404);
});

test("a search matches every term against the relative path and skips dependency folders", async t => {
  const root = tree(t);
  const found = await searchFiles(root, "web preview");
  assert.deepEqual(found.entries.map(entry => entry.path), [path.join(root, "src", "web", "preview.ts")]);
  assert.deepEqual((await searchFiles(root, "PREVIEW")).entries.map(entry => entry.name), ["preview.ts"]);
});

test("the worker answers fs_list under the file-read policy", async t => {
  const root = tree(t);
  const sent = [];
  const handler = createWorkerTunnelHandler(message => sent.push(message));
  const requestId = "11111111-1111-4111-8111-111111111111";
  await handler.handleFsList({ type: "fs_list", requestId, path: root });
  assert.equal(sent[0].type, "fs_result");
  assert.equal(sent[0].listing.entries.length, 3);
  await handler.handleFsList({ type: "fs_list", requestId, path: "relative/dir" });
  assert.deepEqual([sent[1].type, sent[1].status], ["fs_error", 400]);
  const locked = createWorkerTunnelHandler(message => sent.push(message), { allowFileRead: false });
  await locked.handleFsList({ type: "fs_list", requestId, path: root });
  assert.deepEqual([sent[2].type, sent[2].status], ["fs_error", 403]);
});

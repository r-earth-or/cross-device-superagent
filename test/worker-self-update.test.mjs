import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startCenter } from "../dist/center/index.js";

// End to end with the real release bundle: a Worker started from the bundle
// reports an updatable runtime, downloads the center's newer bundle, swaps it
// in, exits for its service manager, and comes back on the new build.
const BUILT = new URL("../dist/release/superagent-worker.mjs", import.meta.url);

async function until(check, label, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("a Worker run from the release bundle updates itself from the center", {
  timeout: 60000,
  skip: existsSync(BUILT) ? false : "run npm run build:worker first",
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-self-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin", "superagent-worker.mjs");
  const releaseDir = join(dir, "release");
  const workspace = join(dir, "ws");
  for (const path of [join(dir, "bin"), releaseDir, workspace]) mkdirSync(path, { recursive: true });

  // The installed Worker is the built bundle; the center ships the same code
  // with one extra line, so the two builds differ but report one version.
  copyFileSync(BUILT, bin);
  const oldBytes = readFileSync(bin);
  const newBytes = Buffer.concat([oldBytes, Buffer.from("// next build\n")]);
  const { version } = JSON.parse(readFileSync(new URL("../dist/release/manifest.json", import.meta.url), "utf8"));
  writeFileSync(join(releaseDir, "superagent-worker.mjs"), newBytes);
  writeFileSync(join(releaseDir, "manifest.json"), JSON.stringify({ version, sha256: sha256(newBytes), size: newBytes.length }));

  const cliToken = randomUUID();
  const saved = { SUPERAGENT_CLI_TOKEN: process.env.SUPERAGENT_CLI_TOKEN, SUPERAGENT_RELEASE_DIR: process.env.SUPERAGENT_RELEASE_DIR };
  process.env.SUPERAGENT_CLI_TOKEN = cliToken;
  process.env.SUPERAGENT_RELEASE_DIR = releaseDir;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: join(dir, "center") });
  t.after(() => center.close());
  const base = `http://127.0.0.1:${center.port}`;
  const api = async (method, path, body) => {
    const response = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" }, body: body && JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };

  const enrolled = await api("POST", "/console/devices/enroll", { deviceName: "bundle-box", autoPlugins: false, allowProfile: false, allowBrief: true });
  const code = /\/install\/([a-f0-9]{32})'/.exec(enrolled.payload.command)[1];
  const env = await (await fetch(`${base}/install/${code}/redeem`, { method: "POST" })).text();
  const { workerId } = enrolled.payload;
  const token = /SUPERAGENT_WORKER_TOKEN='([a-f0-9]{64})'/.exec(env)[1];

  const workerEnv = {
    PATH: process.env.PATH, HOME: dir,
    SUPERAGENT_URL: base, SUPERAGENT_WORKER_ID: workerId, SUPERAGENT_WORKER_TOKEN: token,
    SUPERAGENT_WORKSPACE: workspace, SUPERAGENT_STATE_DIR: join(dir, "state"),
    SUPERAGENT_AUTO_PLUGINS: "0", SUPERAGENT_SERVICE_MANAGED: "1",
  };
  const start = () => {
    const child = spawn(process.execPath, [bin, "run"], { env: workerEnv, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const exited = new Promise(resolve => child.on("exit", code => resolve(code)));
    t.after(() => child.kill("SIGKILL"));
    return { child, exited, output: () => output };
  };
  const device = async () => (await api("GET", "/console/catalog")).payload.devices.find(entry => entry.workerId === workerId);

  const first = start();
  const before = await until(async () => {
    const entry = await device();
    return entry?.online && entry.update?.current?.build ? entry.update : null;
  }, "the bundled Worker to register");
  assert.equal(before.current.build, sha256(oldBytes), first.output());
  assert.equal(before.current.version, version);
  assert.equal(before.current.updatable, true, before.current.reason);
  assert.equal(before.available, true);

  const updated = await api("POST", `/console/devices/${workerId}/worker/update`);
  assert.equal(updated.status, 200, JSON.stringify(updated.payload));
  assert.equal(await first.exited, 75, "exits for the service manager to restart it");
  assert.match(first.output(), /updated to/);
  assert.deepEqual(readFileSync(bin), newBytes, "the new bundle replaced the old one");
  assert.deepEqual(readFileSync(`${bin}.prev`), oldBytes, "the previous bundle is kept");
  assert.equal(existsSync(bin.replace(/\.mjs$/, ".new.mjs")), false);

  // The service manager's restart: the Worker comes back on the new build.
  const second = start();
  const after = await until(async () => {
    const entry = await device();
    return entry?.online && entry.update?.current?.build === sha256(newBytes) ? entry.update : null;
  }, "the updated Worker to register");
  assert.equal(after.available, false, second.output());
  second.child.kill("SIGTERM");
  assert.equal(await second.exited, 0);
});

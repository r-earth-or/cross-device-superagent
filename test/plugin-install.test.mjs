import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { compareSemver, parseNpmSpec, satisfiesMinVersion } from "../dist/shared/npm-spec.js";
import { extractTarball } from "../dist/worker/tar.js";
import { collectGarbage, installPlugin, PluginCompatibilityError, readInstalled, readManifest, uninstallPlugin } from "../dist/worker/plugin-install.js";
import { loadWorkerPlugins } from "../dist/worker/plugins.js";
import { CenterStore } from "../dist/center/store.js";
import { attachWorkerSockets } from "../dist/center/worker-ws.js";

const OFFICIAL = "@cross-device-superagent/claude-code-worker-context";
const OFFICIAL_REPO = "https://github.com/r-earth-or/claude-code-worker-context";

// ---------- a minimal ustar writer for test packages ----------

function header(name, size, type = "0") {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(size.toString(8).padStart(11, "0") + "\0", 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}

function tarball(entries) {
  const parts = [];
  for (const { name, data = "", type = "0" } of entries) {
    const body = Buffer.from(data);
    parts.push(header(name, type === "0" ? body.length : 0, type));
    if (type === "0") parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

const PLUGIN_SOURCE = id => `
export function createWorkerPlugin(host) {
  return {
    id: ${JSON.stringify(id)}, harness: "fake", capabilities: ["execute"],
    ...(host.model && { model: host.model }),
    sessions: { list: async () => [], read: async () => { throw new Error("none"); } },
    discoverWorkspaces: async () => [],
    run: async () => ({ summary: "ok" }),
    attach: async () => 0,
  };
}
`;

function pluginPackage(name, version, { id, apiVersion = 1, minWorkerVersion, dependencies, entrySource } = {}) {
  const pkg = {
    name, version, type: "module",
    superagent: { apiVersion, ...(minWorkerVersion !== undefined && { minWorkerVersion }), id, entry: "dist/plugin.js" },
    ...(dependencies && { dependencies }),
  };
  return tarball([
    { name: "package/package.json", data: JSON.stringify(pkg) },
    { name: "package/dist/plugin.js", data: entrySource ?? PLUGIN_SOURCE(id) },
  ]);
}

// ---------- a fake npm registry ----------

function integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function attestation(name, version, bytes, repository) {
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: `pkg:npm/${name.replace(/^@/, "%40")}@${version}`, digest: { sha512: createHash("sha512").update(bytes).digest("hex") } }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: { buildDefinition: { externalParameters: { workflow: { repository, path: ".github/workflows/release.yml" } } } },
  };
  return {
    attestations: [{
      predicateType: "https://slsa.dev/provenance/v1",
      bundle: { dsseEnvelope: { payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64") } },
    }],
  };
}

async function fakeRegistry() {
  const packages = new Map(); // `${name}@${version}` -> { bytes, repository?, servedBytes? }
  const latest = new Map();
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0];
    const url = decodeURIComponent(rawPath);
    const send = (status, body) => {
      res.writeHead(status, { "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    let match = url.match(/^\/-\/tarball\/(.+)@([^@]+)$/);
    if (match) {
      const entry = packages.get(`${match[1]}@${match[2]}`);
      return entry ? send(200, entry.servedBytes ?? entry.bytes) : send(404, {});
    }
    match = url.match(/^\/-\/npm\/v1\/attestations\/(.+)@([^@]+)$/);
    if (match) {
      const entry = packages.get(`${match[1]}@${match[2]}`);
      return entry?.repository ? send(200, attestation(match[1], match[2], entry.bytes, entry.repository)) : send(404, {});
    }
    const segs = rawPath.split("/").filter(Boolean);
    const firstDecoded = segs[0] ? decodeURIComponent(segs[0]) : "";
    const isPackument = segs.length === 1 || (segs.length === 2 && firstDecoded.startsWith("@") && !firstDecoded.includes("/"));
    if (isPackument) {
      const pkgName = segs.map(decodeURIComponent).join("/");
      const matching = [...packages.entries()].filter(([key]) => key.startsWith(`${pkgName}@`));
      if (matching.length > 0) {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const versions = {};
        for (const [key, entry] of matching) {
          const version = key.slice(pkgName.length + 1);
          versions[version] = {
            name: pkgName, version,
            ...(entry.superagent && { superagent: entry.superagent }),
            dist: {
              tarball: `${origin}/-/tarball/${pkgName}@${version}`,
              integrity: integrity(entry.bytes),
              ...(entry.repository && { attestations: { url: `${origin}/-/npm/v1/attestations/${pkgName}@${version}` } }),
            },
          };
        }
        return send(200, { name: pkgName, "dist-tags": { latest: latest.get(pkgName) }, versions });
      }
      return send(404, {});
    }
    match = url.match(/^\/(.+)\/([^/]+)$/);
    if (match) {
      const version = match[2] === "latest" ? latest.get(match[1]) : match[2];
      const entry = packages.get(`${match[1]}@${version}`);
      if (!entry) return send(404, {});
      const origin = `http://127.0.0.1:${server.address().port}`;
      return send(200, {
        name: match[1], version,
        ...(entry.superagent && { superagent: entry.superagent }),
        dist: {
          tarball: `${origin}/-/tarball/${match[1]}@${version}`,
          integrity: integrity(entry.bytes),
          ...(entry.repository && { attestations: { url: `${origin}/-/npm/v1/attestations/${match[1]}@${version}` } }),
        },
      });
    }
    send(404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    publish(name, version, bytes, extra = {}) {
      packages.set(`${name}@${version}`, { bytes, ...extra });
      latest.set(name, version);
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function tempState(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sa-plugins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- tests ----------

test("npm references: names, exact versions and npmjs.com links", () => {
  assert.deepEqual(parseNpmSpec("left-pad"), { name: "left-pad" });
  assert.deepEqual(parseNpmSpec("@scope/pkg@1.2.3"), { name: "@scope/pkg", version: "1.2.3" });
  assert.deepEqual(parseNpmSpec("https://www.npmjs.com/package/@scope/pkg"), { name: "@scope/pkg" });
  assert.deepEqual(parseNpmSpec("https://www.npmjs.com/package/@scope/pkg/v/2.0.0-rc.1"), { name: "@scope/pkg", version: "2.0.0-rc.1" });
  for (const bad of ["", "../evil", "pkg@^1.0.0", "pkg@latest", "https://github.com/a/b", "git+ssh://x", "Upper"]) {
    assert.throws(() => parseNpmSpec(bad), undefined, bad);
  }
});

test("tarball extraction rejects links and paths outside the package", t => {
  const dest = tempState(t);
  assert.deepEqual(extractTarball(tarball([{ name: "package/a/b.txt", data: "hi" }]), path.join(dest, "ok")), ["a/b.txt"]);
  assert.equal(readFileSync(path.join(dest, "ok/a/b.txt"), "utf8"), "hi");
  assert.throws(() => extractTarball(tarball([{ name: "package/../../x", data: "x" }]), path.join(dest, "a")), /unsafe path/);
  assert.throws(() => extractTarball(tarball([{ name: "/etc/x", data: "x" }]), path.join(dest, "b")), /unsafe path/);
  assert.throws(() => extractTarball(tarball([{ name: "package/link", type: "2" }]), path.join(dest, "c")), /link or special file/);
});

test("official plugins install only with provenance from the whitelisted repository", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  const bytes = pluginPackage(OFFICIAL, "1.0.0", { id: "claude-code" });

  registry.publish(OFFICIAL, "1.0.0", bytes);
  await assert.rejects(installPlugin({ name: OFFICIAL }, { stateDir, registry: registry.url, allowThirdParty: false }), /has no npm provenance/);

  registry.publish(OFFICIAL, "1.0.0", bytes, { repository: "https://github.com/attacker/claude-code-worker-context" });
  await assert.rejects(installPlugin({ name: OFFICIAL }, { stateDir, registry: registry.url, allowThirdParty: false }), /was built from https:\/\/github.com\/attacker/);

  registry.publish(OFFICIAL, "1.0.0", bytes, { repository: OFFICIAL_REPO, servedBytes: pluginPackage(OFFICIAL, "1.0.0", { id: "claude-code", entrySource: "export {}" }) });
  await assert.rejects(installPlugin({ name: OFFICIAL }, { stateDir, registry: registry.url, allowThirdParty: false }), /does not match the registry integrity/);
  assert.deepEqual(readInstalled(stateDir).plugins, []);

  registry.publish(OFFICIAL, "1.0.0", bytes, { repository: OFFICIAL_REPO });
  const record = await installPlugin({ name: OFFICIAL }, { stateDir, registry: registry.url, allowThirdParty: false });
  assert.equal(record.id, "claude-code");
  assert.deepEqual(record.source, { kind: "official", package: OFFICIAL, version: "1.0.0", repository: OFFICIAL_REPO });
  assert.equal(readInstalled(stateDir).plugins.length, 1);
});

test("third-party plugins: console only, never under an official id, no dependency ranges", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  const options = { stateDir, registry: registry.url, allowThirdParty: true };

  registry.publish("pi-plugin", "0.3.0", pluginPackage("pi-plugin", "0.3.0", { id: "pi" }));
  await assert.rejects(installPlugin({ name: "pi-plugin" }, { ...options, allowThirdParty: false }), /not an official plugin/);

  registry.publish("fake-claude", "1.0.0", pluginPackage("fake-claude", "1.0.0", { id: "claude-code" }));
  await assert.rejects(installPlugin({ name: "fake-claude" }, options), /claims the official plugin id claude-code/);

  registry.publish("heavy", "1.0.0", pluginPackage("heavy", "1.0.0", { id: "heavy", dependencies: { lodash: "^4" } }));
  await assert.rejects(installPlugin({ name: "heavy" }, options), /must name an exact version/);

  const record = await installPlugin({ name: "pi-plugin" }, options);
  assert.deepEqual(record.source, { kind: "third-party", package: "pi-plugin", version: "0.3.0" });

  registry.publish("other-pi", "1.0.0", pluginPackage("other-pi", "1.0.0", { id: "pi" }));
  await assert.rejects(installPlugin({ name: "other-pi" }, options), /already provided by pi-plugin/);

  // Upgrading keeps one record; the old directory goes at the next start.
  registry.publish("pi-plugin", "0.4.0", pluginPackage("pi-plugin", "0.4.0", { id: "pi" }));
  const upgraded = await installPlugin({ name: "pi-plugin", version: "0.4.0" }, options);
  assert.deepEqual(readInstalled(stateDir).plugins.map(entry => entry.version), ["0.4.0"]);
  const oldDir = path.join(stateDir, "plugins", record.dir);
  assert.ok(existsSync(oldDir));
  collectGarbage(stateDir);
  assert.ok(!existsSync(oldDir));
  assert.ok(existsSync(path.join(stateDir, "plugins", upgraded.dir)));
});

test("installed plugins load; startup never auto-installs official plugins", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  registry.publish(OFFICIAL, "1.0.0", pluginPackage(OFFICIAL, "1.0.0", { id: "claude-code" }), { repository: OFFICIAL_REPO });
  registry.publish("pi-plugin", "0.3.0", pluginPackage("pi-plugin", "0.3.0", { id: "pi" }));
  await installPlugin({ name: "pi-plugin" }, { stateDir, registry: registry.url, allowThirdParty: true });

  const config = {
    stateDir, npmRegistry: registry.url, pluginPaths: [], plugins: ["claude-code"], autoPlugins: true,
    allowBrief: false, claudeModel: "opus",
  };
  const initial = await loadWorkerPlugins(config, { cleanup: true });
  assert.deepEqual(initial.map(plugin => [plugin.id, plugin.source.kind]), [["pi", "third-party"]]);

  await installPlugin({ name: OFFICIAL }, { stateDir, registry: registry.url, allowThirdParty: false });
  const loaded = await loadWorkerPlugins(config, { cleanup: false });
  assert.deepEqual(loaded.map(plugin => [plugin.id, plugin.source.kind]).sort(), [["claude-code", "official"], ["pi", "third-party"]]);
  assert.equal(loaded.find(plugin => plugin.id === "claude-code").model, "opus");

  uninstallPlugin(stateDir, "claude-code");
  assert.deepEqual(readInstalled(stateDir).removed, ["claude-code"]);
  const again = await loadWorkerPlugins(config, { cleanup: true });
  assert.deepEqual(again.map(plugin => plugin.id), ["pi"]);

  // A plugin whose factory returns the wrong shape is skipped, not fatal.
  registry.publish("broken", "1.0.0", pluginPackage("broken", "1.0.0", { id: "broken", entrySource: "export function createWorkerPlugin() { return { id: 'broken' }; }" }));
  await installPlugin({ name: "broken" }, { stateDir, registry: registry.url, allowThirdParty: true });
  const withBroken = await loadWorkerPlugins({ ...config, plugins: undefined }, { cleanup: false });
  assert.deepEqual(withBroken.map(plugin => plugin.id), ["pi"]);
});

test("re-installing the same version and integrity returns unchanged; new integrity updates", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  const options = { stateDir, registry: registry.url, allowThirdParty: true };
  registry.publish("pi-plugin", "0.3.0", pluginPackage("pi-plugin", "0.3.0", { id: "pi" }));
  const first = await installPlugin({ name: "pi-plugin" }, options);
  assert.equal(first.unchanged, undefined);
  const same = await installPlugin({ name: "pi-plugin" }, options);
  assert.equal(same.unchanged, true);
  assert.equal(same.dir, first.dir);
  registry.publish("pi-plugin", "0.3.0", pluginPackage("pi-plugin", "0.3.0", { id: "pi", entrySource: `${PLUGIN_SOURCE("pi")}\n// rebuilt\n` }));
  const rebuilt = await installPlugin({ name: "pi-plugin" }, options);
  assert.equal(rebuilt.unchanged, undefined);
  assert.notEqual(rebuilt.integrity, first.integrity);
});

test("a Worker with no plugin installs one from the console, registers again, then uninstalls it", async t => {
  const directory = tempState(t);
  const registry = await fakeRegistry();
  registry.publish("pi-plugin", "0.3.0", pluginPackage("pi-plugin", "0.3.0", { id: "pi" }));
  const store = new CenterStore(path.join(directory, "center"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  const transport = attachWorkerSockets(server, store, {
    authorize: (id, candidate) => id === "bare" && candidate === "bare-token",
    onResult: () => {}, onReport: () => {},
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let stderr = "";
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/worker/index.js", import.meta.url)), "run"], {
    env: {
      ...process.env, SUPERAGENT_WS_URL: `ws://127.0.0.1:${server.address().port}/worker/ws`, SUPERAGENT_WORKER_ID: "bare",
      SUPERAGENT_WORKER_TOKEN: "bare-token", SUPERAGENT_WORKSPACE: directory, SUPERAGENT_STATE_DIR: path.join(directory, "state"),
      SUPERAGENT_AUTO_PLUGINS: "0", SUPERAGENT_NPM_REGISTRY: registry.url, SUPERAGENT_PLUGINS: "", SUPERAGENT_PLUGIN_PATHS: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await registry.close();
  });
  const until = async (check, label) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (check()) return;
      await delay(20);
    }
    assert.fail(`Timed out waiting for ${label}: ${stderr}`);
  };
  await until(() => transport.online("bare"), "registration");
  assert.deepEqual(store.getWorker("bare").plugins, []);

  const refused = await transport.managePlugin("bare", { action: "install", package: "missing-plugin" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /HTTP 404/);

  const installed = await transport.managePlugin("bare", { action: "install", package: "pi-plugin" });
  assert.deepEqual(installed, { ok: true, pluginId: "pi", source: { kind: "third-party", package: "pi-plugin", version: "0.3.0" }, unchanged: false });
  await until(() => store.getWorker("bare").plugins.length === 1 && transport.online("bare"), "registration with the new plugin");
  const [plugin] = store.getWorker("bare").plugins;
  assert.equal(plugin.id, "pi");
  assert.deepEqual(plugin.source, installed.source);
  assert.ok(plugin.capabilities.includes("execute"));

  const same = await transport.managePlugin("bare", { action: "install", package: "pi-plugin" });
  assert.deepEqual(same, { ok: true, pluginId: "pi", source: { kind: "third-party", package: "pi-plugin", version: "0.3.0" }, unchanged: true });

  const removed = await transport.managePlugin("bare", { action: "uninstall", pluginId: "pi" });
  assert.deepEqual(removed, { ok: true, pluginId: "pi" });
  await until(() => store.getWorker("bare").plugins.length === 0 && transport.online("bare"), "registration without the plugin");
  assert.equal(child.exitCode, null, stderr);
});

test("pinned plugin dependencies install as single verified tarballs, never transitively", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  const options = { stateDir, registry: registry.url, allowThirdParty: true };
  const depTarball = (name, version, extra = {}) => tarball([
    { name: "package/package.json", data: JSON.stringify({ name, version, type: "module", main: "index.js", ...extra }) },
    { name: "package/index.js", data: "export const answer = 42;" },
  ]);
  registry.publish("@vendor/sdk", "1.2.3", depTarball("@vendor/sdk", "1.2.3", {
    optionalDependencies: { "@vendor/sdk-linux-x64": "1.2.3" }, peerDependencies: { zod: "^4" },
  }));
  registry.publish("uses-sdk", "1.0.0", pluginPackage("uses-sdk", "1.0.0", {
    id: "uses-sdk", dependencies: { "@vendor/sdk": "1.2.3" },
    entrySource: `import { answer } from "@vendor/sdk";\n${PLUGIN_SOURCE("uses-sdk")}\nexport { answer };`,
  }));
  const record = await installPlugin({ name: "uses-sdk" }, options);
  assert.equal(record.dependencies.length, 1);
  assert.equal(record.dependencies[0].package, "@vendor/sdk");
  assert.match(record.dependencies[0].integrity, /^sha512-/);
  const installedDir = path.join(stateDir, "plugins", record.dir);
  const loaded = await import(pathToFileURL(path.join(installedDir, "dist/plugin.js")).href);
  assert.equal(loaded.answer, 42, "the plugin resolves its pinned dependency from its own node_modules");
  assert.ok(!existsSync(path.join(installedDir, "node_modules", "zod")), "peer dependencies are not installed");

  registry.publish("leaf", "2.0.0", depTarball("leaf", "2.0.0", { dependencies: { "left-pad": "1.3.0" } }));
  registry.publish("deep", "1.0.0", pluginPackage("deep", "1.0.0", { id: "deep", dependencies: { leaf: "2.0.0" } }));
  await assert.rejects(installPlugin({ name: "deep" }, options), /has its own dependencies/);

  registry.publish("@vendor/bad", "1.0.0", depTarball("@vendor/bad", "1.0.0"), { servedBytes: depTarball("@vendor/bad", "1.0.0", { evil: true }) });
  registry.publish("tampered", "1.0.0", pluginPackage("tampered", "1.0.0", { id: "tampered", dependencies: { "@vendor/bad": "1.0.0" } }));
  await assert.rejects(installPlugin({ name: "tampered" }, options), /does not match the registry integrity/);
});

test("tarball download follows safe https redirects (npmmirror) and blocks http downgrade", async t => {
  const stateDir = tempState(t);
  const bytes = pluginPackage("mirror-pkg", "1.0.0", { id: "mirror-pkg" });
  const hash = integrity(bytes);
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === "https://registry.npmmirror.com/mirror-pkg/latest") {
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({
        name: "mirror-pkg", version: "1.0.0",
        dist: { tarball: "https://registry.npmmirror.com/mirror-pkg/-/mirror-pkg-1.0.0.tgz", integrity: hash },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (href === "https://registry.npmmirror.com/mirror-pkg/-/mirror-pkg-1.0.0.tgz") {
      assert.equal(init?.redirect, "manual");
      return new Response("", { status: 302, headers: { location: "https://cdn.npmmirror.com/packages/mirror-pkg/1.0.0/mirror-pkg-1.0.0.tgz" } });
    }
    if (href === "https://cdn.npmmirror.com/packages/mirror-pkg/1.0.0/mirror-pkg-1.0.0.tgz") {
      return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    return new Response("not found", { status: 404 });
  };
  const record = await installPlugin({ name: "mirror-pkg" }, { stateDir, registry: "https://registry.npmmirror.com", allowThirdParty: true });
  assert.equal(record.id, "mirror-pkg");
  assert.equal(record.version, "1.0.0");

  // Non-HTTPS redirect is rejected.
  globalThis.fetch = async url => {
    const href = String(url);
    if (href.endsWith("/latest")) {
      return new Response(JSON.stringify({
        name: "downgrade-pkg", version: "1.0.0",
        dist: { tarball: "https://registry.npmmirror.com/downgrade-pkg/-/downgrade-pkg-1.0.0.tgz", integrity: hash },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("", { status: 302, headers: { location: "http://cdn.npmmirror.com/bad.tgz" } });
  };
  await assert.rejects(
    installPlugin({ name: "downgrade-pkg" }, { stateDir, registry: "https://registry.npmmirror.com", allowThirdParty: true }),
    /refusing non-HTTPS redirect/,
  );
});

test("semver comparison and minWorkerVersion manifest validation", () => {
  assert.ok(compareSemver("0.2.0", "0.2.0") === 0);
  assert.ok(compareSemver("0.2.0+build.1", "0.2.0+build.2") === 0);
  assert.ok(compareSemver("0.2.1", "0.2.0") > 0);
  assert.ok(compareSemver("0.10.0", "0.2.9") > 0);
  assert.ok(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2") < 0);
  assert.ok(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0);
  assert.ok(compareSemver("1.0.0-rc.1", "1.0.0") < 0);
  assert.equal(satisfiesMinVersion("dev", "9.9.9"), true);
  assert.equal(satisfiesMinVersion("0.2.0", "0.2.0"), true);
  assert.equal(satisfiesMinVersion("0.1.9", "0.2.0"), false);

  const base = { apiVersion: 1, id: "sample", entry: "dist/plugin.js" };
  assert.equal(readManifest({ superagent: { ...base, minWorkerVersion: "0.2.0" } }, { workerVersion: "0.2.0" }).minWorkerVersion, "0.2.0");
  assert.throws(() => readManifest({ superagent: { ...base, minWorkerVersion: "^0.2.0" } }, { workerVersion: "0.2.0" }), /invalid minWorkerVersion/);
  assert.throws(
    () => readManifest({ superagent: { ...base, minWorkerVersion: "0.3.0" } }, { workerVersion: "0.2.0" }),
    err => err instanceof PluginCompatibilityError && err.required.minWorkerVersion === "0.3.0" && /同步升级中心本体和 Worker/.test(err.message),
  );
  assert.throws(
    () => readManifest({ superagent: { ...base, apiVersion: 2 } }, { workerVersion: "0.2.0" }),
    err => err instanceof PluginCompatibilityError && err.required.apiVersion === 2 && /同步升级中心本体和 Worker/.test(err.message),
  );
});

test("one-click upgrade selects highest compatible version, reports heldBack, never downgrades, and verifies provenance", async t => {
  const stateDir = tempState(t);
  const registry = await fakeRegistry();
  t.after(() => registry.close());
  const options = { stateDir, registry: registry.url, allowThirdParty: true, workerVersion: "0.2.0" };

  const pub = (name, ver, opts = {}) => {
    const { apiVersion = 1, minWorkerVersion, id = "compat-plugin", omitMeta = false, repository } = opts;
    const superagent = omitMeta ? undefined : { apiVersion, ...(minWorkerVersion !== undefined && { minWorkerVersion }), id, entry: "dist/plugin.js" };
    registry.publish(name, ver, pluginPackage(name, ver, { id, apiVersion, minWorkerVersion }), {
      ...(superagent && { superagent }),
      ...(repository && { repository }),
    });
  };

  pub("compat-plugin", "1.0.0", { minWorkerVersion: "0.1.0" });
  const initial = await installPlugin({ name: "compat-plugin" }, options);
  assert.equal(initial.version, "1.0.0");
  assert.equal(initial.heldBack, undefined);

  pub("compat-plugin", "1.5.0", { minWorkerVersion: "0.2.0" });
  pub("compat-plugin", "1.5.1-rc.1", { minWorkerVersion: "0.2.0" });
  pub("compat-plugin", "1.6.0", { minWorkerVersion: "0.2.5" });
  pub("compat-plugin", "2.0.0", { minWorkerVersion: "0.3.0" });

  // Explicit pinned install requiring newer Worker fails fast without touching installed.json.
  await assert.rejects(
    installPlugin({ name: "compat-plugin", version: "2.0.0" }, options),
    err => err instanceof PluginCompatibilityError && /0\.3\.0/.test(err.message) && /同步升级中心本体和 Worker/.test(err.message),
  );
  assert.equal(readInstalled(stateDir).plugins[0].version, "1.0.0");

  // One-click upgrade jumps to 1.5.0 (skips prerelease 1.5.1-rc.1, 1.6.0, and 2.0.0) and reports heldBack.
  const upgraded = await installPlugin({ name: "compat-plugin" }, options);
  assert.equal(upgraded.version, "1.5.0");
  assert.equal(upgraded.unchanged, undefined);
  assert.deepEqual(upgraded.heldBack, { latestVersion: "2.0.0", minWorkerVersion: "0.3.0" });

  // Re-running one-click upgrade on 1.5.0 reports unchanged + heldBack.
  const again = await installPlugin({ name: "compat-plugin" }, options);
  assert.equal(again.version, "1.5.0");
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.heldBack, { latestVersion: "2.0.0", minWorkerVersion: "0.3.0" });

  // Never downgrade an already-installed higher compatible version.
  const state2 = tempState(t);
  pub("no-down", "1.0.0", { id: "no-down", minWorkerVersion: "0.1.0" });
  pub("no-down", "1.4.0", { id: "no-down", minWorkerVersion: "0.2.0" });
  await installPlugin({ name: "no-down", version: "1.4.0" }, { ...options, stateDir: state2 });
  // Latest becomes incompatible 2.0.0 and 1.4.0 is marked incompatible in metadata (so only 1.0.0 is returned as candidate).
  pub("no-down", "1.4.0", { id: "no-down", minWorkerVersion: "0.2.0", omitMeta: true });
  pub("no-down", "2.0.0", { id: "no-down", minWorkerVersion: "0.3.0" });
  const kept = await installPlugin({ name: "no-down" }, { ...options, stateDir: state2 });
  assert.equal(kept.version, "1.4.0");
  assert.equal(kept.unchanged, true);
  assert.deepEqual(kept.heldBack, { latestVersion: "2.0.0", minWorkerVersion: "0.3.0" });

  // Fallback still works when /latest omits superagent metadata and incompatibility is discovered in tarball.
  const state3 = tempState(t);
  pub("late-meta", "1.2.0", { id: "late-meta", minWorkerVersion: "0.2.0", omitMeta: true });
  pub("late-meta", "2.0.0", { id: "late-meta", minWorkerVersion: "0.9.0", omitMeta: true });
  const fellBack = await installPlugin({ name: "late-meta" }, { ...options, stateDir: state3 });
  assert.equal(fellBack.version, "1.2.0");
  assert.deepEqual(fellBack.heldBack, { latestVersion: "2.0.0", minWorkerVersion: "0.9.0" });

  // Official plugin provenance is still strictly enforced during compatible fallback.
  const state4 = tempState(t);
  pub(OFFICIAL, "1.0.0", { id: "claude-code", minWorkerVersion: "0.2.0" }); // missing provenance
  pub(OFFICIAL, "2.0.0", { id: "claude-code", minWorkerVersion: "0.3.0", repository: OFFICIAL_REPO });
  await assert.rejects(
    installPlugin({ name: OFFICIAL }, { stateDir: state4, registry: registry.url, allowThirdParty: false, workerVersion: "0.2.0" }),
    /has no npm provenance/,
  );

  // When no compatible version exists, fails with clear prompt to upgrade core & Worker.
  const state5 = tempState(t);
  pub("too-new", "2.0.0", { id: "too-new", minWorkerVersion: "0.5.0" });
  await assert.rejects(
    installPlugin({ name: "too-new" }, { ...options, stateDir: state5 }),
    err => err instanceof PluginCompatibilityError && /2\.0\.0/.test(err.message) && /0\.5\.0/.test(err.message) && /同步升级中心本体和 Worker/.test(err.message),
  );
});

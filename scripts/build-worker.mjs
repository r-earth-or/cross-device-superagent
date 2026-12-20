// Build the Worker release the center serves to installers and to Workers
// updating themselves:
//
//   dist/release/superagent-worker.mjs   the Worker and all its dependencies in one ES module
//   dist/release/manifest.json           {version, sha256, size} of that file
//
// The bundle is plain JavaScript, so one file runs on every OS and CPU with
// Node.js 24+. The center image is built from the same commit as this file,
// which keeps Workers and their center on one build.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, "dist/release");
const bundle = resolve(out, "superagent-worker.mjs");
const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const dev = process.env.SUPERAGENT_DEV_BUILD === "1";
mkdirSync(out, { recursive: true });

// Harness plugins are not bundled: the Worker downloads them from npm (or, in
// dev builds, from the center dev registry) at run time and loads them with import().
await build({
  entryPoints: [resolve(root, "src/worker/index.ts")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: bundle,
  // ws optionally loads native add-ons; the pure-JS fallbacks are fine.
  external: ["bufferutil", "utf-8-validate"],
  // Marks the bundle: src/worker/build-info.ts reads it.
  define: {
    __SUPERAGENT_BUILD__: JSON.stringify({ version, dev }),
    __SUPERAGENT_DEV_BUILD__: JSON.stringify(dev),
  },
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __saCreateRequire } from 'node:module'; const require = __saCreateRequire(import.meta.url);" },
  minifySyntax: true,
  legalComments: "linked",
  logLevel: "warning",
});
chmodSync(bundle, 0o755);

const bytes = readFileSync(bundle);
const manifest = { version, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
writeFileSync(resolve(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`built dist/release/superagent-worker.mjs (${version}, ${dev ? "dev" : "prod"}, ${(bytes.length / 1024).toFixed(0)} KiB, sha256 ${manifest.sha256.slice(0, 12)})`);

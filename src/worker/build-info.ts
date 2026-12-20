import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginRegistrySource, WorkerRuntime } from "../protocol/index.js";

// Replaced by scripts/build-worker.mjs in the release bundle; undefined when
// the Worker runs from a source checkout (dist/worker/index.js).
declare const __SUPERAGENT_BUILD__: { version: string; dev?: boolean } | undefined;
declare const __SUPERAGENT_DEV_BUILD__: boolean | undefined;
const build = typeof __SUPERAGENT_BUILD__ === "undefined" ? undefined : __SUPERAGENT_BUILD__;

/** True only in dev-built bundles or source checkouts with SUPERAGENT_DEV_BUILD=1. */
export function isDevBuild(): boolean {
  if (typeof __SUPERAGENT_DEV_BUILD__ === "boolean") return __SUPERAGENT_DEV_BUILD__;
  if (build) return Boolean(build.dev);
  return process.env.SUPERAGENT_DEV_BUILD === "1";
}

/** The single-file release this process runs from, or undefined in a source checkout. */
export function bundlePath(): string | undefined {
  return build ? fileURLToPath(import.meta.url) : undefined;
}

export function workerVersion(): string {
  return build?.version ?? "dev";
}

function updateBlocker(file: string | undefined): string | undefined {
  if (!file) return "runs from a source checkout; update it with git and rebuild";
  try {
    accessSync(path.dirname(file), constants.W_OK);
    accessSync(file, constants.W_OK);
  } catch {
    return `cannot write ${file}`;
  }
  return undefined;
}

/** What the Worker reports about itself when it registers. */
export function workerRuntime(extra?: { pluginRegistry?: PluginRegistrySource }): WorkerRuntime {
  const file = bundlePath();
  const reason = updateBlocker(file);
  const dev = isDevBuild();
  return {
    version: workerVersion(),
    build: file ? createHash("sha256").update(readFileSync(file)).digest("hex") : null,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    updatable: !reason,
    ...(reason && { reason }),
    ...(dev && { devBuild: true }),
    ...(extra?.pluginRegistry && { pluginRegistry: extra.pluginRegistry }),
  };
}

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { WORKER_RELEASE_PATH, WORKER_SOCKET_ID_HEADER, type WorkerRelease } from "../protocol/worker-ws.js";
import { bundlePath, workerRuntime } from "./build-info.js";

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function renameWithRetry(from: string, to: string, attempts = 5): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= attempts || !code || !RETRYABLE_RENAME_CODES.has(code)) throw err;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
}

export interface UpdateSource {
  centerUrl: string;
  workerId: string;
  workerToken: string;
}

/**
 * Replace the running release bundle with the one the center serves. The new
 * file is downloaded next to the current one, checked against the size and
 * hash the center announced, test-run with this Node, and only then renamed
 * over the current file. The previous bundle stays as `<bundle>.prev`
 * (restore it by renaming it back).
 * The running process keeps its loaded code; the caller restarts it.
 */
export async function applyWorkerUpdate(source: UpdateSource, release: WorkerRelease, options: { fetch?: typeof fetch } = {}): Promise<void> {
  const runtime = workerRuntime();
  const current = bundlePath();
  if (!runtime.updatable || !current) throw new Error(`worker cannot update itself: ${runtime.reason ?? "not a release bundle"}`);
  if (runtime.build === release.sha256) throw new Error("worker already runs this release");
  if (release.size > MAX_BUNDLE_BYTES) throw new Error("release is too large");

  const response = await (options.fetch ?? fetch)(`${source.centerUrl}${WORKER_RELEASE_PATH}`, {
    headers: { authorization: `Bearer ${source.workerToken}`, [WORKER_SOCKET_ID_HEADER]: source.workerId },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`downloading the release failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== release.size) throw new Error(`release size mismatch: expected ${release.size}, got ${bytes.length}`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== release.sha256) throw new Error("release hash mismatch");

  // Keeps the .mjs extension: Node picks the module format from it.
  const next = current.replace(/(\.mjs)?$/, ".new.mjs");
  try {
    writeFileSync(next, bytes, { mode: 0o755 });
    try { chmodSync(next, 0o755); } catch { /* non-POSIX */ }
    const probe = spawnSync(process.execPath, [next, "version"], { encoding: "utf8", timeout: 30_000, env: process.env });
    let reported: unknown;
    try { reported = JSON.parse(probe.stdout).version; } catch { reported = undefined; }
    if (probe.status !== 0 || reported !== release.version) {
      throw new Error(`the new release does not start with Node ${process.versions.node}: ${(probe.stderr || probe.stdout || String(probe.error ?? "")).trim().slice(0, 512)}`);
    }
    try { await renameWithRetry(current, `${current}.prev`); } catch { /* first update on a fresh install keeps going */ }
    await renameWithRetry(next, current);
  } catch (err) {
    rmSync(next, { force: true });
    throw err;
  }
}

/**
 * Start the updated Worker after this process stopped. Under a service
 * manager (systemd, launchd) the manager restarts it: exit with a non-zero
 * code so `Restart=on-failure` and `KeepAlive` both apply. Otherwise spawn a
 * detached replacement with the same arguments and terminal.
 */
export function restartWorker(): number {
  if (process.env.SUPERAGENT_SERVICE_MANAGED === "1") return 75;
  const file = bundlePath();
  if (!file) return 0;
  const child = spawn(process.execPath, [...process.execArgv, file, ...process.argv.slice(2)], {
    stdio: "inherit",
    detached: true,
    env: process.env,
    ...(process.platform === "win32" && { windowsHide: true }),
  });
  child.unref();
  return 0;
}

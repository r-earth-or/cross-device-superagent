import type { ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { workerReleaseSchema, type WorkerRelease } from "../protocol/worker-ws.js";

/**
 * The Worker release the center ships: the single-file bundle and the
 * manifest scripts/build-worker.mjs wrote next to it. The image is built from
 * one commit, so this is always the Worker that matches this center.
 */
export interface ReleaseFile {
  release: WorkerRelease;
  file: string;
}

const BUNDLE = "superagent-worker.mjs";
let cached: { key: string; value: ReleaseFile | null } | undefined;

/** The release in releaseDir, or null when none was built. Re-read only when the files change. */
export function readWorkerRelease(releaseDir: string): ReleaseFile | null {
  const file = path.join(releaseDir, BUNDLE);
  const manifestFile = path.join(releaseDir, "manifest.json");
  let key: string;
  try {
    const bundle = statSync(file);
    const manifest = statSync(manifestFile);
    if (!bundle.isFile() || !manifest.isFile()) return null;
    key = `${file}:${bundle.mtimeMs}:${bundle.size}:${manifest.mtimeMs}`;
  } catch {
    return null;
  }
  if (cached?.key === key) return cached.value;
  let value: ReleaseFile | null = null;
  try {
    const release = workerReleaseSchema.parse(JSON.parse(readFileSync(manifestFile, "utf8")));
    const bytes = readFileSync(file);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A manifest that does not describe the bundle would make every Worker
    // reject the download; serve nothing rather than a broken release.
    if (sha256 === release.sha256 && bytes.length === release.size) value = { release, file };
  } catch {
    value = null;
  }
  cached = { key, value };
  return value;
}

export function sendWorkerRelease(res: ServerResponse, release: ReleaseFile): void {
  res.writeHead(200, {
    "content-type": "text/javascript; charset=utf-8",
    "content-length": release.release.size,
    "cache-control": "no-store",
    "x-superagent-release": release.release.sha256,
  });
  const stream = createReadStream(release.file);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

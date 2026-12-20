import type { WorkerRuntime } from "../protocol/index.js";
import type { WorkerRelease } from "../protocol/worker-ws.js";
import type { CenterStore } from "./store.js";
import { readWorkerRelease } from "./worker-release.js";

export interface WorkerUpdateSettings {
  /** Compare the Worker with the center's release whenever the console looks. */
  autoCheck: boolean;
}

/** What the console shows about a device's Worker version. */
export interface WorkerUpdateState extends WorkerUpdateSettings {
  current: WorkerRuntime | null;
  /** The release this center ships (the Worker built with it). */
  latest: Pick<WorkerRelease, "version" | "sha256"> | null;
  /** The Worker runs a different build than the center ships; null when not checked. */
  available: boolean | null;
  checkedAt: string | null;
}

interface CheckRecord {
  at: string;
  build: string | null;
  sha256: string | null;
}

const settingsKey = (workerId: string) => `device.update.settings.${workerId}`;
const checkKey = (workerId: string) => `device.update.check.${workerId}`;

/**
 * Worker updates per device. A Worker always updates to the release built
 * with this center, so "checking" compares the build hash the Worker
 * reported at registration with the center's bundle; no outside service is
 * asked. With autoCheck off, the console only shows what the last manual
 * check found.
 */
export class WorkerUpdates {
  constructor(private readonly deps: { store: CenterStore; releaseDir: string; now?: () => Date }) {}

  release(): WorkerRelease | null {
    return readWorkerRelease(this.deps.releaseDir)?.release ?? null;
  }

  settings(workerId: string): WorkerUpdateSettings {
    const defaults: WorkerUpdateSettings = { autoCheck: true };
    try {
      const raw = this.deps.store.getMeta(settingsKey(workerId));
      return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
    } catch {
      return defaults;
    }
  }

  setSettings(workerId: string, patch: Partial<WorkerUpdateSettings>): WorkerUpdateSettings {
    const next = { ...this.settings(workerId), ...patch };
    this.deps.store.setMeta(settingsKey(workerId), JSON.stringify(next));
    return next;
  }

  /** Check now and remember the result. */
  check(workerId: string): WorkerUpdateState {
    const record: CheckRecord = {
      at: (this.deps.now?.() ?? new Date()).toISOString(),
      build: this.deps.store.getWorker(workerId)?.runtime?.build ?? null,
      sha256: this.release()?.sha256 ?? null,
    };
    this.deps.store.setMeta(checkKey(workerId), JSON.stringify(record));
    return this.state(workerId);
  }

  state(workerId: string): WorkerUpdateState {
    const settings = this.settings(workerId);
    const current = this.deps.store.getWorker(workerId)?.runtime ?? null;
    const release = this.release();
    const latest = release && { version: release.version, sha256: release.sha256 };
    const compare = (build: string | null | undefined, sha256: string | null | undefined) =>
      build && sha256 ? build !== sha256 : null;
    if (settings.autoCheck) {
      return { ...settings, current, latest, available: compare(current?.build, release?.sha256), checkedAt: null };
    }
    const record = this.lastCheck(workerId);
    // A check only stands while neither side changed since; otherwise it is stale.
    const fresh = record && record.build === (current?.build ?? null) && record.sha256 === (release?.sha256 ?? null);
    return {
      ...settings, current, latest,
      available: fresh ? compare(record.build, record.sha256) : null,
      checkedAt: fresh ? record.at : null,
    };
  }

  private lastCheck(workerId: string): CheckRecord | null {
    try {
      const raw = this.deps.store.getMeta(checkKey(workerId));
      return raw ? JSON.parse(raw) as CheckRecord : null;
    } catch {
      return null;
    }
  }
}

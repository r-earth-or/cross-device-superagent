import { nameSchema } from "../protocol/index.js";
import os from "node:os";
import path from "node:path";

export interface LocalWorkerConfig {
  centerUrl: string;
  workerId: string;
  workspace: string;
  /** Additional authorized workspaces beyond the primary one (SUPERAGENT_WORKSPACES). */
  extraWorkspaces: string[];
  stateDir: string;
  claudeBin?: string;
  claudeModel?: string;
  codexBin?: string;
  codexModel?: string;
  /**
   * Official plugins to install even when their harness is not detected
   * (SUPERAGENT_PLUGINS); unset means: install those whose harness is on PATH.
   */
  plugins?: string[];
  /** Local plugin checkouts to load first, for development (SUPERAGENT_PLUGIN_PATHS, path-delimiter separated). */
  pluginPaths: string[];
  /** npm registry plugins are downloaded from (SUPERAGENT_NPM_REGISTRY, default registry.npmjs.org). */
  npmRegistry?: string;
  /** Sensitive tunnel switches; SUPERAGENT_HARNESS_ONLY=1 disables both. */
  allowFileRead: boolean;
  allowPortProxy: boolean;
  /** Discover installed harnesses and declare the projects they already know. */
  autoPlugins: boolean;
  /**
   * In center-bound sessions, let the harness send session briefs when the
   * user keeps talking to it directly (prompt-driven, through the report helper).
   */
  allowBrief: boolean;
  /** Session list digest interval (SUPERAGENT_SESSION_SYNC_MS, default 15 min; 0 disables). */
  sessionSyncMs: number;
}

export const DEFAULT_SESSION_SYNC_MS = 15 * 60 * 1000;

function envInterval(raw: string | undefined, defaultValue: number): number {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("SUPERAGENT_SESSION_SYNC_MS must be a non-negative integer");
  // Below one second the digest would turn into a busy loop.
  return value === 0 ? 0 : Math.max(1000, value);
}

function envBool(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  throw new Error(`${name} must be a boolean (1/0/true/false/yes/no/on/off)`);
}

// SUPERAGENT_WORKSPACES accepts either a JSON array of paths or a
// comma-separated list of additional authorized workspace paths. These are
// declared to the center as readable/resumable contexts in the registration.
function parseExtraWorkspaces(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) return [];
  let entries: unknown;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      entries = JSON.parse(trimmed);
    } catch {
      throw new Error("SUPERAGENT_WORKSPACES is not valid JSON");
    }
  } else {
    entries = trimmed.split(",").map(part => part.trim()).filter(Boolean);
  }
  if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string" || entry.trim().length === 0 || entry.length > 4096)) {
    throw new Error("SUPERAGENT_WORKSPACES must be a JSON array or comma-separated list of non-empty paths");
  }
  return entries as string[];
}

function parseRegistry(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const url = new URL(raw.trim());
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("SUPERAGENT_NPM_REGISTRY must be an http(s) URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export interface WorkerConfig extends LocalWorkerConfig {
  workerToken: string;
  centerWsUrl: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function loadBaseConfig(): LocalWorkerConfig {
  const centerUrl = (process.env.SUPERAGENT_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
  const workerId = process.env.SUPERAGENT_WORKER_ID ?? "worker-1";
  if (!nameSchema.safeParse(workerId).success) {
    throw new Error("SUPERAGENT_WORKER_ID is not a valid worker name");
  }
  const workspace = requiredEnv("SUPERAGENT_WORKSPACE");
  const stateDir = process.env.SUPERAGENT_STATE_DIR ?? path.join(os.homedir(), ".superagent-worker");
  const claudeBin = process.env.SUPERAGENT_CLAUDE_BIN;
  const claudeModel = process.env.SUPERAGENT_CLAUDE_MODEL;
  const codexBin = process.env.SUPERAGENT_CODEX_BIN;
  const codexModel = process.env.SUPERAGENT_CODEX_MODEL;
  const plugins = process.env.SUPERAGENT_PLUGINS?.split(",").map(entry => entry.trim()).filter(Boolean);
  const pluginPaths = (process.env.SUPERAGENT_PLUGIN_PATHS ?? "").split(path.delimiter).map(entry => entry.trim()).filter(Boolean);
  const npmRegistry = parseRegistry(process.env.SUPERAGENT_NPM_REGISTRY);
  const extraWorkspaces = parseExtraWorkspaces(process.env.SUPERAGENT_WORKSPACES);
  const harnessOnly = envBool("SUPERAGENT_HARNESS_ONLY", process.env.SUPERAGENT_HARNESS_ONLY, false);
  const allowFileRead = !harnessOnly && envBool("SUPERAGENT_ALLOW_FILE_READ", process.env.SUPERAGENT_ALLOW_FILE_READ, true);
  const allowPortProxy = !harnessOnly && envBool("SUPERAGENT_ALLOW_PORT_PROXY", process.env.SUPERAGENT_ALLOW_PORT_PROXY, true);
  const autoPlugins = envBool("SUPERAGENT_AUTO_PLUGINS", process.env.SUPERAGENT_AUTO_PLUGINS, true);
  const allowBrief = envBool("SUPERAGENT_ALLOW_BRIEF", process.env.SUPERAGENT_ALLOW_BRIEF, false);
  const sessionSyncMs = envInterval(process.env.SUPERAGENT_SESSION_SYNC_MS, DEFAULT_SESSION_SYNC_MS);
  return {
    centerUrl, workerId, workspace, extraWorkspaces, stateDir, claudeBin, claudeModel, codexBin, codexModel,
    ...(plugins?.length && { plugins }), pluginPaths, ...(npmRegistry && { npmRegistry }),
    allowFileRead, allowPortProxy, autoPlugins, allowBrief, sessionSyncMs,
  };
}

/**
 * Token-free local configuration for the attach and report paths: neither of
 * them ever talks to the center, so the worker token is neither loaded nor
 * required here.
 */
export function loadLocalConfig(): LocalWorkerConfig {
  return loadBaseConfig();
}

/** Full configuration for the run daemon, the only mode that needs the token. */
export function loadWorkerConfig(): WorkerConfig {
  const base = loadBaseConfig();
  const configured = process.env.SUPERAGENT_WS_URL ?? base.centerUrl.replace(/^http/, "ws");
  const address = new URL(configured);
  if (!["ws:", "wss:"].includes(address.protocol) || address.username || address.password ||
      address.search || address.hash) {
    throw new Error("SUPERAGENT_WS_URL must be a ws: or wss: URL without credentials, query or fragment");
  }
  if (address.pathname === "/") address.pathname = "/worker/ws";
  return { ...base, centerWsUrl: address.href, workerToken: requiredEnv("SUPERAGENT_WORKER_TOKEN") };
}

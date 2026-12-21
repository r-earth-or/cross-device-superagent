import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { nameSchema, pluginAppearanceSchema, type PluginAppearance, type PluginSource, type WorkBrief } from "../protocol/index.js";
import { INDEX_READ_CAPABILITY, QUOTA_CAPABILITY, type PluginQuotaEntry } from "../protocol/worker-ws.js";
import { errorMessage } from "../shared/diagnostics.js";
import type { SessionContextProvider } from "./context-sessions.js";
import type { LocalWorkerConfig } from "./config.js";
import { PLUGIN_API_VERSION, officialById } from "./official-plugins.js";
import {
  collectGarbage, pluginsDir, readInstalled, readManifest, type InstalledPlugin, type PluginManifest,
} from "./plugin-install.js";

/**
 * The plugin contract (API version 1). A plugin package's entry module
 * exports `createWorkerPlugin(host)` returning this object; the rest of the
 * Worker (dispatch, context queries, attach) is the same for every harness.
 * Plugins are not part of the Worker build: they are downloaded from npm
 * (see plugin-install.ts) or, for development, loaded from a local checkout.
 */
export interface PluginProgressEntry {
  kind: "commentary" | "tools" | "status";
  text: string;
  count?: number;
}

export interface PluginRunOutcome {
  summary: string;
  report?: NativeReport;
}

export interface WorkerPlugin {
  id: string;
  /** Harness name declared in the registration. */
  harness: string;
  /** Human-readable display label reported by the plugin. */
  label?: string;
  model?: string;
  capabilities: string[];
  /** Accent color and icon the console shows for this harness. */
  appearance?: PluginAppearance;
  sessions: SessionContextProvider;
  quota?(): Promise<PluginQuotaEntry[]>;
  discoverWorkspaces(): Promise<string[]>;
  /**
   * Start a new native session or continue `harnessSessionRef`. The plugin
   * calls `onNativeStarted` with the session's native ID once the harness
   * has verifiably started it.
   */
  run(action: "start" | "resume", input: WorkerRunInput): Promise<PluginRunOutcome>;
  reattach?(input: WorkerRunInput & { runtimeMeta: Record<string, unknown> }): Promise<PluginRunOutcome | null>;
  attach(input: Omit<WorkerRunInput, "brief" | "signal" | "onNativeStarted"> & { harnessSessionRef: string }): Promise<number>;
  close?(): Promise<void>;
}

export interface NativeReport { kind: "question" | "blocked"; text: string }

/**
 * A question the native agent asks while its turn is still running (Claude
 * Code AskUserQuestion / ExitPlanMode, Codex requestUserInput). The Worker
 * forwards it to the center, where the watcher answers it or asks the user.
 */
export interface NativeQuestion {
  /** "plan_approval": the agent finished a plan and waits for approval before executing. */
  kind: "question" | "plan_approval";
  /** The question, or the full plan for plan_approval. */
  text: string;
  /** Choices the agent offered, when it offered any. */
  options?: string[];
}

export interface NativeAnswer {
  /** Free-text answer, or feedback when a plan is rejected. */
  text: string;
  /** Set for plan_approval: true approves the plan, false sends it back with `text` as feedback. */
  approved?: boolean;
}

export interface WorkerRunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  /**
   * The native session to continue. For a new session, a harness that lets
   * the caller choose the ID (Claude Code) uses this proposal; one that
   * assigns its own (Codex) ignores it and reports the real ID.
   */
  harnessSessionRef: string;
  reportCommand: string;
  goal: string;
  title?: string;
  brief: WorkBrief;
  signal: AbortSignal;
  /** Signalled when the Worker itself is stopping so detached background runners can exit without killing the native job. */
  detachSignal?: AbortSignal;
  onNativeStarted(harnessSessionRef: string): void;
  onActivity?(kind: "tool" | "message" | "event" | "result"): void;
  onProgress?(entry: PluginProgressEntry): void;
  onActiveTool?(toolName: string | null): void;
  onRuntimeMeta?(meta: Record<string, unknown>): void;
  registerSteer?(handler: (message: string) => Promise<void>): void;
  /**
   * Ask the center while the native turn keeps running. Resolves with the
   * answer, or null when no answer can arrive in time (Worker offline, lease
   * about to run out, run aborted). On null the plugin ends the turn and
   * returns the question as `report` so the center answers it by resuming the
   * session later. Absent on Workers that predate in-turn questions.
   */
  askCenter?(question: NativeQuestion): Promise<NativeAnswer | null>;
}

/** What the Worker hands a plugin's factory. */
export interface PluginHost {
  apiVersion: number;
  /** Harness executable the user configured, if any. */
  command?: string;
  model?: string;
  /** Prompt-driven session briefs are allowed on this device (SUPERAGENT_ALLOW_BRIEF). */
  sessionBriefs: boolean;
  log(message: string): void;
}

/** A plugin the Worker runs, with where its code came from. */
export interface LoadedPlugin extends WorkerPlugin {
  source: PluginSource;
  /** Harness executable from the manifest, for diagnostics. */
  binary?: string;
}

export const CLAUDE_PLUGIN_ID = "claude-code";
export const CODEX_PLUGIN_ID = "codex";

function envKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** Per-plugin executable and model: the historic variables for the official plugins, a generic pair for any other. */
export function pluginSettings(config: LocalWorkerConfig, id: string): { command?: string; model?: string } {
  if (id === CLAUDE_PLUGIN_ID) return { command: config.claudeBin, model: config.claudeModel };
  if (id === CODEX_PLUGIN_ID) return { command: config.codexBin, model: config.codexModel };
  const key = envKey(id);
  return { command: process.env[`SUPERAGENT_PLUGIN_${key}_BIN`], model: process.env[`SUPERAGENT_PLUGIN_${key}_MODEL`] };
}

function hostFor(config: LocalWorkerConfig, id: string): PluginHost {
  const { command, model } = pluginSettings(config, id);
  return {
    apiVersion: PLUGIN_API_VERSION,
    ...(command && { command }),
    ...(model && { model }),
    sessionBriefs: config.allowBrief,
    log: message => process.stderr.write(`worker: plugin ${id}: ${message}\n`),
  };
}

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

/** Check what a plugin factory returned before the Worker relies on it. */
function validatePlugin(value: unknown, manifest: PluginManifest): WorkerPlugin {
  const plugin = value as Partial<WorkerPlugin> | null;
  const fail = (what: string): never => { throw new Error(`plugin ${manifest.id}: ${what}`); };
  if (!plugin || typeof plugin !== "object") fail("createWorkerPlugin returned nothing");
  if (plugin!.id !== manifest.id) fail(`reports id ${String(plugin!.id)}, its manifest says ${manifest.id}`);
  if (typeof plugin!.harness !== "string" || !nameSchema.safeParse(plugin!.harness).success) fail("has an invalid harness name");
  if (plugin!.label !== undefined && (typeof plugin!.label !== "string" || !plugin!.label.trim() || plugin!.label.length > 64)) {
    fail("has an invalid label");
  }
  if (!Array.isArray(plugin!.capabilities) || plugin!.capabilities.length > 32 ||
      plugin!.capabilities.some(name => typeof name !== "string" || !nameSchema.safeParse(name).success)) {
    fail("has invalid capabilities");
  }
  if (plugin!.model !== undefined && (typeof plugin!.model !== "string" || !plugin!.model || plugin!.model.length > 128)) {
    fail("has an invalid model");
  }
  const sessions = plugin!.sessions as Partial<SessionContextProvider> | undefined;
  if (!sessions || !isFunction(sessions.list) || !isFunction(sessions.read)) fail("has no session provider");
  if (!isFunction(plugin!.discoverWorkspaces) || !isFunction(plugin!.run) || !isFunction(plugin!.attach)) {
    fail("is missing discoverWorkspaces, run or attach");
  }
  if (plugin!.quota !== undefined && !isFunction(plugin!.quota)) fail("has an invalid quota");
  if (plugin!.capabilities!.includes(QUOTA_CAPABILITY) && !isFunction(plugin!.quota)) {
    fail("declares quota capability without a quota() method");
  }
  if (plugin!.capabilities!.includes(INDEX_READ_CAPABILITY) &&
      (!isFunction(sessions!.outline) || !isFunction(sessions!.projectDocs))) {
    fail("declares index_read capability without outline/projectDocs");
  }
  if (plugin!.reattach !== undefined && !isFunction(plugin!.reattach)) fail("has an invalid reattach");
  if (plugin!.close !== undefined && !isFunction(plugin!.close)) fail("has an invalid close");
  const appearance = plugin!.appearance === undefined ? undefined : pluginAppearanceSchema.safeParse(plugin!.appearance);
  if (appearance && !appearance.success) fail("has an invalid appearance");
  return plugin as WorkerPlugin;
}

async function loadFromDirectory(
  config: LocalWorkerConfig, dir: string, manifest: PluginManifest, source: PluginSource,
): Promise<LoadedPlugin> {
  const entry = path.resolve(dir, manifest.entry);
  if (!entry.startsWith(path.resolve(dir) + path.sep)) throw new Error(`plugin ${manifest.id}: entry outside the package`);
  const module = await import(pathToFileURL(entry).href) as { createWorkerPlugin?: unknown };
  if (!isFunction(module.createWorkerPlugin)) throw new Error(`plugin ${manifest.id}: ${manifest.entry} does not export createWorkerPlugin`);
  const created = await (module.createWorkerPlugin as (host: PluginHost) => unknown)(hostFor(config, manifest.id));
  const plugin = validatePlugin(created, manifest);
  // Spread would drop methods defined on a prototype (class instances).
  return Object.assign(Object.create(plugin) as WorkerPlugin, {
    source, ...(manifest.binary && { binary: manifest.binary }),
  }) as LoadedPlugin;
}

function readPackage(dir: string): { name?: string; version?: string; manifest: PluginManifest } {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  return {
    ...(typeof pkg.name === "string" && { name: pkg.name }),
    ...(typeof pkg.version === "string" && { version: pkg.version }),
    manifest: readManifest(pkg),
  };
}

/** A development checkout named in SUPERAGENT_PLUGIN_PATHS. */
async function loadLocal(config: LocalWorkerConfig, dir: string): Promise<LoadedPlugin> {
  const resolved = path.resolve(dir);
  const pkg = readPackage(resolved);
  return loadFromDirectory(config, resolved, pkg.manifest, {
    kind: "local", ...(pkg.name && { package: pkg.name }), ...(pkg.version && { version: pkg.version }),
  });
}

/** A package installed from npm (installed.json). */
export async function loadInstalled(config: LocalWorkerConfig, record: InstalledPlugin): Promise<LoadedPlugin> {
  const dir = path.join(pluginsDir(config.stateDir), record.dir);
  // Re-read the manifest from disk instead of trusting installed.json alone.
  const pkg = readPackage(dir);
  if (pkg.manifest.id !== record.id || pkg.name !== record.package) {
    throw new Error(`installed plugin ${record.id} does not match its package on disk`);
  }
  return loadFromDirectory(config, dir, pkg.manifest, record.source);
}

export interface LoadOptions {
  /** Clean up package directories scheduled for removal (the run daemon only). */
  cleanup?: boolean;
}

/**
 * The plugins this Worker runs, in order: local development checkouts
 * (SUPERAGENT_PLUGIN_PATHS), then packages manually installed from the
 * console (installed.json). Plugins are never downloaded automatically on
 * startup. A plugin that fails to load is reported and skipped.
 */
export async function loadWorkerPlugins(config: LocalWorkerConfig, options: LoadOptions = {}): Promise<LoadedPlugin[]> {
  const log = (message: string) => process.stderr.write(`worker: ${message}\n`);
  const loaded: LoadedPlugin[] = [];
  const has = (id: string) => loaded.some(plugin => plugin.id === id);
  const add = (plugin: LoadedPlugin) => {
    if (has(plugin.id)) log(`plugin ${plugin.id} is provided twice; keeping the first`);
    else loaded.push(plugin);
  };

  for (const dir of config.pluginPaths) {
    try { add(await loadLocal(config, dir)); } catch (err) { log(`cannot load plugin from ${dir}: ${errorMessage(err)}`); }
  }
  if (options.cleanup) {
    try { collectGarbage(config.stateDir); } catch (err) { log(`plugin cleanup: ${errorMessage(err)}`); }
  }
  const state = readInstalled(config.stateDir);
  for (const record of state.plugins) {
    if (has(record.id)) continue;
    try { add(await loadInstalled(config, record)); } catch (err) { log(`cannot load plugin ${record.id}: ${errorMessage(err)}`); }
  }
  for (const id of config.plugins ?? []) {
    if (!has(id)) log(`SUPERAGENT_PLUGINS names ${id}, which is ${officialById(id) ? "not installed" : "not an official plugin and not installed"}`);
  }
  return loaded;
}

/** The plugin a persisted binding belongs to. */
export async function loadWorkerPlugin(config: LocalWorkerConfig, wanted: string): Promise<LoadedPlugin> {
  for (const dir of config.pluginPaths) {
    const pkg = readPackage(path.resolve(dir));
    if (pkg.manifest.id === wanted) return loadLocal(config, dir);
  }
  const record = readInstalled(config.stateDir).plugins.find(entry => entry.id === wanted);
  if (!record) throw new Error(`plugin ${wanted} is not installed on this Worker`);
  return loadInstalled(config, record);
}

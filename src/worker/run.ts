import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { nativeSessionIdSchema, uuidSchema, type PluginRegistryChoice, type Receipt, type Register, type Report, type Result } from "../protocol/index.js";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_LEASE_MS, INDEX_READ_CAPABILITY, LEASE_SUPERVISION_CAPABILITY, QUOTA_CAPABILITY, RUN_ACTIVITY_CAPABILITY,
  SESSION_APPEND_CAPABILITY, SESSION_SEARCH_CAPABILITY, WORKER_SOCKET_ID_HEADER, type CenterMessage, type PluginResultBody,
  type RunActivity, type RunProgressBody, type RunProgressEntry, type RunQuestionBody, type WorkerRelease,
} from "../protocol/worker-ws.js";
import { errorMessage, logError, sanitizeSecrets } from "../shared/diagnostics.js";
import { WorkerSocketClient } from "./client.js";
import { loadWorkerConfig } from "./config.js";
import { dispatchContextQuery, handleContextQuery } from "./context-sessions.js";
import { sessionListDigest } from "../shared/session-digest.js";
import { createWorkerTunnelHandler } from "./file-proxy.js";
import { createAttachmentFetcher, deliverAttachments, goalWithAttachments, type AttachmentFetcher } from "./attachments.js";
import { listBindings, loadBinding, newBinding, openState, saveBinding, WorkerJournal, type BindingRecord, type DispatchRecord } from "./state.js";
import { isDevBuild, workerRuntime } from "./build-info.js";
declare const __SUPERAGENT_DEV_BUILD__: boolean | undefined;
import { applyWorkerUpdate, restartWorker } from "./self-update.js";
import { locateBinary } from "./harnesses.js";
import { installPlugin, resolvePluginRegistry, uninstallPlugin, writePluginRegistryPreference } from "./plugin-install.js";
import { LoadedProvider, loadInstalled, loadWorkerPlugins, pluginSettings, type LoadedPlugin, type PluginProgressEntry, type PluginRunOutcome, type NativeAnswer, type NativeQuestion } from "./plugins.js";
import { lockWorkerState, serveReportSocket, type ReportServerHandle } from "./report-socket.js";

export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `"${value.replace(/"/g, '\\"')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Quote local paths for the Bash permission rule and the native report command.
export function buildReportCommand(bindingId: string, stateDir: string): string {
  if (!uuidSchema.safeParse(bindingId).success) {
    throw new Error("invalid binding id for report command");
  }
  // The release bundle and a source checkout both re-enter through Node.
  const entry = process.argv[1];
  if (!entry) throw new Error("cannot locate worker entry point");
  const entryPath = path.resolve(entry);
  if (!existsSync(entryPath)) {
    throw new Error(`worker entry point missing: ${entryPath}`);
  }
  const prefix = [shellQuote(process.execPath), shellQuote(entryPath)];
  const resolvedStateDir = path.resolve(stateDir);
  return [
    ...prefix,
    "report",
    "--state-dir",
    shellQuote(resolvedStateDir),
    bindingId,
  ].join(" ");
}

function validateWorkspace(workspace: string): string {
  const resolved = path.resolve(workspace);
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch {
    throw new Error(`authorized workspace does not exist: ${resolved}`);
  }
  return real;
}

function describeSource(plugin: LoadedPlugin): string {
  const { source } = plugin;
  const what = source.package ? `${source.package}${source.version ? `@${source.version}` : ""}` : "local checkout";
  return `${source.kind}: ${what}${source.repository ? `, built from ${source.repository}` : ""}`;
}

function shortTaskTitle(goal: string): string {
  const first = goal.split(/\r?\n/).map(line => line.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return first.slice(0, 60);
}

function capSummary(summary: string): string {
  const clean = sanitizeSecrets(summary).slice(0, 32_768);
  return clean.trim().length > 0 ? clean : "(no summary)";
}

// Set when the center installed a new release: the process stops like on
// SIGTERM, then starts the new bundle (or lets its service manager do it).
let restartRequested = false;

export async function runMain(): Promise<number> {
  const code = await runWorker();
  return restartRequested ? restartWorker() : code;
}

async function runWorker(): Promise<number> {
  const config = loadWorkerConfig();
  const workspace = validateWorkspace(config.workspace);
  const state = openState(config.stateDir);
  const lock = await lockWorkerState(state);
  let reportServer: ReportServerHandle | undefined;
  const active = new Map<string, Promise<void>>();
  const sessionQueues = new Map<string, Promise<void>>();
  const reportWaiters = new Map<string, Set<(outcome: Receipt | Error) => void>>();
  // Cancellation. cancelRequests records every cancel the center pushed,
  // including ones that arrive before the dispatch starts or after it ended.
  // cancelControllers holds the live AbortController of an executing dispatch.
  const cancelRequests = new Set<string>();
  const cancelControllers = new Map<string, AbortController>();
  const shutdownController = new AbortController();
  const envLease = Number(process.env.SUPERAGENT_RUN_LEASE_MS);
  const defaultLeaseMs = Number.isFinite(envLease) && envLease >= 1000 ? envLease : DEFAULT_LEASE_MS;
  interface DispatchSupervision {
    readonly activity: RunActivity;
    leaseExpired: boolean;
    onActivity(kind: RunActivity["lastEvent"]): void;
    onProgress(entry: PluginProgressEntry): void;
    onActiveTool(toolName: string | null): void;
    setSteerHandler(handler: (message: string) => Promise<void>): void;
    renewLease(): void;
    handleSteer(steerId: string, message: string): void;
    askCenter(question: NativeQuestion): Promise<NativeAnswer | null>;
    answerQuestion(questionId: string, answer: NativeAnswer): void;
    /** After a reconnect: re-send progress kept while offline and every unanswered question. */
    resync(): void;
    snapshotActivity(): RunActivity;
    flushProgress(): void;
    dispose(): void;
  }
  const supervisions = new Map<string, DispatchSupervision>();
  let journal: WorkerJournal | undefined;
  let client: WorkerSocketClient | undefined;
  let tunnels: ReturnType<typeof createWorkerTunnelHandler> | undefined;
  let attachments: AttachmentFetcher | undefined;
  let workerPlugins: LoadedPlugin[] = [];
  let stopped = false;
  let digestTimer: ReturnType<typeof setInterval> | undefined;
  let stop: (() => void) | undefined;

  try {
    const durable = journal = new WorkerJournal(state, config.workerId);
    durable.recover();
    // Load only local and explicitly installed plugin packages. With auto
    // discovery on, each plugin also declares the projects its harness
    // already knows; with it off, only the configured workspaces are declared.
    // Session briefs need no installation: they are a section of the prompt
    // the plugin injects into center-bound sessions (SUPERAGENT_ALLOW_BRIEF).
    // One registration per harness, including children of provider packages. Dispatches,
    // bindings and context queries name the plugin they belong to.
    const providers: LoadedProvider[] = [];
    const plugins = workerPlugins = await loadWorkerPlugins(config, { cleanup: true, providers });
    const runtime = () => ({
      ...workerRuntime({ pluginRegistry: resolvePluginRegistry(config).source }),
      ...(providers.length && { providers: providers.map(({ id, source, agents, appearance, disabled }) => ({ id, source, agents, appearance, disabled })) }),
    });
    const warnMissingHarness = (plugin: LoadedPlugin) => {
      const configured = pluginSettings(config, plugin.id).command;
      if (plugin.binary && !locateBinary(plugin.binary, configured)) {
        process.stderr.write(`worker: plugin ${plugin.id} is enabled but ${plugin.binary} was not found on PATH\n`);
      }
    };
    for (const plugin of plugins) {
      process.stdout.write(`worker: plugin ${plugin.id} (${describeSource(plugin)})\n`);
      warnMissingHarness(plugin);
    }
    if (!plugins.length && !providers.length) process.stdout.write("worker: no plugin installed; install one from the console\n");
    const configured = [workspace, ...config.extraWorkspaces.map(entry => validateWorkspace(entry))];
    const declare = (discovered: string[]) => [...configured, ...discovered]
      .filter((entry, index, all) => all.indexOf(entry) === index)
      .slice(0, 64)
      .map(workspacePath => ({
        kind: "workspace" as const, path: workspacePath,
        readable: true, resumable: true, writable: true,
      }));
    const discoveredByPlugin = new WeakMap<LoadedPlugin, string[]>();
    const discover = (plugin: LoadedPlugin) => config.autoPlugins
      ? plugin.discoverWorkspaces().catch(() => [] as string[])
      : Promise.resolve([] as string[]);
    const discoverAndRemember = async (plugin: LoadedPlugin): Promise<string[]> => {
      const list = await discover(plugin);
      discoveredByPlugin.set(plugin, list);
      return list;
    };
    // Mutated in place when a sync discovers new projects: the registration
    // body (sent again on every reconnect) and the query gate share them.
    const contexts = await Promise.all(plugins.map(async plugin => declare(await discoverAndRemember(plugin))));
    // Providers reuse roots authorized locally or by a dedicated plugin, plus
    // valid project directories discovered by the provider itself.
    const alignProviders = () => {
      const dedicatedRoots = contexts.flatMap((entries, i) => plugins[i].providerId ? [] : entries.map(c => c.path));
      plugins.forEach((plugin, i) => {
        if (!plugin.providerId) return;
        const own = discoveredByPlugin.get(plugin) ?? [];
        const entries = declare([...own, ...dedicatedRoots]).map(c => ({
          ...c, readable: plugin.capabilities.includes("context"), resumable: plugin.capabilities.includes("resume"),
        }));
        contexts[i].splice(0, contexts[i].length, ...entries);
      });
    };
    alignProviders();
    const declaredWorkspaces = () => contexts.flat().map(entry => entry.path)
      .filter((entry, index, all) => all.indexOf(entry) === index);
    const registeredPlugins = () => plugins.map((plugin, index) => {
      const hasContext = plugin.capabilities.includes("context");
      return {
        // index_read: the plugin answers session_outline / project_docs.
        // quota: the plugin answers read_quota.
        id: plugin.id, capabilities: [...new Set([
          ...plugin.capabilities,
          RUN_ACTIVITY_CAPABILITY,
          LEASE_SUPERVISION_CAPABILITY,
          ...(hasContext && plugin.sessions.read ? [SESSION_SEARCH_CAPABILITY] : []),
          ...(hasContext && plugin.capabilities.includes("resume") && plugin.capabilities.includes("reply") ? [SESSION_APPEND_CAPABILITY] : []),
          ...(hasContext && plugin.sessions.outline && plugin.sessions.projectDocs ? [INDEX_READ_CAPABILITY] : []),
          ...(plugin.quota ? [QUOTA_CAPABILITY] : []),
        ])],
        harness: {
          name: plugin.harness,
          ...(plugin.label && { label: plugin.label }),
          ...(plugin.model && { model: plugin.model }),
        },
        contexts: contexts[index],
        ...(plugin.appearance && { appearance: plugin.appearance }),
        source: plugin.source,
        ...(plugin.providerId && { providerId: plugin.providerId }),
      };
    });
    // Sent again on every (re)connect; replaced when plugins change.
    const registration: Register = {
      protocolVersion: 1, workerId: config.workerId, instanceId: randomUUID(), journalEpoch: durable.epoch, hostname: os.hostname(),
      runtime: runtime(),
      workerCapabilities: [RUN_ACTIVITY_CAPABILITY, LEASE_SUPERVISION_CAPABILITY],
      plugins: registeredPlugins(),
    };
    const socket = client = new WorkerSocketClient(config.centerWsUrl, config.workerToken, registration, receive,
      () => [...supervisions.values()].slice(0, 1024).map(item => item.snapshotActivity()));
    // Context query serving. Authorization covers exactly the
    // workspaces this worker declared in its registration contexts — both are
    // derived from the same canonicalized lists, so what the catalog shows is
    // what the query gate allows.
    const contextOptions = {
      plugins: plugins.map(plugin => ({
        id: plugin.id,
        sessions: plugin.sessions,
        ...(plugin.quota && { quota: () => plugin.quota!() }),
      })),
      authorizedWorkspaces: declaredWorkspaces(),
    };
    // Periodic session sync: one digest per declared workspace, right after
    // registering and then every sessionSyncMs. The digest is computed over
    // exactly what a list_sessions query would return, so the center can
    // compare it with the list it last fetched.
    let digestFlight: Promise<void> | null = null;
    const sendDigest = (requestId?: string): void => {
      if (stopped) return;
      if (digestFlight) {
        // A requested sync still gets its own answer after the running one.
        if (requestId) void digestFlight.then(() => sendDigest(requestId));
        return;
      }
      digestFlight = (async () => {
        // Projects the harness learned about since the last sync are declared now.
        for (const [index, plugin] of plugins.entries()) {
          const discovered = await discoverAndRemember(plugin);
          if (plugins[index] !== plugin || plugin.providerId) continue;
          const next = declare(discovered);
          if (next.map(entry => entry.path).join("\n") !== contexts[index].map(entry => entry.path).join("\n")) {
            contexts[index].splice(0, contexts[index].length, ...next);
          }
        }
        alignProviders();
        contextOptions.authorizedWorkspaces.splice(0, contextOptions.authorizedWorkspaces.length, ...declaredWorkspaces());
        const workspaces = [];
        for (const path of contextOptions.authorizedWorkspaces) {
          const body = await handleContextQuery({ kind: "list_sessions", workspace: path }, contextOptions);
          if (!("sessions" in body)) continue;
          workspaces.push({ workspace: path, hash: sessionListDigest(body.sessions), count: body.sessions.length });
        }
        const perPlugin = plugins.map((plugin, index) => ({ id: plugin.id, workspaces: contexts[index].map(entry => entry.path) }));
        if (!stopped) socket.send({ type: "session_digest", body: { ...(requestId && { requestId }), workspaces, plugins: perPlugin } });
      })().catch(err => logError("session digest", err)).finally(() => { digestFlight = null; });
    };
    // The center decides (per device, its auto-sync switch) whether this
    // worker reports periodically; it says so right after registering.
    // SUPERAGENT_SESSION_SYNC_MS=0 still turns reporting off locally.
    const setPeriodicSync = (enabled: boolean): void => {
      if (digestTimer) clearInterval(digestTimer);
      digestTimer = undefined;
      if (!enabled || config.sessionSyncMs <= 0) return;
      sendDigest();
      digestTimer = setInterval(() => sendDigest(), config.sessionSyncMs);
      digestTimer.unref();
    };
    const fetcher = attachments = createAttachmentFetcher(message => socket.send(message));
    const tunnelHandler = tunnels = createWorkerTunnelHandler(message => socket.send(message), {
      allowFileRead: config.allowFileRead,
      allowPortProxy: config.allowPortProxy,
      authorizedRoots: () => [...configured, ...declaredWorkspaces()].filter((entry, index, all) => all.indexOf(entry) === index),
    });

    function replay(record: DispatchRecord): void {
      const { dispatchId } = record.dispatch;
      socket.send({ type: "ack", body: { dispatchId } });
      if (record.started) socket.send({ type: "started", body: record.started });
      if (record.result) sendResult(record);
      if (record.uncertain) socket.send({ type: "uncertain", body: { dispatchId } });
    }

    function sendResult(record: DispatchRecord): void {
      if (!record.result) return;
      const eventId = record.waitingReportEventId;
      const pending = eventId && durable.pendingReport(eventId);
      if (pending) {
        socket.send({ type: "report", eventId, body: pending });
      } else {
        socket.send({ type: "result", body: record.result });
      }
    }

    function completeReport(eventId: string, outcome: Receipt | Error): void {
      const waiting = durable.waitingDispatch(eventId);
      if (waiting) {
        if (!durable.pendingReport(eventId)) return;
        if (outcome instanceof Error) {
          logError("center rejected automated report awaiting reconciliation", outcome);
          return;
        }
        if (waiting.result?.status !== "waiting" || outcome.reportId !== waiting.result.reportId) {
          logError("center receipt does not match the automated report", new Error("report ID mismatch"));
          return;
        }
      }
      durable.settleReport(eventId);
      if (waiting) sendResult(waiting);
      for (const resolve of reportWaiters.get(eventId) ?? []) resolve(outcome);
    }

    const reporter = {
      async report(body: Report): Promise<Receipt> {
        if (body.kind === "session_brief" && !config.allowBrief) {
          throw new Error("session briefs are disabled on this device");
        }
        const eventId = durable.enqueueReport(body);
        return new Promise((resolve, reject) => {
          const waiters = reportWaiters.get(eventId) ?? new Set();
          const settle = (outcome: Receipt | Error) => {
            clearTimeout(timeout);
            waiters.delete(settle);
            if (!waiters.size) reportWaiters.delete(eventId);
            if (outcome instanceof Error) reject(outcome);
            else resolve(outcome);
          };
          const timeout = setTimeout(() => settle(new Error("report saved locally and awaiting center receipt")), 25_000);
          waiters.add(settle);
          reportWaiters.set(eventId, waiters);
          socket.send({ type: "report", eventId, body });
        });
      },
    };

    const CANCELLED_SUMMARY = "cancelled by user";

    // The journal write precedes the socket send, exactly like every other
    // result: after a crash between the two, replay() re-sends the same result.
    function finalizeCancelled(record: DispatchRecord): void {
      const result: Result = { dispatchId: record.dispatch.dispatchId, status: "cancelled", summary: CANCELLED_SUMMARY };
      durable.save({ ...record, result });
      record.result = result;
      sendResult(record);
    }

    const LEASE_EXPIRED_SUMMARY = "lease_expired: 未在租约期内收到续租确认，已在 Worker 端安全中止";

    // Progress kept while the socket is down; the oldest batches go first.
    const PROGRESS_BACKLOG_LIMIT = 50;
    // An in-turn question is given up (the plugin falls back to an end-of-turn
    // report) this long before the lease would expire.
    const QUESTION_LEASE_MARGIN_MS = 60_000;

    function createSupervision(dispatchId: string, controller: AbortController): DispatchSupervision {
      const startedAtMs = performance.now();
      const epoch = randomUUID();
      let leaseDeadlineMs = startedAtMs + defaultLeaseMs;
      let leaseTimer: ReturnType<typeof setTimeout> | undefined;
      let commentaryTimer: ReturnType<typeof setTimeout> | undefined;
      let toolsTimer: ReturnType<typeof setTimeout> | undefined;
      let activeTool: string | undefined;
      let steerHandler: ((message: string) => Promise<void>) | undefined;
      let steerChain: Promise<void> = Promise.resolve();
      let disposed = false;
      const seenSteers = new Set<string>();
      const pendingEntries: RunProgressEntry[] = [];
      const backlog: RunProgressBody[] = [];
      let droppedBatches = 0;
      const toolCounts = new Map<string, number>();
      const questions = new Map<string, {
        body: RunQuestionBody; settle(answer: NativeAnswer | null): void; timer?: ReturnType<typeof setTimeout>;
      }>();
      let seq = 0;
      const activity: RunActivity = {
        dispatchId, lastEvent: "starting", lastEventAt: new Date().toISOString(), eventCount: 0,
      };
      const leaseRemaining = () => Math.max(0, Math.round(leaseDeadlineMs - performance.now()));
      const armQuestionTimer = (questionId: string) => {
        const pending = questions.get(questionId);
        if (!pending) return;
        if (pending.timer) clearTimeout(pending.timer);
        pending.timer = setTimeout(() => pending.settle(null), Math.max(0, leaseRemaining() - QUESTION_LEASE_MARGIN_MS));
        pending.timer.unref();
      };
      const sendProgress = (body: RunProgressBody) => {
        if (socket.isReady()) {
          socket.send({ type: "run_progress", body });
          return;
        }
        backlog.push(body);
        while (backlog.length > PROGRESS_BACKLOG_LIMIT) {
          backlog.shift();
          droppedBatches++;
        }
      };
      const entry: DispatchSupervision = {
        activity,
        leaseExpired: false,
        onActivity(kind) {
          activity.lastEvent = kind;
          activity.lastEventAt = new Date().toISOString();
          activity.eventCount++;
        },
        onActiveTool(toolName) {
          const clean = toolName ? sanitizeSecrets(toolName).trim().slice(0, 128) : "";
          activeTool = clean || undefined;
        },
        onProgress(item) {
          if (disposed) return;
          if (item.kind === "tools") {
            const label = sanitizeSecrets(item.text).trim().slice(0, 128);
            if (!label) return;
            toolCounts.set(label, (toolCounts.get(label) ?? 0) + (item.count ?? 1));
            if (!toolsTimer) {
              toolsTimer = setTimeout(() => { toolsTimer = undefined; entry.flushProgress(); }, 20_000);
              toolsTimer.unref();
            }
            return;
          }
          const clean = sanitizeSecrets(item.text).trim().slice(0, 2000);
          if (!clean) return;
          pendingEntries.push({ kind: item.kind, text: clean, at: new Date().toISOString() });
          if (pendingEntries.length >= 5) {
            entry.flushProgress();
          } else if (!commentaryTimer) {
            commentaryTimer = setTimeout(() => { commentaryTimer = undefined; entry.flushProgress(); }, 3_000);
            commentaryTimer.unref();
          }
        },
        setSteerHandler(handler) {
          steerHandler = handler;
        },
        // The Worker's own lease length always applies; the center only says "renew".
        renewLease() {
          if (disposed) return;
          leaseDeadlineMs = performance.now() + defaultLeaseMs;
          if (leaseTimer) clearTimeout(leaseTimer);
          leaseTimer = setTimeout(() => {
            entry.leaseExpired = true;
            controller.abort();
          }, defaultLeaseMs);
          leaseTimer.unref();
          for (const questionId of questions.keys()) armQuestionTimer(questionId);
        },
        handleSteer(steerId, message) {
          if (disposed || seenSteers.has(steerId)) return;
          seenSteers.add(steerId);
          entry.renewLease();
          entry.onProgress({ kind: "status", text: `收到 Watcher 纠偏指令：${message.slice(0, 200)}` });
          steerChain = steerChain.then(async () => {
            if (!steerHandler) throw new Error("该执行端不支持运行中纠偏");
            await steerHandler(message);
          }).catch(err => {
            logError(`worker steer ${dispatchId}`, err);
            entry.onProgress({ kind: "status", text: `纠偏指令执行失败：${errorMessage(err).slice(0, 200)}` });
          });
        },
        askCenter(question) {
          if (disposed || controller.signal.aborted || !socket.isReady() ||
              leaseRemaining() <= QUESTION_LEASE_MARGIN_MS) return Promise.resolve(null);
          const text = sanitizeSecrets(question.text).trim().slice(0, 32_768);
          if (!text) return Promise.resolve(null);
          const options = question.options?.map(option => sanitizeSecrets(option).trim().slice(0, 512)).filter(Boolean).slice(0, 16);
          const body: RunQuestionBody = {
            dispatchId, questionId: randomUUID(), kind: question.kind, text, ...(options?.length && { options }),
          };
          return new Promise<NativeAnswer | null>(resolve => {
            const settle = (answer: NativeAnswer | null) => {
              const pending = questions.get(body.questionId);
              if (!pending) return;
              if (pending.timer) clearTimeout(pending.timer);
              questions.delete(body.questionId);
              resolve(answer);
            };
            questions.set(body.questionId, { body, settle });
            armQuestionTimer(body.questionId);
            socket.send({ type: "run_question", body });
            entry.onProgress({
              kind: "status",
              text: question.kind === "plan_approval" ? "执行端提交了计划，等待批准" : `执行端提问：${text.slice(0, 200)}`,
            });
          });
        },
        answerQuestion(questionId, answer) {
          const pending = questions.get(questionId);
          if (!pending) return;
          entry.renewLease();
          pending.settle(answer);
        },
        resync() {
          if (disposed || !socket.isReady()) return;
          if (droppedBatches > 0) {
            pendingEntries.unshift({
              kind: "status", text: `离线期间有 ${droppedBatches} 批进度超出缓存，已丢弃`, at: new Date().toISOString(),
            });
            droppedBatches = 0;
          }
          for (const body of backlog.splice(0)) socket.send({ type: "run_progress", body });
          entry.flushProgress();
          for (const pending of questions.values()) socket.send({ type: "run_question", body: pending.body });
        },
        snapshotActivity() {
          return {
            ...activity,
            ...(activeTool && { activeTool }),
            elapsedMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
            leaseRemainingMs: leaseRemaining(),
          };
        },
        flushProgress() {
          if (commentaryTimer) { clearTimeout(commentaryTimer); commentaryTimer = undefined; }
          if (toolsTimer) { clearTimeout(toolsTimer); toolsTimer = undefined; }
          if (toolCounts.size > 0) {
            let total = 0;
            const summary = [...toolCounts.entries()].map(([name, count]) => {
              total += count;
              return count > 1 ? `${name} ×${count}` : name;
            }).join("、");
            toolCounts.clear();
            if (summary) {
              pendingEntries.push({
                kind: "tools", text: summary.slice(0, 2000), count: total, at: new Date().toISOString(),
              });
            }
          }
          while (pendingEntries.length > 0) {
            const batch = pendingEntries.splice(0, 20);
            sendProgress({
              dispatchId,
              epoch,
              seq: seq++,
              entries: batch,
              ...(activeTool && { activeTool }),
              elapsedMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
              leaseRemainingMs: leaseRemaining(),
            });
          }
        },
        dispose() {
          disposed = true;
          if (leaseTimer) clearTimeout(leaseTimer);
          if (commentaryTimer) clearTimeout(commentaryTimer);
          if (toolsTimer) clearTimeout(toolsTimer);
          for (const pending of [...questions.values()]) pending.settle(null);
          supervisions.delete(dispatchId);
        },
      };
      entry.renewLease();
      supervisions.set(dispatchId, entry);
      return entry;
    }

    function saveBindingStatus(binding: BindingRecord | undefined, status: "completed" | "failed"): void {
      if (!binding) return;
      try {
        saveBinding(state, { ...binding, status });
      } catch (err) {
        logError(`saving binding ${binding.bindingId}`, err);
      }
    }

    function settleDispatchOutcome(
      record: DispatchRecord,
      binding: BindingRecord | undefined,
      outcome: PluginRunOutcome | null,
      err: unknown,
      leaseExpired: boolean,
    ): void {
      const dispatch = record.dispatch;
      if (shutdownController.signal.aborted && record.runtimeMeta?.detachedBg) {
        return;
      }
      if (cancelRequests.has(dispatch.dispatchId)) {
        delete record.needsReconcile;
        finalizeCancelled(record);
        saveBindingStatus(binding, "failed");
        return;
      }
      delete record.needsReconcile;
      let result: Result;
      let automatedReport: Report | undefined;
      if (leaseExpired) {
        result = { dispatchId: dispatch.dispatchId, status: "failed", summary: LEASE_EXPIRED_SUMMARY };
      } else if (err !== undefined) {
        logError(`worker dispatch ${dispatch.dispatchId}`, err);
        result = { dispatchId: dispatch.dispatchId, status: "failed", summary: capSummary(errorMessage(err)) };
      } else if (!outcome) {
        result = { dispatchId: dispatch.dispatchId, status: "failed", summary: "native runner returned no outcome" };
      } else if (outcome.report && binding) {
        const reportId = randomUUID();
        automatedReport = {
          bindingId: binding.bindingId, harnessSessionRef: binding.harnessSessionRef, reportId,
          kind: outcome.report.kind, body: { text: outcome.report.text },
        };
        result = { dispatchId: dispatch.dispatchId, status: "waiting", reportId, summary: outcome.report.text };
      } else {
        result = { dispatchId: dispatch.dispatchId, status: "completed", summary: capSummary(outcome.summary) };
      }
      if (automatedReport) record.waitingReportEventId = durable.saveAwaitingReport(record, result, automatedReport);
      else durable.save({ ...record, result });
      record.result = result;
      saveBindingStatus(binding, result.status === "failed" ? "failed" : "completed");
      sendResult(record);
    }

    async function execute(record: DispatchRecord, sourceBinding?: BindingRecord): Promise<void> {
      const dispatch = record.dispatch;
      let binding: BindingRecord | undefined;
      let outcome: PluginRunOutcome | null = null;
      let runErr: unknown;
      const controller = new AbortController();
      const supervision = createSupervision(dispatch.dispatchId, controller);
      let busyPlugin: string | undefined;
      cancelControllers.set(dispatch.dispatchId, controller);
      try {
        // A cancel that arrived while the dispatch waited in a session queue
        // short-circuits before any native side effect.
        if (cancelRequests.has(dispatch.dispatchId)) throw new Error(CANCELLED_SUMMARY);
        const { brief } = dispatch;
        const plugin = plugins.find(entry => entry.id === dispatch.pluginId);
        if (!plugin || !brief || !plugin.capabilities.includes(brief.operation) ||
            (brief.planFirst && !plugin.capabilities.includes("plan_first"))) {
          throw new Error("dispatch operation is unavailable on this Worker");
        }
        // A plugin with running work is never replaced or removed under it.
        busyPlugin = plugin.id;
        busy.set(plugin.id, (busy.get(plugin.id) ?? 0) + 1);
        const runWorkspace = brief.workspace
          ? validateWorkspace(brief.workspace)
          : (sourceBinding?.workspace ?? workspace);
        if (plugin.providerId && !contexts[plugins.indexOf(plugin)].some(c => c.path === runWorkspace)) {
          throw new Error("provider workspace is not authorized");
        }
        if (dispatch.resumeBindingId &&
            (!sourceBinding || sourceBinding.workspace !== runWorkspace || sourceBinding.status !== "completed" ||
             sourceBinding.pluginId !== plugin.id || sourceBinding.providerId !== plugin.providerId ||
             durable.hasUncertainSession(sourceBinding.harnessSessionRef, plugin.id))) {
          throw new Error("native session is unavailable for verified resume");
        }
        const nativeSessionId = sourceBinding?.harnessSessionRef ?? dispatch.nativeSessionId;
        if (dispatch.nativeSessionId) {
          const declared = contexts[plugins.indexOf(plugin)]?.some(context => context.path === runWorkspace && context.resumable);
          if (!brief.workspace || !declared || !plugin.capabilities.includes("resume") ||
              durable.hasUncertainSession(dispatch.nativeSessionId, plugin.id)) throw new Error("native session is unavailable for verified resume");
          const sessions = await plugin.sessions.list(runWorkspace);
          if (!sessions.some(session => session.sessionId === dispatch.nativeSessionId && session.resumable)) {
            throw new Error("selected native session is no longer resumable in this workspace");
          }
        }
        // Files the watcher attached are pulled and verified before anything
        // native runs: a failed delivery fails the dispatch without side effects.
        const delivered = await deliverAttachments(fetcher, dispatch, runWorkspace, controller.signal);
        if (cancelRequests.has(dispatch.dispatchId)) throw new Error(CANCELLED_SUMMARY);
        binding = newBinding(state, {
          taskId: dispatch.taskId, dispatchId: dispatch.dispatchId, goal: dispatch.goal, workspace: runWorkspace,
          pluginId: plugin.id, providerId: plugin.providerId, harnessSessionRef: nativeSessionId,
        });
        const reportCommand = buildReportCommand(binding.bindingId, config.stateDir);
        const { bindingId } = binding;
        // For a new session this ref is only a proposal: a harness that
        // assigns its own IDs (Codex / Claude --bg) reports the real one on start.
        const proposed = { dispatchId: dispatch.dispatchId, bindingId, harnessSessionRef: binding.harnessSessionRef };
        // The native runner has a side effect outside SQLite. Persist intention
        // before invoking it and require reconciliation after an ambiguous exit.
        durable.save({ ...record, intent: proposed });
        record.intent = proposed;
        let harnessSessionRef = binding.harnessSessionRef;
        const onNativeStarted = (nativeRef: string) => {
          if (record.started) return;
          if (!(plugin.providerId ? nativeSessionIdSchema : uuidSchema).safeParse(nativeRef).success ||
              (nativeSessionId && nativeRef !== nativeSessionId)) {
            throw new Error("native runner reported an unexpected session");
          }
          if (nativeRef !== binding!.harnessSessionRef) {
            binding = { ...binding!, harnessSessionRef: nativeRef };
            saveBinding(state, binding);
          }
          harnessSessionRef = nativeRef;
          const started = { ...proposed, harnessSessionRef: nativeRef };
          // The intent follows, so reconciliation guards the real session.
          durable.save({ ...record, intent: started, started });
          record.intent = started;
          record.started = started;
          supervision.onActivity("started");
          socket.send({ type: "started", body: started });
        };
        const onRuntimeMeta = (meta: Record<string, unknown>) => {
          record.runtimeMeta = { ...record.runtimeMeta, ...meta };
          durable.save(record);
        };
        outcome = await plugin.run(nativeSessionId ? "resume" : "start", {
          workspace: runWorkspace, taskId: dispatch.taskId, bindingId, harnessSessionRef, reportCommand,
          goal: goalWithAttachments(dispatch.goal, delivered), title: shortTaskTitle(dispatch.goal),
          brief, onNativeStarted, onActivity: supervision.onActivity,
          onProgress: supervision.onProgress, onActiveTool: supervision.onActiveTool,
          onRuntimeMeta, registerSteer: handler => supervision.setSteerHandler(handler),
          askCenter: question => supervision.askCenter(question),
          signal: controller.signal, detachSignal: shutdownController.signal,
        });
        if (!(shutdownController.signal.aborted && record.runtimeMeta?.detachedBg) && !record.started) {
          throw new Error("native runner returned without a verified session start");
        }
      } catch (err) {
        runErr = err;
      } finally {
        supervision.flushProgress();
        supervision.dispose();
        cancelControllers.delete(dispatch.dispatchId);
        if (busyPlugin) {
          const left = (busy.get(busyPlugin) ?? 1) - 1;
          if (left > 0) busy.set(busyPlugin, left);
          else busy.delete(busyPlugin);
        }
      }
      settleDispatchOutcome(record, binding, outcome, runErr, supervision.leaseExpired);
    }

    async function reconcile(record: DispatchRecord): Promise<void> {
      const dispatch = record.dispatch;
      const started = record.started;
      const runtimeMeta = record.runtimeMeta;
      const markUncertain = () => {
        delete record.needsReconcile;
        record.uncertain = true;
        durable.save(record);
        socket.send({ type: "uncertain", body: { dispatchId: dispatch.dispatchId } });
      };
      const plugin = plugins.find(entry => entry.id === dispatch.pluginId);
      const binding = started ? (loadBinding(state, started.bindingId) ?? undefined) : undefined;
      if (!plugin?.reattach || !started || !runtimeMeta || !dispatch.brief) {
        markUncertain();
        return;
      }
      const controller = new AbortController();
      const supervision = createSupervision(dispatch.dispatchId, controller);
      let busyPlugin: string | undefined;
      let outcome: PluginRunOutcome | null = null;
      let runErr: unknown;
      cancelControllers.set(dispatch.dispatchId, controller);
      if (cancelRequests.has(dispatch.dispatchId)) controller.abort();
      try {
        busyPlugin = plugin.id;
        busy.set(plugin.id, (busy.get(plugin.id) ?? 0) + 1);
        const runWorkspace = dispatch.brief.workspace
          ? validateWorkspace(dispatch.brief.workspace)
          : (binding?.workspace ?? workspace);
        const reportCommand = buildReportCommand(started.bindingId, config.stateDir);
        const onRuntimeMeta = (meta: Record<string, unknown>) => {
          record.runtimeMeta = { ...record.runtimeMeta, ...meta };
          durable.save(record);
        };
        outcome = await plugin.reattach({
          workspace: runWorkspace, taskId: dispatch.taskId, bindingId: started.bindingId,
          harnessSessionRef: started.harnessSessionRef, reportCommand, goal: dispatch.goal,
          title: shortTaskTitle(dispatch.goal), brief: dispatch.brief, runtimeMeta,
          onNativeStarted: () => {}, onActivity: supervision.onActivity,
          onProgress: supervision.onProgress, onActiveTool: supervision.onActiveTool,
          onRuntimeMeta, registerSteer: handler => supervision.setSteerHandler(handler),
          signal: controller.signal, detachSignal: shutdownController.signal,
        });
      } catch (err) {
        runErr = err;
      } finally {
        supervision.flushProgress();
        supervision.dispose();
        cancelControllers.delete(dispatch.dispatchId);
        if (busyPlugin) {
          const left = (busy.get(busyPlugin) ?? 1) - 1;
          if (left > 0) busy.set(busyPlugin, left);
          else busy.delete(busyPlugin);
        }
      }
      if (shutdownController.signal.aborted && record.runtimeMeta?.detachedBg) return;
      if (outcome === null && runErr === undefined && !cancelRequests.has(dispatch.dispatchId) && !supervision.leaseExpired) {
        markUncertain();
        return;
      }
      settleDispatchOutcome(record, binding, outcome, runErr, supervision.leaseExpired);
    }

    // Plugin management from the console, one request at a time. The Worker
    // downloads and verifies the package itself (plugin-install.ts); the
    // center only relays what the user confirmed. A changed plugin set is
    // announced by registering again.
    const busy = new Map<string, number>();
    let pluginOps: Promise<void> = Promise.resolve();

    function swapPlugin(id: string, next: LoadedPlugin | null): void {
      if (busy.has(id)) throw new Error(`plugin ${id} has running work; try again when it is done`);
      const index = plugins.findIndex(entry => entry.id === id);
      const previous = index === -1 ? undefined : plugins[index];
      if (next) {
        if (previous) plugins[index] = next;
        else { plugins.push(next); contexts.push(declare([])); }
      } else if (previous) {
        plugins.splice(index, 1);
        contexts.splice(index, 1);
      }
      alignProviders();
      contextOptions.authorizedWorkspaces.splice(0, contextOptions.authorizedWorkspaces.length, ...declaredWorkspaces());
      contextOptions.plugins.splice(0, contextOptions.plugins.length,
        ...plugins.map(plugin => ({
          id: plugin.id,
          sessions: plugin.sessions,
          ...(plugin.quota && { quota: () => plugin.quota!() }),
        })));
      registration.plugins = registeredPlugins();
      if (previous) void previous.close?.().catch(err => logError(`closing plugin ${id}`, err));
    }

    function checkIdle(id: string) {
      if (busy.has(id) || plugins.some(p => p.providerId === id && busy.has(p.id))) {
        throw new Error("plugin " + id + " has running work");
      }
    }

    function replaceProvider(id: string, next?: LoadedProvider, children: LoadedPlugin[] = []) {
      checkIdle(id);
      const index = providers.findIndex(p => p.id === id);
      if (index >= 0) providers.splice(index, 1);
      for (const child of plugins.filter(p => p.providerId === id)) swapPlugin(child.id, null);
      if (next) providers.push(next);
      for (const child of children) swapPlugin(child.id, child);
      registration.runtime = runtime();
    }

    async function restoreChildren(provider: LoadedProvider) {
      const occupied = new Set(plugins.filter(p => p.providerId !== provider.id).map(p => p.id));
      for (const p of providers) occupied.add(p.id);
      return provider.restore(occupied);
    }

    async function selectAgent(providerId: string, id: string | undefined, enabled: boolean): Promise<PluginResultBody> {
      const provider = providers.find(p => p.id === providerId);
      if (!provider) throw new Error("unknown provider");
      if (id === undefined) {
        if (provider.disabled === !enabled) return { ok: true, pluginId: providerId, unchanged: true };
        checkIdle(providerId);
        provider.setDisabled(!enabled);
        const children = enabled ? await restoreChildren(provider) : [];
        await Promise.all(children.map(discoverAndRemember));
        replaceProvider(providerId, provider, children);
        return { ok: true, pluginId: providerId };
      }
      if (provider.disabled) throw new Error("provider is disabled");
      const current = plugins.find(p => p.id === id);
      if (providers.some(p => p.id === id) || (current && current.providerId !== providerId)) {
        throw new Error("unknown provider or harness already managed by another plugin");
      }
      if (current && enabled) return { ok: true, pluginId: id, unchanged: true };
      if (enabled && !current && plugins.length >= 32) throw new Error("worker plugin limit reached");
      const next = enabled ? await provider.open(id) : null;
      if (next) await discoverAndRemember(next);
      checkIdle(id);
      provider.select(id, enabled);
      swapPlugin(id, next);
      registration.runtime = runtime();
      return { ok: true, pluginId: id };
    }

    async function installFromConsole(name: string, version: string | undefined): Promise<PluginResultBody> {
      const resolved = resolvePluginRegistry(config);
      const headers = resolved.useCenterAuth
        ? { authorization: `Bearer ${config.workerToken}`, [WORKER_SOCKET_ID_HEADER]: config.workerId }
        : undefined;
      const record = await installPlugin({ name, ...(version && { version }) }, {
        stateDir: config.stateDir,
        registry: resolved.url,
        allowThirdParty: true,
        beforeInstall(id) {
          checkIdle(id);
          if (plugins.some(p => p.id === id && p.providerId)) {
            throw new Error("disconnect the provider agent before switching drivers");
          }
        },
        ...(headers && { headers }),
        ...((typeof __SUPERAGENT_DEV_BUILD__ === "undefined" ? isDevBuild() : __SUPERAGENT_DEV_BUILD__) && resolved.allowDevUnverified && { allowDevUnverified: true }),
      });
      const current = plugins.find(entry => entry.id === record.id) ?? providers.find(p => p.id === record.id);
      if (current && "providerId" in current && current.providerId) throw new Error("disconnect the provider agent before switching drivers");
      if (current?.source.kind === "local") {
        throw new Error(`${record.package} was installed, but the local plugin ${record.id} from SUPERAGENT_PLUGIN_PATHS takes precedence`);
      }
      if (record.unchanged && current && current.source.version === record.version) {
        return { ok: true, pluginId: record.id, source: record.source, unchanged: true, ...(record.heldBack && { heldBack: record.heldBack }) };
      }
      checkIdle(record.id);
      const loaded = await loadInstalled(config, record);
      if (loaded instanceof LoadedProvider) {
        if (current && !(current instanceof LoadedProvider)) throw new Error("cannot replace a harness with a provider");
        const children = await restoreChildren(loaded);
        await Promise.all(children.map(discoverAndRemember));
        replaceProvider(loaded.id, loaded, children);
        return { ok: true, pluginId: record.id, source: record.source, ...(record.heldBack && { heldBack: record.heldBack }) };
      }
      if (current instanceof LoadedProvider) throw new Error("cannot replace a provider with a harness");
      swapPlugin(record.id, loaded);
      warnMissingHarness(loaded);
      // Discover the new plugin's projects right away.
      const index = plugins.indexOf(loaded);
      contexts[index].splice(0, contexts[index].length, ...declare(await discoverAndRemember(loaded)));
      alignProviders();
      registration.plugins = registeredPlugins();
      contextOptions.authorizedWorkspaces.splice(0, contextOptions.authorizedWorkspaces.length, ...declaredWorkspaces());
      process.stdout.write(`worker: installed plugin ${record.id} (${describeSource(loaded)})\n`);
      return { ok: true, pluginId: record.id, source: record.source, unchanged: false, ...(record.heldBack && { heldBack: record.heldBack }) };
    }

    function setRegistryFromConsole(source: PluginRegistryChoice): PluginResultBody {
      writePluginRegistryPreference(config.stateDir, source);
      registration.runtime = runtime();
      process.stdout.write(`worker: plugin registry set to ${source}\n`);
      return { ok: true, registry: source };
    }

    function uninstallFromConsole(pluginId: string): PluginResultBody {
      const current = plugins.find(entry => entry.id === pluginId) ?? providers.find(p => p.id === pluginId);
      if (current && "providerId" in current && current.providerId) throw new Error("manage this harness through its provider");
      if (current?.source.kind === "local") throw new Error(`plugin ${pluginId} is a local plugin; remove it from SUPERAGENT_PLUGIN_PATHS`);
      checkIdle(pluginId);
      uninstallPlugin(config.stateDir, pluginId);
      if (current instanceof LoadedProvider) replaceProvider(pluginId);
      else swapPlugin(pluginId, null);
      contextOptions.authorizedWorkspaces.splice(0, contextOptions.authorizedWorkspaces.length, ...declaredWorkspaces());
      process.stdout.write(`worker: uninstalled plugin ${pluginId}\n`);
      return { ok: true, pluginId };
    }

    function managePlugin(requestId: string, operation: () => Promise<PluginResultBody> | PluginResultBody): void {
      pluginOps = pluginOps.then(async () => {
        let body: PluginResultBody;
        try {
          body = await operation();
        } catch (err) {
          logError("plugin management", err);
          body = { ok: false, error: sanitizeSecrets(errorMessage(err)).slice(0, 2048) };
        }
        socket.send({ type: "plugin_result", requestId, body });
        if (body.ok && !body.unchanged) socket.reregister();
      });
    }

    // Install the center's release, answer, then stop and restart. Refused
    // while dispatches run so no harness process is cut off.
    function updateSelf(requestId: string, release: WorkerRelease): void {
      pluginOps = pluginOps.then(async () => {
        let ok = false;
        try {
          if (stopped) throw new Error("worker is stopping");
          if (active.size > 0) throw new Error(`worker is running ${active.size} dispatch(es); update when it is idle`);
          await applyWorkerUpdate({ centerUrl: config.centerUrl, workerId: config.workerId, workerToken: config.workerToken }, release);
          if (active.size > 0) throw new Error("a dispatch started during the update; restart the worker when it is idle");
          ok = true;
        } catch (err) {
          logError("worker update", err);
          socket.send({ type: "worker_update_result", requestId, body: { ok: false, error: sanitizeSecrets(errorMessage(err)).slice(0, 2048) } });
          return;
        }
        process.stdout.write(`worker: updated to ${release.version}; restarting\n`);
        socket.send({ type: "worker_update_result", requestId, body: { ok } });
        restartRequested = true;
        // Give the answer a moment to leave the socket before closing it.
        setTimeout(() => stop?.(), 500).unref();
      });
    }

    function resumeSource(bindingId?: string): BindingRecord | null {
      if (!bindingId) return null;
      try {
        return loadBinding(state, bindingId);
      } catch (err) {
        logError(`loading resume binding ${bindingId}`, err);
        return null;
      }
    }

    function queueReconcile(record: DispatchRecord): void {
      const { dispatch } = record;
      if (stopped || !record.needsReconcile || record.result || record.uncertain || active.has(dispatch.dispatchId)) return;
      const key = record.started?.harnessSessionRef ?? dispatch.dispatchId;
      const previous = sessionQueues.get(key);
      const pending = (previous ?? Promise.resolve()).then(() => {
        if (stopped) return;
        return reconcile(record);
      }).catch(err => logError(`worker reconcile ${dispatch.dispatchId}`, err)).finally(() => {
        active.delete(dispatch.dispatchId);
        if (sessionQueues.get(key) === pending) sessionQueues.delete(key);
      });
      active.set(dispatch.dispatchId, pending);
      sessionQueues.set(key, pending);
    }

    function queue(record: DispatchRecord): void {
      const { dispatch } = record;
      if (stopped || record.intent || record.result || record.uncertain || record.needsReconcile || active.has(dispatch.dispatchId)) return;
      const source = resumeSource(dispatch.resumeBindingId);
      const key = JSON.stringify([dispatch.pluginId, source?.harnessSessionRef ?? dispatch.nativeSessionId ?? dispatch.dispatchId]);
      const previous = sessionQueues.get(key) ?? (source ? active.get(source.dispatchId) : undefined);
      const pending = (previous ?? Promise.resolve()).then(() => {
        if (stopped) return;
        const currentSource = source && resumeSource(source.bindingId);
        return execute(record, currentSource ?? undefined);
      }).catch(err => logError(`worker dispatch journal ${dispatch.dispatchId}`, err)).finally(() => {
        active.delete(dispatch.dispatchId);
        if (sessionQueues.get(key) === pending) sessionQueues.delete(key);
      });
      active.set(dispatch.dispatchId, pending);
      sessionQueues.set(key, pending);
    }

    function receive(message: CenterMessage): void {
      switch (message.type) {
        case "registered":
          process.stdout.write(`worker: registered as ${config.workerId}\n`);
          for (const supervision of supervisions.values()) supervision.resync();
          for (const record of durable.unsettled()) {
            replay(record);
            if (record.needsReconcile) queueReconcile(record);
            else queue(record);
          }
          for (const report of durable.pendingReports()) {
            if (!durable.waitingDispatch(report.eventId)) socket.send({ type: "report", ...report });
          }
          break;
        case "session_sync_config":
          setPeriodicSync(message.enabled);
          break;
        case "dispatch": {
          const dispatch = message.body;
          let record = durable.get(dispatch.dispatchId);
          if (!record && !message.replay && durable.accept(dispatch)) record = { dispatch };
          if (!record || !isDeepStrictEqual(record.dispatch, dispatch)) {
            socket.send({ type: "uncertain", body: { dispatchId: dispatch.dispatchId } });
            break;
          }
          replay(record);
          queue(record);
          break;
        }
        case "context_query":
          dispatchContextQuery(message.requestId, message.query, contextOptions,
            body => socket.send({ type: "context_result", requestId: message.requestId, body }));
          break;
        case "sync_sessions":
          sendDigest(message.requestId);
          break;
        case "provider_set":
          managePlugin(message.requestId, () => selectAgent(message.providerId, message.agentId, message.enabled));
          break;
        case "plugin_install":
          managePlugin(message.requestId, () => installFromConsole(message.package, message.version));
          break;
        case "plugin_uninstall":
          managePlugin(message.requestId, () => uninstallFromConsole(message.pluginId));
          break;
        case "plugin_registry_set":
          managePlugin(message.requestId, () => setRegistryFromConsole(message.source));
          break;
        case "worker_update":
          updateSelf(message.requestId, message.release);
          break;
        case "file_read":
          void tunnelHandler.handleFileRead(message);
          break;
        case "file_abort":
          tunnelHandler.handleFileAbort(message.requestId);
          break;
        case "attachment_head":
        case "attachment_chunk":
        case "attachment_end":
        case "attachment_error":
          fetcher.handle(message);
          break;
        case "fs_list":
          void tunnelHandler.handleFsList(message);
          break;
        case "proxy_req":
          void tunnelHandler.handleProxyReq(message).catch(error => {
            tunnelHandler.handleProxyAbort(message.requestId);
            socket.send({ type: "proxy_res_error", requestId: message.requestId, status: 502, message: errorMessage(error) });
          });
          break;
        case "proxy_req_chunk":
          tunnelHandler.handleProxyReqChunk(message.requestId, message.data);
          break;
        case "proxy_req_end":
          tunnelHandler.handleProxyReqEnd(message.requestId);
          break;
        case "proxy_abort":
          tunnelHandler.handleProxyAbort(message.requestId);
          break;
        case "proxy_ws_open":
          void tunnelHandler.handleProxyWsOpen(message).catch(error => {
            tunnelHandler.handleProxyWsClose({ type: "proxy_ws_close", requestId: message.requestId });
            socket.send({ type: "proxy_ws_error", requestId: message.requestId, status: 502, message: errorMessage(error) });
          });
          break;
        case "proxy_ws_msg":
          tunnelHandler.handleProxyWsMsg(message);
          break;
        case "proxy_ws_close":
          tunnelHandler.handleProxyWsClose(message);
          break;
        case "cancel": {
          const { dispatchId } = message;
          cancelRequests.add(dispatchId);
          const record = durable.get(dispatchId);
          if (!record) {
            // The center only pushes cancels for dispatches it believes this
            // worker owns; a missing journal entry means the uncertainty
            // protocol owns the reconciliation.
            socket.send({ type: "uncertain", body: { dispatchId } });
            break;
          }
          if (record.result) break; // already terminal: the replayed result is the receipt
          if (record.uncertain || (!record.started && record.intent)) {
            // Cancellation must not fake a safe outcome for an execution whose
            // native side effects nobody verified: intent without a verified
            // start means the runner may have launched, and uncertain means a
            // crash cut off observation (even after "started", a crash before
            // completion leaves execution uncertain). "cancelled by user" would
            // be a fabricated receipt, so answer with the uncertainty itself and
            // keep the record for reconciliation.
            socket.send({ type: "uncertain", body: { dispatchId } });
            break;
          }
          const controller = cancelControllers.get(dispatchId);
          if (controller) {
            // In-flight execution: abort the native process. execute() records
            // and sends the cancelled result once the plugin call returns,
            // even with a plugin that does not yet honor the signal.
            controller.abort();
          } else if (!active.has(dispatchId)) {
            // Not executing anywhere (never queued, or queue entry already
            // dropped): settle the cancellation immediately.
            finalizeCancelled(record);
          }
          // Queued-but-not-started dispatches are caught by the cancelRequests
          // check at the top of execute() when their turn comes.
          break;
        }
        case "lease_renew":
          supervisions.get(message.dispatchId)?.renewLease();
          break;
        case "steer":
          supervisions.get(message.dispatchId)?.handleSteer(message.steerId, message.message);
          break;
        case "question_answer":
          supervisions.get(message.dispatchId)?.answerQuestion(message.questionId, {
            text: message.text, ...(message.approved !== undefined && { approved: message.approved }),
          });
          break;
        case "settled":
          durable.settle(message.dispatchId);
          cancelRequests.delete(message.dispatchId);
          break;
        case "report_receipt":
          completeReport(message.eventId, message.body);
          break;
        case "error":
          if (message.eventId) completeReport(message.eventId, new Error(message.message));
          else logError("worker socket event rejected", new Error(message.message));
          break;
      }
    }

    for (const record of listBindings(state)) {
      const result = durable.get(record.dispatchId)?.result;
      const status = result && (result.status === "failed" || result.status === "cancelled" ? "failed" : "completed");
      if (status && record.status !== status) saveBinding(state, { ...record, status });
    }
    reportServer = await serveReportSocket(state, reporter);
    socket.connect();
    await new Promise<void>(resolve => {
      const shutdown = () => {
        stopped = true;
        shutdownController.abort();
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        resolve();
      };
      stop = shutdown;
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    await Promise.all([...active.values()]);
    return 0;
  } finally {
    if (digestTimer) clearInterval(digestTimer);
    client?.close();
    tunnels?.closeAll();
    attachments?.closeAll();
    await Promise.all(workerPlugins.map(plugin => plugin.close?.().catch(() => {})));
    for (const waiters of reportWaiters.values()) {
      for (const resolve of waiters) resolve(new Error("worker is stopping"));
    }
    await reportServer?.close();
    journal?.close();
    await lock.close();
  }
}

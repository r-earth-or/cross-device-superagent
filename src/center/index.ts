import { matchesSecret } from "../shared/auth.js";
import { logError } from "../shared/diagnostics.js";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { CenterStore } from "./store.js";
import { attachConsoleEvents, registerPreUpgradeHandler } from "./console-events.js";
import { attachWorkerSockets } from "./worker-ws.js";
import { createPiBridge, type PiBridge } from "./pi.js";
import { WEB_CSRF_HEADER, WebAuth } from "./web-auth.js";
import { createWebHandler } from "./web.js";
import { HttpBodyError, json } from "./http-helpers.js";
import { bearer, loadOrCreateCliToken, workerCredentials } from "./auth-config.js";
import { handleConsoleRoute } from "./routes/console.js";
import { openUpload } from "./uploads.js";
import { handleCatalogRoute, type SessionListEntry } from "./routes/catalog.js";
import { handleFileRoute } from "./routes/files.js";
import { handleProxyRoute } from "./routes/proxy.js";
import { createPortForwardPool } from "./port-pool.js";
import { handleTaskDetail, handleTaskRoutes } from "./routes/tasks.js";
import { DeviceRegistry } from "./devices.js";
import { ProjectSummaryBuilder, type SummaryAgentInput } from "./project-summary.js";
import { DreamManager } from "./dream.js";
import { OutputRegistry, createOutputPresenceFilter } from "./outputs.js";
import { handleDreamRoute } from "./routes/dream.js";
import { ModelAccessStore } from "./models.js";
import { handleModelsRoute } from "./routes/models.js";
import { SessionIndex, SessionSync, declaredWorkspaces } from "./sessions.js";
import { defaultReleaseDir, handleDeviceConsoleRoute, handleInstallRoute, type DeviceRouteContext } from "./routes/devices.js";
import { readWorkerRelease, sendWorkerRelease } from "./worker-release.js";
import { WorkerUpdates } from "./worker-updates.js";
import { WORKER_RELEASE_PATH, WORKER_SOCKET_ID_HEADER } from "../protocol/worker-ws.js";
import { DEV_BUILD } from "../shared/build-mode.js";

/** How long one project's summary agent may run. */
const SUMMARY_AGENT_TIMEOUT_MS = 6 * 60 * 1000;

export interface CenterHandle {
  server: Server;
  store: CenterStore;
  pi: PiBridge;
  sessions: SessionSync;
  dream: DreamManager;
  models: ModelAccessStore;
  port: number;
  host: string;
  close(): Promise<void>;
}

export async function startCenter(options?: {
  host?: string;
  port?: number;
  stateDir?: string;
  sessionFactory?: import("./watcher.js").SessionFactory;
  /** Center → Worker context_query deadline (tests shorten it). */
  contextQueryTimeoutMs?: number;
  /** Web password-attempt throttling (tests shorten the window). */
  webRateLimit?: { windowMs?: number; maxAttempts?: number };
  /** Optional extra TLS listener sharing every route and WebSocket. */
  tls?: { host: string; port: number; key: string; cert: string };
  /** How long "sync now" waits for the worker's digest before fetching directly (tests shorten it). */
  sessionSyncReplyMs?: number;
  /** Test hook: runs the project summary agent (defaults to an isolated Pi session with the project tools). */
  summaryAgent?: (input: SummaryAgentInput) => Promise<string | undefined>;
  /** Older test hook: a plain model call standing in for the summary agent. */
  indexModel?: (systemPrompt: string, text: string) => Promise<string>;
  /** Override dynamic port-forward range (tests set { portStart: 0, useEphemeral: true }). */
  proxyPorts?: { portStart?: number; portEnd?: number; useEphemeral?: boolean; idleMs?: number; previewDomain?: string };
  /** Test hooks for deterministic Dream scheduling and timeouts. */
  dream?: { checkIntervalMs?: number; runTimeoutMs?: number; autoLoop?: boolean; now?: () => number };
  /** Test hook: custom fetch implementation for remote model probe/test endpoints. */
  modelFetch?: typeof fetch;
  /** Test hook: override the 5-minute periodic watcher check interval. */
  watcherCheckIntervalMs?: number;
  /** Test hook: override directories served by the dev-only plugin registry. */
  devPluginDirs?: string[];
}): Promise<CenterHandle> {
  const host = options?.host ?? process.env.SUPERAGENT_HOST ?? "127.0.0.1";
  const port = options?.port ?? Number(process.env.SUPERAGENT_PORT ?? 8787);
  const stateDir = path.resolve(
    options?.stateDir ?? process.env.SUPERAGENT_STATE_DIR ?? path.join(os.homedir(), ".superagent-center"),
  );

  const cliToken = process.env.SUPERAGENT_CLI_TOKEN || loadOrCreateCliToken(stateDir);
  const credentials = workerCredentials(cliToken);
  const store = new CenterStore(stateDir);
  const devices = new DeviceRegistry(store);
  const sessionIndex = new SessionIndex(store);
  // The center database persists the workbench password hash and web sessions.
  const webAuth = new WebAuth(store, stateDir, undefined, options?.webRateLimit);
  const webHandler = createWebHandler(webAuth);
  // Console endpoints accept the CLI token or a valid web session token so the
  // browser workbench can reuse /console/* without ever holding the CLI token.
  const consoleAuthorized = (token: string | null) => matchesSecret(token, cliToken) || webAuth.authorize(token);
  // Extra checks for already-authorized console requests that use a web
  // session rather than the CLI token: state-changing calls must carry the
  // CSRF header, and nothing is served until the initial password is changed.
  const webConsoleDenied = (req: IncomingMessage): string | null => {
    if (matchesSecret(bearer(req), cliToken)) return null;
    if (webAuth.initialPasswordPending) return "password change required";
    if ((req.method ?? "GET") !== "GET" && req.headers[WEB_CSRF_HEADER] !== "1") return "missing web request header";
    return null;
  };
  let hub: ReturnType<typeof attachWorkerSockets>;
  let consoleEvents: ReturnType<typeof attachConsoleEvents>;
  let portPool: ReturnType<typeof createPortForwardPool>;
  const tlsConfig = options?.tls ?? tlsFromEnv();
  const refreshConsole = () => consoleEvents?.invalidate();
  const workspaceDir = path.resolve(process.env.SUPERAGENT_WORKSPACE_DIR || path.join(stateDir, "workspace"));
  const models = new ModelAccessStore(store);
  const outputs = new OutputRegistry(store, workspaceDir, refreshConsole);
  const outputPresence = createOutputPresenceFilter({
    workspaceDir,
    workerOnline: workerId => hub.online(workerId),
    listFiles: (workerId, dirPath) => hub.listFiles(workerId, dirPath),
  });
  let dreamMemoryReader: () => string | null = () => null;
  const pi = createPiBridge(store, {
    stateDir, cwd: process.cwd(), workspaceDir, onDispatch: id => hub.notify(id),
    onCancel: (workerId, dispatchId) => hub.notifyCancel(workerId, dispatchId),
    onLeaseRenew: (workerId, dispatchId) => hub.notifyLeaseRenew(workerId, dispatchId),
    onSteer: (workerId, dispatchId, steerId, message) => hub.notifySteer(workerId, dispatchId, steerId, message),
    onQuestionAnswer: (workerId, dispatchId, questionId, text, approved) =>
      hub.notifyQuestionAnswer(workerId, dispatchId, questionId, text, approved),
    watcherCheckIntervalMs: options?.watcherCheckIntervalMs,
    onVisibleChange: refreshConsole,
    onAssistantDraft: draft => consoleEvents?.assistantDraft(draft),
    outputTool: outputs.tool(),
    sessionFactory: options?.sessionFactory,
    devices,
    sessionIndex,
    queryContext: (workerId, query) => hub.queryContext(workerId, query),
    models,
    dreamMemory: () => dreamMemoryReader(),
  });
  const readWorkerFile = async (workerId: string, filePath: string, maxBytes: number) => {
    const opened = await hub.openFileStream(workerId, filePath, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of opened.stream) {
      chunks.push(chunk as Buffer);
      total += (chunk as Buffer).length;
      if (total >= maxBytes) break;
    }
    if (total >= maxBytes) opened.abort();
    return { text: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8"), size: opened.head.size, truncated: opened.head.size > maxBytes };
  };
  let summaryBuilder: ProjectSummaryBuilder | undefined;
  const dream = new DreamManager({
    store,
    devices,
    sessionIndex,
    pi,
    workspaceDir,
    stateDir,
    queryContext: (workerId, query) => hub.queryContext(workerId, query),
    listFiles: (workerId, dirPath, query) => hub.listFiles(workerId, dirPath, query),
    readFile: readWorkerFile,
    summaryBusy: (workerId, workspace) => summaryBuilder?.busy(workerId, workspace) ?? false,
    workerOnline: workerId => hub?.online(workerId) ?? false,
    ...options?.dream,
  });
  dreamMemoryReader = () => dream.readMemoryForPrompt();

  // Project summaries: an isolated agent explores one project through the
  // worker (files, docs, every harness's sessions) and submits its summary.
  devices.failInterruptedBuilds();
  const summarySessionDir = path.join(stateDir, "summary-sessions");
  const runSummaryAgent = async (input: SummaryAgentInput): Promise<string | undefined> => {
    // Same isolated session kind as dreaming: only the tools passed in, no shell.
    const session = await pi.createIsolatedSession({ role: "dream", systemPrompt: input.systemPrompt, sessionDir: summarySessionDir, extraTools: input.tools });
    if (!session) throw new Error("the Pi runtime is unavailable");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.prompt(input.kickoff),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void session.abort?.().catch(() => undefined);
            reject(new Error("the summary agent timed out"));
          }, SUMMARY_AGENT_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      return session.getLastAssistantText?.();
    } catch (error) {
      // A summary submitted before the timeout still counts.
      if (input.finished()) return undefined;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      session.dispose();
    }
  };
  const indexModel = options?.indexModel;
  summaryBuilder = new ProjectSummaryBuilder({
    store, devices, onChange: refreshConsole,
    queryContext: (workerId, query) => hub.queryContext(workerId, query),
    listFiles: (workerId, dirPath, query) => hub.listFiles(workerId, dirPath, query),
    readFile: readWorkerFile,
    runAgent: options?.summaryAgent
      ?? (indexModel ? input => indexModel(input.systemPrompt, input.kickoff) : runSummaryAgent),
  });
  /** Queue summaries (all declared projects by default); offline devices queue nothing. */
  const requestSummaries = (workerId: string, workspaces?: string[]): string[] => {
    if (!store.getWorker(workerId) || !hub?.online(workerId)) return [];
    const eligible = declaredWorkspaces(store, workerId);
    return summaryBuilder.request(workerId, workspaces ? workspaces.filter(path => eligible.includes(path)) : eligible);
  };
  const releaseDir = path.resolve(process.env.SUPERAGENT_RELEASE_DIR || defaultReleaseDir());
  const workerUpdates = new WorkerUpdates({ store, releaseDir });
  const deviceRoutes: DeviceRouteContext = {
    store, devices, refreshConsole, requestSummaries, sessionIndex, releaseDir, workerUpdates,
    summaryBusy: (workerId, workspace) => summaryBuilder.busy(workerId, workspace),
    sessionSync: () => sessionSync,
    updateWorker: (workerId, release) => hub.updateWorker(workerId, release),
    isStaticWorker: workerId => credentials.has(workerId),
    disconnectWorker: workerId => hub.disconnect(workerId),
    onWorkerDeleted: workerId => {
      for (const key of sessionListCache.keys()) {
        if (key.startsWith(`${workerId}\0`)) sessionListCache.delete(key);
      }
    },
  };
  const authorizeWorker = (id: string, token: string) => credentials.has(id)
    ? matchesSecret(token, credentials.get(id)!)
    : devices.verifyToken(id, token);

  let handleDevPluginRegistry: ((req: IncomingMessage, res: ServerResponse, method: string, segments: string[]) => Promise<boolean>) | null = null;
  if (DEV_BUILD) {
    const modPath = "./dev-plugin-registry.js";
    const mod = await import(modPath) as typeof import("./dev-plugin-registry.js");
    handleDevPluginRegistry = mod.createDevPluginRegistryHandler({
      authorizeWorker,
      pluginDirs: options?.devPluginDirs,
    });
  }

  const sessionListCache = new Map<string, SessionListEntry>();
  const sessionSync = new SessionSync({
    index: sessionIndex,
    store,
    queryContext: (workerId, query) => hub.queryContext(workerId, query),
    devices,
    requestDigest: (workerId, requestId) => hub.requestSessionSync(workerId, requestId),
    pushConfig: (workerId, enabled) => { hub.pushSessionSyncConfig(workerId, enabled); },
    requestSummaries,
    onChange: refreshConsole,
    replyTimeoutMs: options?.sessionSyncReplyMs,
  });

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    void route(req, res).catch(err => {
      // Only typed client-facing body errors are surfaced with their status
      // and message. Everything else stays behind the generic sanitized 500:
      // internal error text can carry provider details or paths.
      if (err instanceof HttpBodyError) {
        if (!res.headersSent) {
          json(res, err.status, { error: err.message });
        } else {
          res.end();
        }
        return;
      }
      logError("center request", err);
      if (!res.headersSent) {
        json(res, 500, { error: "internal error" });
      } else {
        res.end();
      }
    });
  };
  const server = createServer(handle);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (portPool?.handleSubdomainRequest(req, res)) return;
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      return json(res, 400, { error: "invalid request url" });
    }
    const method = req.method ?? "GET";
    const segments = url.pathname.split("/").filter(Boolean);

    // The "/" shells, /web/static assets and /web/<action> auth endpoints are
    // handled by the web module.
    if (await webHandler(req, res, url)) return;
    if (await handleInstallRoute(deviceRoutes, req, res, method, segments, url)) return;
    // The release a Worker downloads when the center asks it to update.
    if (method === "GET" && url.pathname === WORKER_RELEASE_PATH) {
      const workerId = req.headers[WORKER_SOCKET_ID_HEADER];
      const token = bearer(req);
      if (typeof workerId !== "string" || !token || !authorizeWorker(workerId, token)) {
        return json(res, 401, { error: "unauthorized" });
      }
      const release = readWorkerRelease(releaseDir);
      if (!release) return json(res, 404, { error: "no Worker release" });
      return sendWorkerRelease(res, release);
    }
    if (handleDevPluginRegistry && await handleDevPluginRegistry(req, res, method, segments)) return;

    if (segments[0] === "console") {
      // Console auth accepts the CLI token or a valid web session token
      // (bearer header or session cookie).
      if (!consoleAuthorized(bearer(req) ?? WebAuth.tokenFromRequest(req))) {
        return json(res, 401, { error: "unauthorized" });
      }
      const webDenied = webConsoleDenied(req);
      if (webDenied) return json(res, 403, { error: webDenied });

      if (await handleFileRoute({
        workspaceDir,
        openFileStream: (workerId, filePath, maxBytes) => hub.openFileStream(workerId, filePath, maxBytes),
        listFiles: (workerId, dirPath, query) => hub.listFiles(workerId, dirPath, query),
        workerRoots: workerId => store.getWorker(workerId) ? declaredWorkspaces(store, workerId) : null,
        onFileNotFound: (workerId, filePath) => { outputPresence.markMissing(workerId, filePath); refreshConsole(); },
      }, req, res, method, segments, url)) return;
      if (await handleProxyRoute({
        portPool,
        bearerToken: bearer,
      }, req, res, method, segments)) return;

      // GET /console/tasks/:id — same body for console clients (CLI token or
      // web session) as the bare CLI task detail below.
      const consoleTaskDetail = method === "GET" && segments.length === 3 && segments[1] === "tasks";
      if (consoleTaskDetail) {
        handleTaskDetail({ store, pi }, res, segments[2]);
        return;
      }
      if (method === "POST" && segments.length === 2 && segments[1] === "messages") dream.recordActivity();
      if (await handleDeviceConsoleRoute(deviceRoutes, req, res, method, segments)) return;
      if (await handleDreamRoute(dream, req, res, method, segments, url)) return;
      if (await handleModelsRoute({ models, pi, refreshConsole, fetchImpl: options?.modelFetch }, req, res, method, segments)) return;
      if (await handleConsoleRoute({
        store, pi, workspaceDir, outputs, filterOutputs: outMap => outputPresence.filter(outMap),
        listProxySlots: () => portPool.listSlots(), refreshConsole,
      }, req, res, method, segments, url)) return;
      if (await handleCatalogRoute({
        store, devices, refreshConsole,
        onSessionAppend: workerId => { dream.recordActivity(); hub.notify(workerId); },
        queryContext: (workerId, query) => hub.queryContext(workerId, query),
        workerOnline: workerId => hub.online(workerId),
        managePlugin: (workerId, command) => hub.managePlugin(workerId, command),
        sessionListCache,
        sessionIndex,
        sessionSync,
        workerUpdates,
        isStaticWorker: workerId => credentials.has(workerId),
      }, req, res, method, segments, url)) return;
    }

    // The bare CLI routes authenticate with the CLI token only; web sessions
    // go through the /console prefix above.
    const cliAuthed = matchesSecret(bearer(req), cliToken);

    if (method === "POST" && segments.length === 3 && segments[0] === "tasks" && segments[2] === "reply") {
      if (!cliAuthed) return json(res, 401, { error: "unauthorized" });
      if (await handleTaskRoutes({ store, pi }, req, res, method, segments)) return;
    }
    if (method === "POST" && segments.length === 1 && segments[0] === "tasks") {
      if (!cliAuthed) return json(res, 401, { error: "unauthorized" });
      if (await handleTaskRoutes({ store, pi }, req, res, method, segments)) return;
    }
    if (method === "GET" && segments.length === 2 && segments[0] === "tasks") {
      if (!cliAuthed) return json(res, 401, { error: "unauthorized" });
      handleTaskDetail({ store, pi }, res, segments[1]);
      return;
    }

    // GET /workers — CLI
    if (method === "GET" && segments.length === 1 && segments[0] === "workers") {
      if (!cliAuthed) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, store.listWorkers());
    }

    // GET /agent — diagnostics
    if (method === "GET" && segments.length === 1 && segments[0] === "agent") {
      if (!cliAuthed) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, {
        ready: pi.ready,
        busy: pi.busy,
        sessionId: pi.sessionId,
        sessionFile: pi.sessionFile,
        unavailableReason: pi.unavailableReason,
        workspaceDir,
        tools: pi.tools,
      });
    }

    if (method === "POST" && segments[0] === "workers") {
      return json(res, 410, { error: "Worker protocol moved to WebSocket /worker/ws" });
    }

    return json(res, 404, { error: "not found" });
  }

  // Web session tokens are accepted alongside the CLI token so the browser
  // workbench can subscribe with its own credential.
  consoleEvents = attachConsoleEvents(server, {
    authorize: token => matchesSecret(token, cliToken) || (!webAuth.initialPasswordPending && webAuth.authorize(token)),
  });
  // Logout/password change end established browser sockets and port-forward slots,
  // not just the session entry: otherwise a live socket outlives its credential.
  webAuth.setRevokeHook(tokens => {
    consoleEvents?.revoke(tokens);
    portPool?.revokeBySession(tokens);
  });
  hub = attachWorkerSockets(server, store, {
    authorize: authorizeWorker,
    onRegistered: workerId => {
      pi.workerOnline();
      sessionSync.onRegistered(workerId);
      if (devices.wantsInitialSummaries(workerId)) requestSummaries(workerId);
    },
    onVisibleChange: refreshConsole,
    onStarted: (_taskId, dispatchId) => pi.onDispatchStarted(dispatchId),
    onRunQuestion: (workerId, body) => pi.onRunQuestion(workerId, body),
    openAttachment: attachmentId => {
      const opened = openUpload(workspaceDir, attachmentId);
      return opened && { size: opened.attachment.size, stream: opened.stream };
    },
    onResult: taskId => {
      dream.recordActivity();
      void pi.onResult(taskId).catch(err => logError("processing worker result", err));
    },
    onReport: row => {
      dream.recordActivity();
      void pi.deliverReport(row).catch(err => logError("processing worker report", err));
    },
    validateReport: (workerId, body) =>
      body.kind === "session_brief" && devices.options(workerId)?.allowBrief === false
        ? "session briefs are disabled for this device"
        : null,
    onSessionDigest: (workerId, digest) => {
      // Periodic index updates supply dream input, but are not user or task activity.
      void sessionSync.onDigest(workerId, digest).catch(err => logError("session sync", err));
    },
    contextQueryTimeoutMs: options?.contextQueryTimeoutMs,
  });

  // Restore unprocessed native instructions before a reconnect can push old work.
  pi.redeliverPending();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  const blockedCenterPorts = tlsConfig ? [boundPort, tlsConfig.port] : [boundPort];
  portPool = createPortForwardPool({
    httpHost: host,
    portStart: options?.proxyPorts?.portStart ?? (process.env.SUPERAGENT_PROXY_PORT_START ? Number(process.env.SUPERAGENT_PROXY_PORT_START) : undefined),
    portEnd: options?.proxyPorts?.portEnd ?? (process.env.SUPERAGENT_PROXY_PORT_END ? Number(process.env.SUPERAGENT_PROXY_PORT_END) : undefined),
    useEphemeral: options?.proxyPorts?.useEphemeral,
    idleMs: options?.proxyPorts?.idleMs,
    previewDomain: options?.proxyPorts?.previewDomain ?? process.env.SUPERAGENT_PREVIEW_DOMAIN,
    tls: tlsConfig ? { host: tlsConfig.host, key: tlsConfig.key, cert: tlsConfig.cert } : undefined,
    blockedPorts: blockedCenterPorts,
    isSessionValid: token => matchesSecret(token, cliToken) || (!webAuth.initialPasswordPending && webAuth.authorize(token)),
    isCliToken: token => matchesSecret(token, cliToken),
    proxyHttp: (workerId, proxyReq) => hub.proxyHttp(workerId, proxyReq),
    openProxyWebSocket: (workerId, wsReq) => hub.openProxyWebSocket(workerId, wsReq),
  });
  registerPreUpgradeHandler(server, (req, socket, head) => portPool.handleSubdomainUpgrade(req, socket, head));

  // The TLS listener reuses the plain server's request handler and upgrade
  // routing (console events, worker sockets) by forwarding its events.
  let tlsServer: ReturnType<typeof createHttpsServer> | null = null;
  let sweep: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  const closeAll = () => {
    if (!closing) {
      if (sweep) clearInterval(sweep);
      sessionSync.dispose();
      const httpClosed = new Promise<void>(resolve => server.close(() => resolve()));
      const tlsClosed = tlsServer?.listening
        ? new Promise<void>(resolve => tlsServer!.close(() => resolve()))
        : (tlsServer?.close(), Promise.resolve());
      closing = Promise.all([
        httpClosed, tlsClosed, portPool?.close(), hub.close(), consoleEvents.close(), dream.dispose(), pi.dispose(),
      ]).then(() => store.close());
    }
    return closing;
  };

  try {
    if (tlsConfig) {
      tlsServer = createHttpsServer(
        { key: readFileSync(tlsConfig.key), cert: readFileSync(tlsConfig.cert), minVersion: "TLSv1.2" }, handle,
      );
      tlsServer.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
      await new Promise<void>((resolve, reject) => {
        tlsServer!.once("error", reject);
        tlsServer!.listen(tlsConfig.port, tlsConfig.host, () => resolve());
      });
    }
  } catch (err) {
    await closeAll().catch(() => {});
    throw err;
  }

  sweep = setInterval(() => {
    try {
      for (const taskId of store.sweepStaleInFlight()) {
        refreshConsole();
        void pi.onResult(taskId).catch(err => logError("processing uncertain dispatch", err));
      }
    } catch (err) {
      logError("center heartbeat sweep", err);
    }
  }, 5000);
  sweep.unref();

  // Initialize Pi in background; center stays functional without it.
  void pi.init().catch(err => logError("initializing Pi", err));

  return {
    server,
    store,
    pi,
    sessions: sessionSync,
    dream,
    models,
    host,
    port: boundPort,
    close: closeAll,
  };
}

function tlsFromEnv(): { host: string; port: number; key: string; cert: string } | undefined {
  const { SUPERAGENT_TLS_HOST: host, SUPERAGENT_TLS_PORT: port, SUPERAGENT_TLS_KEY: key, SUPERAGENT_TLS_CERT: cert } = process.env;
  if (!port) return undefined;
  if (!host || !key || !cert) throw new Error("SUPERAGENT_TLS_PORT requires SUPERAGENT_TLS_HOST, SUPERAGENT_TLS_KEY and SUPERAGENT_TLS_CERT");
  return { host, port: Number(port), key, cert };
}

async function main(): Promise<void> {
  const handle = await startCenter();
  const address = `http://${handle.host}:${handle.port}`;
  process.stdout.write(`superagent center listening on ${address}\n`);
  if (process.env.SUPERAGENT_TLS_PORT) {
    process.stdout.write(`superagent center TLS on https://${process.env.SUPERAGENT_TLS_HOST}:${process.env.SUPERAGENT_TLS_PORT}\n`);
  }
  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = (() => {
  try {
    return process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch(err => {
    logError("center failed", err);
    process.exit(1);
  });
}

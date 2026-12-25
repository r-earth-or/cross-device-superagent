import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkerUpdates } from "../worker-updates.js";
import {
  catalogQuotaQuerySchema, catalogSessionAppendSchema, catalogSessionGoalQuerySchema, catalogSessionReadQuerySchema, catalogSessionsQuerySchema,
} from "../../protocol/console.js";
import { z } from "zod";
import { PLUGIN_REGISTRY_CHOICES, nameSchema, nativeSessionIdSchema, uuidSchema } from "../../protocol/index.js";
import { parseNpmSpec } from "../../shared/npm-spec.js";
import { DEV_BUILD } from "../../shared/build-mode.js";
import { errorMessage } from "../../shared/diagnostics.js";
import { INDEX_READ_CAPABILITY, QUOTA_CAPABILITY, SESSION_APPEND_CAPABILITY, SESSION_GOAL_CAPABILITY, type PluginCommand, type PluginResultBody, type ContextQuery, type ContextResultBody, type SessionListResult } from "../../protocol/worker-ws.js";
import type { CenterStore } from "../store.js";
import { ContextQueryError } from "../worker-ws.js";
import { decodeSegment, json, readBody } from "../http-helpers.js";
import type { DeviceRegistry } from "../devices.js";
import type { SessionIndex, SessionSync } from "../sessions.js";
import { appendNativeSession } from "../coordination/intake.js";

const renameDeviceSchema = z.strictObject({
  name: z.string().max(80),
});

const renameProjectSchema = z.strictObject({
  workerId: z.string().min(1).max(128),
  path: z.string().min(1).max(4096),
  name: z.string().max(80),
});

// Latest session list per (workerId, workspace), memory only. Entries
// are fresh for a short TTL; refresh=1 always bypasses the cache.
const SESSION_LIST_TTL_MS = 30_000;

export interface SessionListEntry {
  fetchedAtMs: number;
  fetchedAt: string;
  sessions: SessionListResult["sessions"];
}

export type SessionListCache = Map<string, SessionListEntry>;

export interface CatalogRouteContext {
  store: CenterStore;
  /** Adds each device's Worker version and update state. */
  workerUpdates?: WorkerUpdates;
  /** Adds consent options, notes and project summaries per device. */
  devices?: DeviceRegistry;
  refreshConsole(): void;
  onSessionAppend(workerId: string): void;
  queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody>;
  workerOnline(workerId: string): boolean;
  /** Relay a plugin install/update/uninstall/registry switch to a Worker; it downloads and verifies the package itself. */
  managePlugin?(workerId: string, command: PluginCommand): Promise<PluginResultBody>;
  /** Latest session list per (workerId, workspace), memory only, per center instance. */
  sessionListCache: SessionListCache;
  /** Persisted session lists; browsing a workspace also syncs it. */
  sessionIndex?: SessionIndex;
  sessionSync?: SessionSync;
  /** True for workers configured statically via environment variables. */
  isStaticWorker?(workerId: string): boolean;
}

const LEGACY_PACKAGE_ALIASES: Readonly<Record<string, string>> = {
  "@cross-device/claude-code-worker-context": "@cross-device-superagent/claude-code-worker-context",
  "@cross-device/codex-worker-context": "@cross-device-superagent/codex-worker-context",
};

const installPluginSchema = z.strictObject({
  spec: z.string().min(1).max(512),
});
const setPluginRegistrySchema = z.strictObject({ source: z.enum(PLUGIN_REGISTRY_CHOICES) });

/**
 * POST /console/plugins/:workerId/install {spec}
 * POST /console/plugins/:workerId/:pluginId/update
 * POST /console/plugins/:workerId/:pluginId/uninstall
 *
 * Protected by the /console/* session/CLI token and CSRF checks. The center
 * only parses the npm reference; the Worker resolves, downloads and verifies
 * it (official whitelist, provenance, integrity) and refuses on any mismatch.
 */
async function handlePluginManagement(ctx: CatalogRouteContext, req: IncomingMessage, res: ServerResponse, segments: string[]): Promise<void> {
  const workerId = decodeSegment(segments[2]);
  const action = segments.length === 4 ? "install" : segments[4] as "update" | "uninstall" | "enable" | "disable";
  const worker = ctx.store.getWorker(workerId);
  if (!worker) {
    json(res, 404, { error: `unknown worker ${workerId}` });
    return;
  }
  if (!ctx.managePlugin) {
    json(res, 501, { error: "plugin management is not available on this center" });
    return;
  }
  const body = await readBody(req);
  let command: PluginCommand;
  let uninstallBeforeInstall: string | null = null;
  if (action === "install" && typeof body === "object" && body && "providerId" in body) {
    const parsed = z.strictObject({ providerId: nameSchema, agentId: nameSchema, enabled: z.boolean() }).safeParse(body);
    const provider = parsed.success && worker.runtime?.providers?.find(p => p.id === parsed.data.providerId);
    if (!parsed.success || !provider || provider.disabled || !provider.agents.some(a => a.id === parsed.data.agentId && !a.dedicated)) {
      json(res, 400, { error: "unknown or reserved provider agent" });
      return;
    }
    command = { action: "provider_set", ...parsed.data };
  } else if (action === "install") {
    const parsed = installPluginSchema.safeParse(body);
    if (!parsed.success) {
      json(res, 400, { error: "invalid plugin request body" });
      return;
    }
    try {
      const spec = parseNpmSpec(parsed.data.spec);
      command = { action: "install", package: spec.name, ...(spec.version && { version: spec.version }) };
    } catch (err) {
      json(res, 400, { error: errorMessage(err) });
      return;
    }
  } else {
    const pluginId = decodeSegment(segments[3]);
    const plugin = worker.plugins.find(entry => entry.id === pluginId && !entry.providerId)
      ?? worker.runtime?.providers?.find(entry => entry.id === pluginId);
    if (!plugin) {
      json(res, 404, { error: `unknown plugin ${pluginId} on worker ${workerId}` });
      return;
    }
    if (action === "enable" || action === "disable") {
      if (!("agents" in plugin) || plugin.disabled === undefined) {
        json(res, 409, { error: "请先更新 Worker 以启用插件总开关" });
        return;
      }
      command = { action: "provider_set", providerId: pluginId, enabled: action === "enable" };
    } else if (action === "update") {
      if (plugin.source.kind === "local" || !plugin.source.package) {
        json(res, 400, { error: `plugin ${pluginId} is a local plugin and cannot be updated from a registry` });
        return;
      }
      const aliased = LEGACY_PACKAGE_ALIASES[plugin.source.package];
      if (aliased) uninstallBeforeInstall = pluginId;
      command = { action: "install", package: aliased ?? plugin.source.package };
    } else {
      command = { action: "uninstall", pluginId };
    }
  }
  if (!ctx.workerOnline(workerId)) {
    json(res, 503, { error: `worker ${workerId} is offline` });
    return;
  }
  try {
    if (uninstallBeforeInstall) {
      const removed = await ctx.managePlugin(workerId, { action: "uninstall", pluginId: uninstallBeforeInstall });
      if (!removed.ok) {
        json(res, 422, { error: removed.error });
        return;
      }
    }
    const result = await ctx.managePlugin(workerId, command);
    if (!result.ok) {
      json(res, 422, { error: result.error });
      return;
    }
    ctx.refreshConsole();
    json(res, 200, {
      workerId,
      ...(result.pluginId && { pluginId: result.pluginId }),
      ...(result.source && { source: result.source }),
      ...(result.unchanged !== undefined && { unchanged: result.unchanged }),
      ...(result.heldBack && { heldBack: result.heldBack }),
    });
  } catch (err) {
    const status = err instanceof ContextQueryError ? (err.code === "offline" ? 503 : 504) : 502;
    json(res, status, { error: errorMessage(err) });
  }
}

async function handlePluginRegistry(ctx: CatalogRouteContext, req: IncomingMessage, res: ServerResponse, workerId: string): Promise<void> {
  const worker = ctx.store.getWorker(workerId);
  if (!worker) {
    json(res, 404, { error: `unknown worker ${workerId}` });
    return;
  }
  if (!ctx.managePlugin) {
    json(res, 501, { error: "plugin management is not available on this center" });
    return;
  }
  const parsed = setPluginRegistrySchema.safeParse(await readBody(req));
  if (!parsed.success) {
    json(res, 400, { error: "invalid plugin registry source" });
    return;
  }
  const { source } = parsed.data;
  if (source === "center" && !DEV_BUILD) {
    json(res, 400, { error: "center dev plugin registry is not available in production builds" });
    return;
  }
  if (!ctx.workerOnline(workerId)) {
    json(res, 503, { error: `worker ${workerId} is offline` });
    return;
  }
  try {
    const result = await ctx.managePlugin(workerId, { action: "set_registry", source });
    if (!result.ok) {
      json(res, 422, { error: result.error });
      return;
    }
    ctx.refreshConsole();
    json(res, 200, { workerId, registry: result.registry ?? source });
  } catch (err) {
    const status = err instanceof ContextQueryError ? (err.code === "offline" ? 503 : 504) : 502;
    json(res, status, { error: errorMessage(err) });
  }
}

/**
 * The capability and context discovery catalog: the device → plugin →
 * harness/context tree both the Web console and the router prompt consume,
 * the plugin disable/enable soft switch, and the authorized-workspace native
 * session browser proxied to workers over the socket.
 */
export async function handleCatalogRoute(
  ctx: CatalogRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  url: URL,
): Promise<boolean> {
  const { store } = ctx;
  if (method === "GET" && segments.length === 2 && segments[1] === "catalog") {
    const catalog = store.catalog();
    const registry = ctx.devices;
    json(res, 200, registry ? {
      ...catalog,
      devices: catalog.devices.map(device => {
        const options = registry.options(device.workerId);
        const summaries = registry.projectSummaries(device.workerId);
        const activity = ctx.sessionIndex?.lastActivity(device.workerId) ?? new Map<string, string>();
        const sessionWorkspaces = device.plugins.some(plugin => plugin.providerId)
          ? ctx.sessionIndex?.sessionWorkspaces(device.workerId) : undefined;
        const note = registry.note(device.workerId);
        const lastSync = ctx.sessionSync?.lastSync(device.workerId);
        return {
          ...device,
          // Each project carries its own summary; the device only has the user's note.
          plugins: device.plugins.map(plugin => plugin.contexts ? {
            ...plugin,
            contexts: plugin.contexts.map(context => {
              const summary = summaries.get(context.path);
              const lastSessionAt = activity.get(context.path);
              return {
                ...context, ...(summary && { summary }), ...(lastSessionAt && { lastSessionAt }),
                ...(plugin.providerId && { hasSessions: sessionWorkspaces?.get(plugin.id)?.has(context.path) ?? false }),
              };
            }),
          } : plugin),
          ...(options && { options }),
          ...(note && { note }),
          ...(ctx.sessionSync && { sessionSync: {
            ...ctx.sessionSync.settings(device.workerId),
            ...(lastSync && { lastSyncAt: lastSync.at, trigger: lastSync.trigger }),
          } }),
          ...(ctx.workerUpdates && { update: ctx.workerUpdates.state(device.workerId) }),
          removable: !ctx.isStaticWorker?.(device.workerId),
        };
      }),
    } : catalog);
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[1] === "devices" && segments[3] === "rename") {
    const workerId = decodeSegment(segments[2]);
    if (!store.getWorker(workerId)) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    const parsed = renameDeviceSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid device rename body" });
      return true;
    }
    store.setDeviceName(workerId, parsed.data.name);
    ctx.refreshConsole();
    json(res, 200, { workerId, displayName: store.getDeviceName(workerId) });
    return true;
  }
  if (method === "POST" && segments.length === 3 && segments[1] === "projects" && segments[2] === "rename") {
    const parsed = renameProjectSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid project rename body" });
      return true;
    }
    if (!store.getWorker(parsed.data.workerId)) {
      json(res, 404, { error: `unknown worker ${parsed.data.workerId}` });
      return true;
    }
    store.setProjectName(parsed.data.workerId, parsed.data.path, parsed.data.name);
    const updated = store.getProjectNames().get(`${parsed.data.workerId}\n${parsed.data.path}`) ?? null;
    ctx.refreshConsole();
    json(res, 200, { workerId: parsed.data.workerId, path: parsed.data.path, displayName: updated });
    return true;
  }
  if (method === "POST" && segments[1] === "plugins" &&
      ((segments.length === 4 && segments[3] === "install") ||
        (segments.length === 5 && (segments[4] === "update" || segments[4] === "uninstall")))) {
    await handlePluginManagement(ctx, req, res, segments);
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[1] === "plugins" && segments[3] === "registry") {
    await handlePluginRegistry(ctx, req, res, decodeSegment(segments[2]));
    return true;
  }
  if (method === "POST" && segments.length === 5 && segments[1] === "plugins" &&
      (segments[4] === "disable" || segments[4] === "enable")) {
    const workerId = decodeSegment(segments[2]);
    const pluginId = decodeSegment(segments[3]);
    const worker = store.getWorker(workerId);
    if (!worker) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    if (worker.runtime?.providers?.some(provider => provider.id === pluginId)) {
      await handlePluginManagement(ctx, req, res, segments);
      return true;
    }
    if (!worker.plugins.some(plugin => plugin.id === pluginId)) {
      json(res, 404, { error: `unknown plugin ${pluginId} on worker ${workerId}` });
      return true;
    }
    const disabling = segments[4] === "disable";
    // Idempotent: re-applying the same state succeeds silently.
    store.setPluginDisabled(workerId, pluginId, disabling);
    ctx.refreshConsole();
    json(res, 200, { workerId, pluginId, disabled: disabling });
    return true;
  }
  if (method === "GET" && segments.length === 3 && segments[1] === "catalog" && segments[2] === "quota") {
    return handleQuotaRoute(ctx, res, url);
  }
  if (method === "GET" && segments[1] === "catalog" && segments[2] === "sessions" &&
      (segments.length === 3 || segments.length === 4 || (segments.length === 5 && ["goal", "status"].includes(segments[4])))) {
    return handleSessionsRoute(ctx, res, segments, url);
  }
  if (method === "POST" && segments.length === 5 && segments[1] === "catalog" &&
      segments[2] === "sessions" && segments[4] === "append") {
    await handleSessionAppend(ctx, req, res, decodeSegment(segments[3]));
    return true;
  }
  return false;
}

async function handleSessionAppend(ctx: CatalogRouteContext, req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
  const parsed = catalogSessionAppendSchema.safeParse(await readBody(req));
  if (!parsed.success || !nativeSessionIdSchema.safeParse(sessionId).success) {
    json(res, 400, { error: "会话或追加消息无效" });
    return;
  }
  const input = { ...parsed.data, sessionId };
  const { workerId, pluginId, workspace, requestId } = input;
  if (ctx.store.getConsoleRequest(requestId)) {
    const outcome = appendNativeSession(ctx.store, input);
    json(res, outcome.ok ? 202 : 409, outcome);
    return;
  }
  const plugin = ctx.store.getWorker(workerId)?.plugins.find(plugin => plugin.id === pluginId);
  if (!plugin?.contexts?.some(context => context.path === workspace && context.readable && context.resumable) ||
      ctx.store.isPluginDisabled(workerId, pluginId)) {
    json(res, 404, { error: "此执行端未声明可续接的工作区" });
    return;
  }
  if (!plugin.capabilities.includes(SESSION_APPEND_CAPABILITY)) {
    json(res, 409, { error: "请更新这台设备的 Worker 后再追加会话" });
    return;
  }
  const live = await askWorker(ctx, workerId, { kind: "list_sessions", workspace });
  if (!live.ok) {
    json(res, live.status, { error: live.error });
    return;
  }
  const enabledContextPlugins = ctx.store.getWorker(workerId)?.plugins.filter(
    p => p.capabilities.includes("context") && !ctx.store.isPluginDisabled(workerId, p.id),
  ) ?? [];
  const session = "sessions" in live.body && live.body.sessions.find(entry => entry.sessionId === sessionId && (
    entry.pluginId ? entry.pluginId === pluginId : enabledContextPlugins.length <= 1
  ));
  if (!session || !session.resumable) {
    json(res, 404, { error: "此会话已不存在或无法续接" });
    return;
  }
  const outcome = appendNativeSession(ctx.store, { ...input, title: session.title });
  if (outcome.ok && !outcome.duplicate) {
    ctx.onSessionAppend(workerId);
    ctx.refreshConsole();
  }
  json(res, outcome.ok ? 202 : 409, outcome);
}

/** Workspaces a worker declares through an enabled `context`-capable plugin. */
function declaresWorkspace(store: CenterStore, workerId: string, workspace: string): boolean {
  const worker = store.getWorker(workerId);
  return !!worker?.plugins.some(plugin => plugin.capabilities.includes("context") &&
    !store.isPluginDisabled(workerId, plugin.id) &&
    plugin.contexts?.some(context => context.readable && context.path === workspace));
}

function goalPluginForWorkspace(store: CenterStore, workerId: string, workspace: string, requestedPluginId?: string): string | null {
  const worker = store.getWorker(workerId);
  const candidates = worker?.plugins.filter(plugin =>
    plugin.capabilities.includes("context") &&
    plugin.capabilities.includes(INDEX_READ_CAPABILITY) &&
    !store.isPluginDisabled(workerId, plugin.id) &&
    plugin.contexts?.some(context => context.readable && context.path === workspace)) ?? [];
  if (requestedPluginId) {
    return candidates.find(plugin => plugin.id === requestedPluginId)?.id ?? null;
  }
  const preferred = candidates.find(plugin => plugin.capabilities.includes(SESSION_GOAL_CAPABILITY))
    ?? candidates.find(plugin => plugin.id === "codex");
  return preferred?.id ?? null;
}

async function handleQuotaRoute(ctx: CatalogRouteContext, res: ServerResponse, url: URL): Promise<true> {
  const raw = Object.fromEntries(url.searchParams.entries());
  const parsed = catalogQuotaQuerySchema.safeParse(raw);
  if (!parsed.success) {
    json(res, 400, { error: "invalid quota query" });
    return true;
  }
  const { workerId, pluginId } = parsed.data;
  const worker = ctx.store.getWorker(workerId);
  if (!worker) {
    json(res, 404, { error: `unknown worker ${workerId}` });
    return true;
  }
  const plugin = worker.plugins.find(entry => entry.id === pluginId);
  if (!plugin || ctx.store.isPluginDisabled(workerId, pluginId)) {
    json(res, 404, { error: `plugin ${pluginId} is not available on worker ${workerId}` });
    return true;
  }
  if (!plugin.capabilities.includes(QUOTA_CAPABILITY)) {
    json(res, 409, { error: `plugin ${pluginId} does not support quota queries` });
    return true;
  }
  const outcome = await askWorker(ctx, workerId, { kind: "read_quota", pluginId });
  if (!outcome.ok) json(res, outcome.status, { error: outcome.error });
  else if ("quotas" in outcome.body) json(res, 200, { workerId, pluginId, quotas: outcome.body.quotas });
  else json(res, 502, { error: "worker returned an unexpected context result" });
  return true;
}

/** Ask a worker; map transport failures and worker `{error}` bodies to HTTP. */
async function askWorker(ctx: CatalogRouteContext, workerId: string, query: ContextQuery):
  Promise<{ ok: true; body: Exclude<ContextResultBody, { error: string }> } | { ok: false; status: number; error: string }> {
  let body: ContextResultBody;
  try {
    body = await ctx.queryContext(workerId, query);
  } catch (err) {
    if (err instanceof ContextQueryError) {
      return err.code === "timeout"
        ? { ok: false, status: 504, error: `worker ${workerId} did not answer in time` }
        : { ok: false, status: 503, error: `worker ${workerId} is offline` };
    }
    throw err;
  }
  if ("error" in body) return { ok: false, status: 502, error: body.error };
  return { ok: true, body };
}

async function handleSessionsRoute(
  ctx: CatalogRouteContext,
  res: ServerResponse,
  segments: string[],
  url: URL,
): Promise<boolean> {
  const params = [...url.searchParams];
  if (new Set(params.map(([key]) => key)).size !== params.length) {
    json(res, 400, { error: "duplicate query parameter" });
    return true;
  }
  const raw = Object.fromEntries(params);
  if (segments.length === 3) {
    const parsed = catalogSessionsQuerySchema.safeParse(raw);
    if (!parsed.success) {
      json(res, 400, { error: "invalid sessions query" });
      return true;
    }
    const { workerId, workspace, refresh } = parsed.data;
    if (!declaresWorkspace(ctx.store, workerId, workspace)) {
      json(res, 404, { error: `workspace not declared by worker ${workerId}` });
      return true;
    }
    const key = JSON.stringify([workerId, workspace]);
    const hit = ctx.sessionListCache.get(key);
    const fresh = hit && Date.now() - hit.fetchedAtMs < SESSION_LIST_TTL_MS ? hit : undefined;
    if (hit && !fresh) ctx.sessionListCache.delete(key);
    const fromCache = (entry: NonNullable<typeof hit>) =>
      json(res, 200, { workerId, workspace, fetchedAt: entry.fetchedAt, sessions: entry.sessions, cached: true });
    if (fresh && (refresh !== "1" || !ctx.workerOnline(workerId))) {
      fromCache(fresh);
      return true;
    }
    const outcome = await askWorker(ctx, workerId, { kind: "list_sessions", workspace });
    if (!outcome.ok) {
      if (outcome.status === 503 && hit) {
        fromCache(hit);
        return true;
      }
      // Offline device: the last synced list still answers.
      const synced = outcome.status === 503 && ctx.sessionIndex?.syncState(workerId, workspace);
      if (synced && ctx.sessionIndex) {
        json(res, 200, {
          workerId, workspace, fetchedAt: synced.syncedAt, cached: true,
          sessions: ctx.sessionIndex.list(workerId, workspace),
        });
        return true;
      }
      json(res, outcome.status, { error: outcome.error });
      return true;
    }
    if (!("sessions" in outcome.body)) {
      json(res, 502, { error: "worker returned an unexpected context result" });
      return true;
    }
    const entry = { fetchedAtMs: Date.now(), fetchedAt: new Date().toISOString(), sessions: outcome.body.sessions };
    ctx.sessionListCache.set(key, entry);
    ctx.sessionSync?.recordBrowsed(workerId, workspace, entry.sessions);
    json(res, 200, { workerId, workspace, fetchedAt: entry.fetchedAt, sessions: entry.sessions, cached: false });
    return true;
  }
  const sessionId = decodeSegment(segments[3]);
  if (!nativeSessionIdSchema.safeParse(sessionId).success || (!raw.pluginId && !uuidSchema.safeParse(sessionId).success)) {
    json(res, 400, { error: "invalid session id" });
    return true;
  }
  if (segments[4] === "status") {
    const parsed = z.strictObject({ workerId: nameSchema, pluginId: nameSchema }).safeParse(raw);
    if (!parsed.success) {
      json(res, 400, { error: "invalid session status query" });
      return true;
    }
    const { workerId, pluginId } = parsed.data;
    const worker = ctx.store.getWorker(workerId);
    if (!worker?.plugins.some(plugin => plugin.id === pluginId) || ctx.store.isPluginDisabled(workerId, pluginId)) {
      json(res, 404, { error: "session plugin unavailable" });
      return true;
    }
    // A native session may also have activity outside CDS. Only report the
    // worker-owned invocation, without resuming or reading the transcript.
    const history = ctx.store.dispatchesForSession(workerId, pluginId, sessionId);
    const run = history.find(item => ["pending", "claimed", "started", "execution_unknown"].includes(item.status)) ?? history[0];
    const dispatch = run && ctx.store.getDispatch(run.dispatchId);
    json(res, 200, {
      workerId, pluginId, sessionId, workerOnline: ctx.workerOnline(workerId),
      status: dispatch?.status ?? "untracked",
      ...(dispatch && { dispatchId: dispatch.dispatchId, taskId: dispatch.taskId, startedAt: dispatch.startedAt,
        finishedAt: dispatch.finishedAt, activity: ctx.store.runActivity(dispatch) }),
    });
    return true;
  }
  if (segments[4] === "goal") {
    const parsed = catalogSessionGoalQuerySchema.safeParse(raw);
    if (!parsed.success) {
      json(res, 400, { error: "invalid session goal query" });
      return true;
    }
    const { workerId, workspace, pluginId } = parsed.data;
    const goalPluginId = goalPluginForWorkspace(ctx.store, workerId, workspace, pluginId);
    if (!goalPluginId) {
      json(res, 404, { error: "Session goal metadata is not available for this workspace" });
      return true;
    }
    const outcome = await askWorker(ctx, workerId, { kind: "session_outline", workspace, sessionId, pluginId: goalPluginId });
    if (!outcome.ok) json(res, outcome.status, { error: outcome.error });
    else if ("outline" in outcome.body) json(res, 200, { goal: outcome.body.outline.goal ?? null });
    else json(res, 502, { error: "worker returned an unexpected context result" });
    return true;
  }
  const parsed = catalogSessionReadQuerySchema.safeParse(raw);
  if (!parsed.success) {
    json(res, 400, { error: "invalid session query" });
    return true;
  }
  const { workerId, workspace, pluginId, offset, limit, tail } = parsed.data;
  if (!declaresWorkspace(ctx.store, workerId, workspace)) {
    json(res, 404, { error: `workspace not declared by worker ${workerId}` });
    return true;
  }
  const outcome = await askWorker(ctx, workerId, {
    kind: "read_session", workspace, sessionId,
    ...(pluginId !== undefined && { pluginId }),
    ...(offset !== undefined && { offsetBytes: offset }),
    ...(limit !== undefined && { limitBytes: limit }),
    ...(tail === "1" && { tail: true }),
  });
  if (!outcome.ok) {
    json(res, outcome.status, { error: outcome.error });
    return true;
  }
  if (!("excerpt" in outcome.body)) {
    json(res, 502, { error: "worker returned an unexpected context result" });
    return true;
  }
  json(res, 200, outcome.body);
  return true;
}

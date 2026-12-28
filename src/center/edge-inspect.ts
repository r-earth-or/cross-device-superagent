import path from "node:path";
import type { FsListing } from "../shared/fs-list.js";
import { sanitizeSecrets } from "../shared/diagnostics.js";
import {
  INDEX_READ_CAPABILITY,
  type ContextQuery,
  type ContextResultBody,
  type ProjectDocs,
  type SessionListResult,
  type SessionOutline,
} from "../protocol/worker-ws.js";
import type { CenterStore } from "./store.js";
import { declaredWorkspaces } from "./sessions.js";

export interface EdgeInspectDeps {
  store: CenterStore;
  queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody>;
  listFiles?(workerId: string, dirPath: string, query?: string): Promise<FsListing>;
  readFile?(workerId: string, filePath: string, maxBytes: number): Promise<{ text: string; size: number; truncated: boolean }>;
}

/** Harness sessions this center started on a worker (dispatch bindings). */
export function centerSessionRefs(store: CenterStore, workerId: string): Set<string> {
  const rows = store.db.prepare(`
    SELECT b.harness_session_ref AS ref FROM bindings b
    JOIN dispatches d ON d.dispatch_id = b.dispatch_id
    WHERE d.worker_id = ?
  `).all(workerId) as Array<{ ref: string }>;
  return new Set(rows.map(row => String(row.ref)));
}

export function workspaceRootHelpers(workspace: string) {
  // Paths belong to the worker. The center may be running on a different OS.
  const paths = /^(?:[a-z]:[\\/]|\\\\)/i.test(workspace) ? path.win32 : path.posix;
  if (!paths.isAbsolute(workspace)) throw new Error("the project path must be absolute");
  const root = paths.resolve(workspace);
  const inside = (relative: unknown): string | null => {
    const target = paths.resolve(root, typeof relative === "string" && relative.trim() ? relative.trim() : ".");
    const delta = paths.relative(root, target);
    if (paths.isAbsolute(delta) || delta === ".." || delta.startsWith(".." + paths.sep)) return null;
    return delta ? target : root;
  };
  const rel = (absolute: string) => paths.relative(root, absolute).split(paths.sep).join("/") || ".";
  return { root, inside, rel };
}

/** True when at least one enabled plugin on `workerId` declares `index_read`. */
export function workerSupportsIndexRead(store: CenterStore, workerId: string): boolean {
  const worker = store.getWorker(workerId);
  return !!worker?.plugins.some(
    plugin => !store.isPluginDisabled(workerId, plugin.id) && plugin.capabilities.includes(INDEX_READ_CAPABILITY),
  );
}

export async function inspectListDir(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
  relativePath: unknown,
  maxEntries: number,
) {
  if (!deps.listFiles) throw new Error("list_dir is not available in this center configuration");
  const { inside, rel } = workspaceRootHelpers(workspace);
  const dir = inside(relativePath);
  if (!dir) throw new Error("the path is outside the project");
  const listing = await deps.listFiles(workerId, dir);
  return {
    path: rel(dir),
    entries: listing.entries.slice(0, maxEntries).map(entry => ({
      name: entry.name,
      kind: entry.kind,
      ...(entry.size !== undefined && { size: entry.size }),
    })),
    truncated: listing.truncated || listing.entries.length > maxEntries,
  };
}

export async function inspectSearchFiles(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
  query: string,
  maxResults: number,
) {
  if (!deps.listFiles) throw new Error("search_files is not available in this center configuration");
  const trimmed = query.trim();
  if (!trimmed) throw new Error("query is required for search_files");
  const { root, rel } = workspaceRootHelpers(workspace);
  const listing = await deps.listFiles(workerId, root, trimmed);
  return {
    matches: listing.entries.slice(0, maxResults).map(entry => `${rel(entry.path)}${entry.kind === "dir" ? "/" : ""}`),
    truncated: listing.truncated || listing.entries.length > maxResults,
  };
}

export async function inspectReadFile(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
  relativePath: string,
  maxBytes: number,
) {
  if (!deps.readFile) throw new Error("read_file is not available in this center configuration");
  const { root, inside, rel } = workspaceRootHelpers(workspace);
  const file = inside(relativePath);
  if (!file || file === root) throw new Error("the path is outside the project");
  const read = await deps.readFile(workerId, file, maxBytes);
  if (read.text.includes("\u0000")) throw new Error("binary file");
  return {
    path: rel(file),
    size: read.size,
    truncated: read.truncated,
    text: sanitizeSecrets(read.text),
  };
}

export async function inspectProjectDocs(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
): Promise<ProjectDocs> {
  const body = await deps.queryContext(workerId, { kind: "project_docs", workspace });
  if ("error" in body) throw new Error(body.error);
  if (!("docs" in body)) throw new Error("unexpected project_docs response");
  return {
    workspace: body.docs.workspace,
    subdirs: body.docs.subdirs,
    files: body.docs.files.map(file => ({ ...file, text: sanitizeSecrets(file.text) })),
  };
}

function canReadSessions(plugin: { providerId?: string; capabilities: string[] }): boolean {
  return !plugin.providerId || plugin.capabilities.includes("session_read");
}

function readableSessionPlugins(store: CenterStore, workerId: string, workspace: string) {
  const plugins = store.getWorker(workerId)?.plugins ?? [];
  return plugins.filter(p => !store.isPluginDisabled(workerId, p.id) &&
    p.capabilities.includes("context") &&
    canReadSessions(p) &&
    p.contexts?.some(c => c.path === workspace && c.readable));
}

export async function inspectListSessions(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
): Promise<SessionListResult["sessions"]> {
  const plugins = deps.store.getWorker(workerId)?.plugins ?? [];
  const enabledContext = plugins.filter(p => !deps.store.isPluginDisabled(workerId, p.id) && p.capabilities.includes("context"));
  const readable = readableSessionPlugins(deps.store, workerId, workspace);
  const readableIds = new Set(readable.map(p => p.id));
  if (!readableIds.size) return [];
  const allReadable = enabledContext.every(p => readableIds.has(p.id));
  const body = await deps.queryContext(workerId, {
    kind: "list_sessions", workspace, ...(!allReadable && { pluginIds: [...readableIds] }),
  });
  if ("error" in body) throw new Error(body.error);
  if (!("sessions" in body)) throw new Error("unexpected list_sessions response");
  return body.sessions.filter(entry => readableIds.has(entry.pluginId));
}

export async function inspectSessionOutline(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
  sessionId: string,
  pluginId?: string,
): Promise<SessionOutline> {
  if (pluginId) {
    const plugins = deps.store.getWorker(workerId)?.plugins ?? [];
    const target = plugins.find(p => p.id === pluginId && !deps.store.isPluginDisabled(workerId, p.id) &&
      p.capabilities.includes(INDEX_READ_CAPABILITY) &&
      p.contexts?.some(c => c.path === workspace && c.readable));
    if (!target) {
      throw new Error(`plugin ${pluginId} does not support session outlines in this workspace`);
    }
  }
  const body = await deps.queryContext(workerId, {
    kind: "session_outline",
    workspace,
    sessionId,
    ...(pluginId ? { pluginId } : {}),
  });
  if ("error" in body) throw new Error(body.error);
  if (!("outline" in body)) throw new Error("unexpected session_outline response");
  return body.outline;
}

export async function inspectReadSession(
  deps: EdgeInspectDeps,
  workerId: string,
  workspace: string,
  sessionId: string,
  limitBytes: number,
  pluginId?: string,
) {
  const readable = readableSessionPlugins(deps.store, workerId, workspace);
  if (pluginId) {
    if (!readable.some(p => p.id === pluginId)) {
      throw new Error(`plugin ${pluginId} does not support reading sessions in this workspace`);
    }
  } else if (readable.length === 0) {
    throw new Error("no readable session plugin available in this workspace");
  } else if (readable.length === 1) {
    pluginId = readable[0].id;
  }
  const body = await deps.queryContext(workerId, {
    kind: "read_session",
    workspace,
    sessionId,
    ...(pluginId ? { pluginId } : {}),
    tail: true,
    limitBytes,
  });
  if ("error" in body) throw new Error(body.error);
  if (!("excerpt" in body)) throw new Error("unexpected read_session response");
  return {
    sessionId: body.sessionId,
    workspace: body.workspace,
    sourceFormat: body.sourceFormat,
    truncated: body.truncated,
    totalBytes: body.totalBytes,
    excerpt: sanitizeSecrets(body.excerpt),
  };
}

export function assertReadableDeclaredWorkspace(store: CenterStore, workerId: string, workspace: string): void {
  if (!declaredWorkspaces(store, workerId).includes(workspace)) {
    throw new Error(`workspace ${workspace} is not declared as readable on device ${workerId}`);
  }
}

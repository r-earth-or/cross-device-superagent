import path from "node:path";
import { pluginQuotaResultSchema, type ContextQuery, type ContextResultBody, type PluginQuotaEntry, type ProjectDocs, type SessionOutline } from "../protocol/worker-ws.js";
import { errorMessage, logError, sanitizeSecrets } from "../shared/diagnostics.js";
import { searchSessions } from "./session-search.js";

// The narrow slice of a harness plugin's session context this module depends
// on, structurally compatible with each plugin's `sessions` without importing
// the plugin package types.
export interface SessionContextProvider {
  list(workspace: string): Promise<{
    sessionId: string;
    updatedAt: string;
    sizeBytes: number;
    title: string | null;
    resumable: boolean;
  }[]>;
  read?(workspace: string, sessionId: string, options?: {
    offsetBytes?: number;
    limitBytes?: number;
    tail?: boolean;
  }): Promise<{
    sessionId: string;
    workspace: string;
    excerpt: string;
    truncated: boolean;
    totalBytes: number;
    servedBytes: number;
    offsetBytes: number;
    nextOffsetBytes: number;
    sourceFormat: string;
    offsetUnit?: "bytes" | "items";
    fetchedAt: string;
  }>;
  outline?(workspace: string, sessionId: string, options?: { onAnswer?(text: string): void }): Promise<SessionOutline>;
  projectDocs?(workspace: string): Promise<ProjectDocs>;
}

export interface ContextQueryHandlerOptions {
  /** Every plugin of the Worker; their sessions are served together. */
  plugins: Source[];
  // Authorized workspaces, canonicalized with realpath by the caller: exactly
  // the workspaces the Worker declared in its registration contexts.
  authorizedWorkspaces: string[];
}

function canonical(workspace: string): string {
  // Queries arrive as plain paths; compare on resolved absolute form. The
  // authorized entries are already canonical (realpath), so resolve the query
  // the same way. Symlink resolution of the query path happens inside the
  // plugin when the projects directory is located; authorization here is a
  // string-level gate, consistent with how dispatches treat the workspace.
  return path.resolve(workspace);
}

function isAuthorized(query: string, authorized: string[]): boolean {
  const resolved = canonical(query);
  return authorized.some(entry => entry === resolved);
}

function errorBody(error: unknown): ContextResultBody {
  const message = sanitizeSecrets(errorMessage(error)).slice(0, 1024);
  return { error: message || "context query failed" };
}

interface Source { id: string; sessions: SessionContextProvider; quota?: () => Promise<PluginQuotaEntry[]> }

function sanitizeQuotaText(value: string | null | undefined, max = 128): string | null | undefined {
  if (value === undefined || value === null) return value;
  return sanitizeSecrets(value).slice(0, max);
}

// Ask the named plugin, or else each plugin in turn until one knows the
// session. With none succeeding, the first plugin's error is the answer.
async function fromOwner<T>(
  all: Source[], pluginId: string | undefined, ask: (source: Source) => Promise<T> | undefined,
): Promise<T | undefined> {
  const candidates = pluginId === undefined ? all : all.filter(source => source.id === pluginId);
  if (!candidates.length) throw new Error(`plugin ${pluginId} is not available on this worker`);
  let firstError: unknown;
  for (const source of candidates) {
    try {
      const pending = ask(source);
      if (pending === undefined) continue;
      return await pending;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== undefined) throw firstError;
  return undefined;
}

// Handle one center context_query. Never throws: every failure — unauthorized
// workspace, missing session, IO error — becomes an {error} result body so the
// worker process and its socket loop stay alive.
export async function handleContextQuery(
  query: ContextQuery,
  options: ContextQueryHandlerOptions,
): Promise<ContextResultBody> {
  try {
    const all = options.plugins;
    if (query.kind === "read_quota") {
      const source = all.find(entry => entry.id === query.pluginId);
      if (!source) return { error: `plugin ${query.pluginId} is not available on this worker` };
      if (!source.quota) return { error: "quota queries are not supported by this plugin" };
      const raw = await source.quota();
      const quotas: PluginQuotaEntry[] = raw.slice(0, 32).map(entry => ({
        limitId: sanitizeQuotaText(entry.limitId) ?? null,
        ...(entry.label !== undefined && { label: sanitizeQuotaText(entry.label) }),
        ...(entry.accountId !== undefined && { accountId: sanitizeQuotaText(entry.accountId) }),
        ...(entry.planType !== undefined && { planType: sanitizeQuotaText(entry.planType) }),
        primary: entry.primary,
        secondary: entry.secondary,
        ...(entry.usageAllowed !== undefined && { usageAllowed: entry.usageAllowed }),
        ...(entry.limitReached !== undefined && { limitReached: sanitizeQuotaText(entry.limitReached) }),
        fetchedAt: entry.fetchedAt,
      }));
      const parsed = pluginQuotaResultSchema.safeParse({ quotas });
      if (!parsed.success) return { error: "plugin returned an invalid quota payload" };
      return parsed.data;
    }
    if (!isAuthorized(query.workspace, options.authorizedWorkspaces)) {
      return { error: "workspace is not authorized for context queries on this worker" };
    }
    if (query.kind === "search_sessions") {
      const source = all.find(source => source.id === query.pluginId);
      if (!source) return { error: "session search plugin unavailable" };
      return await searchSessions(source.sessions, query);
    }
    if (query.kind === "list_sessions") {
      const sources = all.filter(source => !query.pluginIds || query.pluginIds.includes(source.id));
      const listed = (await Promise.all(sources.map(async source => {
        const entries = await source.sessions.list(query.workspace).catch(error => {
          // One harness failing must not hide the others' sessions.
          if (sources.length === 1) throw error;
          logError(`listing ${source.id} sessions`, error);
          return [];
        });
        return entries.map(entry => ({ ...entry, pluginId: source.id }));
      }))).flat();
      if (sources.length > 1) listed.sort((a, b) => (b.updatedAt === "unknown" ? "" : b.updatedAt).localeCompare(a.updatedAt === "unknown" ? "" : a.updatedAt));
      // Titles come from user-typed session content; redact before they leave
      // the worker, then cap the count to stay well inside the payload limit.
      return {
        sessions: listed.slice(0, 1024).map(entry => ({
          ...entry,
          title: entry.title === null ? null : sanitizeSecrets(entry.title).slice(0, 256),
        })),
      };
    }
    if (query.kind === "session_outline") {
      const outline = await fromOwner(all, query.pluginId,
        source => source.sessions.outline?.(query.workspace, query.sessionId));
      return outline ? { outline } : { error: "session outlines are not supported by this plugin" };
    }
    if (query.kind === "project_docs") {
      // Project files are the workspace's own, whichever harness reads them.
      const reader = all.find(source => source.sessions.projectDocs);
      if (!reader) return { error: "project docs are not supported by this plugin" };
      return { docs: await reader.sessions.projectDocs!(query.workspace) };
    }
    const result = await fromOwner(all, query.pluginId, source => source.sessions.read?.(query.workspace, query.sessionId, {
      offsetBytes: query.offsetBytes,
      limitBytes: query.limitBytes,
      ...(query.tail !== undefined && { tail: query.tail }),
    }));
    if (!result) return { error: "session reads are not supported by this plugin" };
    return { ...result, workspace: query.workspace };
  } catch (error) {
    return errorBody(error);
  }
}

// Fire-and-forget wrapper for the socket receive loop: the query is handled
// off the synchronous message path and its result sent when ready. Ordering
// between concurrent queries is not guaranteed and not needed — responses are
// correlated by requestId alone.
export function dispatchContextQuery(
  requestId: string,
  query: ContextQuery,
  options: ContextQueryHandlerOptions,
  send: (body: ContextResultBody) => void,
): void {
  handleContextQuery(query, options).then(
    body => send(body),
    error => {
      // handleContextQuery never rejects, but keep the socket loop safe even
      // if a future regression changes that.
      logError(`context query ${requestId}`, error);
      send(errorBody(error));
    },
  );
}

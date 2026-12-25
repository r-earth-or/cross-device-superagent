import { Type } from "typebox";
import { nativeSessionIdSchema } from "../../protocol/index.js";
import { SESSION_APPEND_CAPABILITY, SESSION_SEARCH_CAPABILITY, type ContextQuery, type ContextResultBody } from "../../protocol/worker-ws.js";
import { errorMessage } from "../../shared/diagnostics.js";
import { readGraph } from "../coordination/graph-io.js";
import type { CenterStore } from "../store.js";
import type { ExtraToolSpec } from "../watcher.js";

export type WorkerContextQuery = (workerId: string, query: ContextQuery) => Promise<ContextResultBody>;

export function nativeSessionsTool(store: CenterStore, queryContext: WorkerContextQuery): ExtraToolSpec {
  return {
    name: "superagent_sessions",
    label: "Inspect existing device sessions",
    description: "Discover sessions in a workspace. A short keyword searches titles and, on supported workers, goals, prompts, compaction summaries and recent messages. Follow nextOffset with offset for more candidates. incomplete means some content could not be checked. Verify a match by reading it with pluginId and sessionId. Activity is the latest worker observation, never proof of completion.",
    parameters: Type.Object({
      workerId: Type.String({ minLength: 1, maxLength: 64 }),
      workspace: Type.String({ minLength: 1, maxLength: 4096 }),
      pluginId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1024 })),
      sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const { workerId, workspace, pluginId, keyword, sessionId } = params;
      const result = (body: unknown, isError = false) => ({
        content: [{ type: "text" as const, text: JSON.stringify(body) }],
        isError,
      });
      if (typeof workerId !== "string" || typeof workspace !== "string" ||
          (sessionId !== undefined && (typeof pluginId !== "string" || !nativeSessionIdSchema.safeParse(sessionId).success))) {
        return result({ error: "Choose a worker and workspace. Reading one session requires its pluginId and sessionId." }, true);
      }
      const worker = store.getWorker(workerId);
      const plugins = worker?.plugins.filter(plugin => (!pluginId || pluginId === plugin.id) &&
        plugin.capabilities.includes("context") && !store.isPluginDisabled(workerId, plugin.id) &&
        plugin.contexts?.some(context => context.path === workspace && context.readable));
      if (!worker?.online || !plugins?.length) {
        return result({ error: "Choose an online device with an enabled plugin declaring this readable workspace." }, true);
      }
      try {
        if (typeof sessionId === "string" && typeof pluginId === "string") {
          const body = await queryContext(workerId, { kind: "read_session", workspace, pluginId, sessionId, tail: true, limitBytes: 32_768 });
          if ("error" in body) return result(body, true);
          return "excerpt" in body && body.sessionId === sessionId && body.workspace === workspace
            ? result({ sessionId, pluginId, workspace, excerpt: body.excerpt, truncated: body.truncated })
            : result({ error: "Unexpected response from the device." }, true);
        }
        const body = await queryContext(workerId, { kind: "list_sessions", workspace });
        if ("error" in body) return result(body, true);
        if (!("sessions" in body)) return result({ error: "Unexpected response from the device." }, true);
        const term = typeof keyword === "string" ? keyword.trim() : "";
        const normalized = term.normalize("NFKC").toLowerCase();
        const offset = typeof params.offset === "number" ? params.offset : 0;
        const candidates = body.sessions.flatMap(session => {
          const plugin = session.pluginId
            ? plugins.find(candidate => candidate.id === session.pluginId)
            : (plugins.length === 1 ? plugins[0] : undefined);
          if (!plugin) return [];
          const titleMatch = Boolean(term && session.title?.normalize("NFKC").toLowerCase().includes(normalized));
          return [{ session, plugin, titleMatch, matchedBy: titleMatch ? "title" : "" }];
        }).sort((a, b) => Number(b.titleMatch) - Number(a.titleMatch) || (b.session.updatedAt === "unknown" ? "" : b.session.updatedAt).localeCompare(a.session.updatedAt === "unknown" ? "" : a.session.updatedAt));
        const page = candidates.slice(offset, offset + (term ? 12 : 30));
        let incomplete = 0;
        if (term) await Promise.all(plugins.map(async plugin => {
          const targets = page.filter(c => c.plugin.id === plugin.id && !c.titleMatch);
          if (!targets.length) return;
          if (!plugin.capabilities.includes(SESSION_SEARCH_CAPABILITY)) {
            incomplete += targets.length;
            return;
          }
          try {
            const answer = await queryContext(workerId, {
              kind: "search_sessions", workspace, pluginId: plugin.id, keyword: term,
              candidates: targets.map(({ session: { sessionId, updatedAt, sizeBytes } }) => ({ sessionId, updatedAt, sizeBytes })),
            });
            if (!("matches" in answer)) { incomplete += targets.length; return; }
            incomplete += answer.incomplete.length;
            for (const target of targets) {
              target.matchedBy = answer.matches.find(m => m.sessionId === target.session.sessionId)?.field ?? "";
            }
          } catch { incomplete += targets.length; }
        }));
        const sessions = page.filter(c => !term || c.matchedBy).map(({ session, plugin, matchedBy }) => {
          const history = store.dispatchesForSession(workerId, plugin.id, session.sessionId);
          const latest = history.find(item => item.bindingId) ?? history[0];
          const root = latest && readGraph(store, latest.taskId);
          const active = history.find(item => ["pending", "claimed", "started", "execution_unknown"].includes(item.status));
          const status = active?.status ??
            (history[0]?.status === "waiting" ? "waiting" : "idle");
          const canAppend = status === "idle" && session.resumable &&
            plugin.capabilities.includes(SESSION_APPEND_CAPABILITY) &&
            plugin.capabilities.includes("resume") && plugin.capabilities.includes("reply") &&
            plugin.contexts?.some(context => context.path === workspace && context.resumable);
          return {
            sessionId: session.sessionId, pluginId: plugin.id, title: session.title, updatedAt: session.updatedAt,
            ...(matchedBy && { matchedBy }),
            activity: active && store.runActivity({ ...active, workerId }),
            canRead: !plugin.providerId || plugin.capabilities.includes("session_read"),
            canAppend: Boolean(canAppend), status, ...(root && { taskId: root.rootId, taskStatus: store.getTask(root.rootId)?.status }),
          };
        });
        const next = offset + page.length;
        return result({ workerId, workspace, total: term ? sessions.length : candidates.length, sessions,
          ...(term && { scanned: page.length, incomplete }),
          ...(next < candidates.length && { nextOffset: next }) });
      } catch (error) {
        return result({ error: errorMessage(error) }, true);
      }
    },
  };
}

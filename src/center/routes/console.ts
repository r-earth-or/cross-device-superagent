import { existsSync, readdirSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { uuidSchema } from "../../protocol/index.js";
import {
  consoleHistoryQuerySchema, consoleMessageSchema,
  supplementSchema, taskListQuerySchema, type MessageAttachment,
} from "../../protocol/console.js";
import type { PortForwardSlotInfo } from "../port-pool.js";
import type { CenterStore } from "../store.js";
import type { PiBridge } from "../pi.js";
import { json, readBody } from "../http-helpers.js";
import { classifyOutputFile, webOutputId, type AggregatedOutput, type OutputRegistry } from "../outputs.js";
import { resolveUpload, saveUpload, UploadError, UPLOADS_DIR } from "../uploads.js";

export interface ConsoleRouteContext {
  store: CenterStore;
  pi: PiBridge;
  workspaceDir: string;
  outputs: OutputRegistry;
  filterOutputs?(outMap: Map<string, AggregatedOutput>): Promise<void>;
  listProxySlots(): PortForwardSlotInfo[];
  refreshConsole(): void;
}

function safeDecodeOutputUrl(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function collectOutputsFromText(
  text: string,
  createdAt: string,
  source: "chat" | "task",
  deviceNames: Map<string, string>,
  workerHost: Map<string, string>,
  outMap: Map<string, AggregatedOutput>,
): void {
  const urlRe = /(?:sa-file:\/\/|sa-port:\/\/|\/console\/(?:files|proxy)\/)[^\s<>"'`\])]+/g;
  for (const m of text.matchAll(urlRe)) {
    const raw = m[0].replace(/[.,;:!?。，；：！？]+$/, "");
    const fMatch = /^sa-file:\/\/([a-zA-Z0-9._-]+)\/(.+)$/.exec(raw);
    if (fMatch) {
      const workerId = safeDecodeOutputUrl(fMatch[1] ?? "");
      let filePath = safeDecodeOutputUrl(fMatch[2] ?? "");
      if (!workerId || !filePath) continue;
      if (workerId !== "center" && !filePath.startsWith("/") && !filePath.startsWith("~/") && !/^[a-zA-Z]:[\\/]/.test(filePath)) filePath = `/${filePath}`;
      const fileKind = classifyOutputFile(filePath);
      if (fileKind === "image") continue;
      const key = `file:${workerId}:${filePath}`;
      if (outMap.has(key)) continue;
      const devLabel = workerId === "center" ? "主工作区" : (deviceNames.get(workerId) ?? workerHost.get(workerId) ?? workerId);
      outMap.set(key, {
        id: key,
        kind: "file",
        title: path.posix.basename(filePath.replace(/\\/g, "/")) || filePath,
        subtitle: `${devLabel} · ${filePath}`,
        workerId,
        path: filePath,
        fileKind,
        createdAt,
        source,
      });
      continue;
    }
    const pMatch = /^sa-port:\/\/([a-zA-Z0-9._-]+):(\d{1,5})(\/.*)?$/.exec(raw);
    if (pMatch) {
      const workerId = safeDecodeOutputUrl(pMatch[1] ?? "");
      const port = Number(pMatch[2]);
      const subPath = pMatch[3] || "/";
      if (!workerId || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const key = webOutputId(workerId, port, subPath);
      if (outMap.has(key)) continue;
      const devLabel = workerId === "center" ? "主工作区" : (deviceNames.get(workerId) ?? workerHost.get(workerId) ?? workerId);
      outMap.set(key, {
        id: key,
        kind: "web",
        title: `${devLabel}:${port}`,
        subtitle: `${devLabel} · 端口 ${port}${subPath}`,
        workerId,
        port,
        path: subPath,
        createdAt,
        source,
      });
      continue;
    }
    const cfMatch = /^\/console\/files\/([^/?#]+)(?:\/([^?#]*)|\?path=([^&#]+))/.exec(raw);
    if (cfMatch) {
      const workerId = safeDecodeOutputUrl(cfMatch[1] ?? "");
      const rawSeg = cfMatch[2] ?? "";
      const filePath = safeDecodeOutputUrl(cfMatch[3] ?? (rawSeg ? (/^[a-zA-Z]:[\\/]/.test(rawSeg) ? rawSeg : `/${rawSeg}`) : ""));
      if (!workerId || !filePath) continue;
      const fileKind = classifyOutputFile(filePath);
      if (fileKind === "image") continue;
      const key = `file:${workerId}:${filePath}`;
      if (outMap.has(key)) continue;
      const devLabel = workerId === "center" ? "主工作区" : (deviceNames.get(workerId) ?? workerHost.get(workerId) ?? workerId);
      outMap.set(key, {
        id: key,
        kind: "file",
        title: path.posix.basename(filePath.replace(/\\/g, "/")) || filePath,
        subtitle: `${devLabel} · ${filePath}`,
        workerId,
        path: filePath,
        fileKind,
        createdAt,
        source,
      });
      continue;
    }
    const cpMatch = /^\/console\/proxy\/([^/?#]+)\/(\d{1,5})(\/.*)?$/.exec(raw);
    if (cpMatch) continue;
  }
}

function listWorkspaceOutputs(workspaceDir: string, outMap: Map<string, AggregatedOutput>): void {
  if (!existsSync(workspaceDir)) return;
  const collected: Array<{ rel: string; fileKind: "pdf" | "docx" | "markdown" | "text" | "binary"; mtimeMs: number; iso: string }> = [];
  const walk = (dir: string, relBase: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      // Input attachments and internal dream memory are available in their own views.
      if (depth === 0 && [UPLOADS_DIR, "memory"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        const fileKind = classifyOutputFile(rel);
        if (fileKind === "image") continue;
        try {
          const st = statSync(full);
          collected.push({ rel, fileKind, mtimeMs: st.mtimeMs, iso: st.mtime.toISOString() });
        } catch {
          // ignore vanished file
        }
      }
    }
  };
  walk(workspaceDir, "", 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of collected.slice(0, 30)) {
    const key = `file:center:${item.rel}`;
    if (outMap.has(key)) continue;
    outMap.set(key, {
      id: key,
      kind: "file",
      title: path.posix.basename(item.rel) || item.rel,
      subtitle: `主工作区 · ${item.rel}`,
      workerId: "center",
      path: item.rel,
      fileKind: item.fileKind,
      createdAt: item.iso,
      source: "workspace",
    });
  }
}

/**
 * The /console/* API: the overview, the main-conversation history, free-text
 * user messages and the product task operations (list, cancel, archive,
 * supplement). Authentication and the web-session checks happen in the server
 * bootstrap before these handlers run.
 * Returns true when the request was handled.
 */
export async function handleConsoleRoute(
  ctx: ConsoleRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  url: URL,
): Promise<boolean> {
  const { store, pi } = ctx;
  if (method === "GET" && segments.length === 1) {
    const deviceNames = store.getDeviceNames();
    const workers = store.listWorkers().map(worker => {
      const displayName = deviceNames.get(worker.workerId);
      return displayName ? { ...worker, displayName } : worker;
    });
    const workerById = new Map(workers.map(worker => [worker.workerId, worker]));
    const questions: Array<ReturnType<PiBridge["dialogue"]>["questions"][number] & { taskId: string }> = [];
    const tasks = store.listRootTasks().map(task => {
      const pending = pi.dialogue(task.taskId).questions;
      questions.push(...pending.map(question => ({ ...question, taskId: task.taskId })));
      const sessions = store.sessionsForRootTask(task.taskId).map(session => {
        const w = workerById.get(session.workerId);
        return {
          ...session,
          hostname: (w && "displayName" in w && typeof w.displayName === "string" ? w.displayName : undefined) ?? w?.hostname ?? session.workerId,
        };
      });
      return {
        ...task, archived: task.archivedAt !== null, sessions,
        pendingQuestionCount: pending.filter(question => !question.replyPending).length,
        ...(pi.watcherStatus(task.taskId) && { watcher: pi.watcherStatus(task.taskId) }),
      };
    });
    json(res, 200, {
      agent: { ready: pi.ready, busy: pi.busy, sessionId: pi.sessionId, unavailableReason: pi.unavailableReason },
      workers, tasks,
      questions: questions.sort((left, right) => left.sequence - right.sequence)
        .map(({ sequence: _sequence, ...question }) => question),
      counts: {
        onlineWorkers: workers.filter(worker => worker.online).length,
        runningTasks: tasks.filter(task => ["pending", "dispatched", "running"].includes(task.status)).length,
        pendingQuestions: questions.filter(question => !question.replyPending).length,
      },
    });
    return true;
  }
  if (method === "POST" && segments.length === 3 && segments[1] === "agent" && segments[2] === "interrupt") {
    const outcome = await pi.interruptMain();
    ctx.refreshConsole();
    json(res, 200, outcome);
    return true;
  }
  if (method === "GET" && segments.length === 2 && segments[1] === "outputs") {
    const deviceNames = store.getDeviceNames();
    const workerHost = new Map(store.listWorkers().map(w => [w.workerId, w.hostname]));
    const outMap = new Map(ctx.outputs.list().map(output => [output.id, output]));

    for (const slot of ctx.listProxySlots()) {
      const devLabel = slot.workerId === "center"
        ? "主工作区"
        : (deviceNames.get(slot.workerId) ?? workerHost.get(slot.workerId) ?? slot.workerId);
      const key = webOutputId(slot.workerId, slot.port);
      if (outMap.has(key)) continue;
      outMap.set(key, {
        id: key,
        kind: "web",
        title: `${devLabel}:${slot.port}`,
        subtitle: `${devLabel} · 端口 ${slot.port} (运行中)`,
        workerId: slot.workerId,
        port: slot.port,
        path: "/",
        createdAt: slot.lastActiveAt,
        source: "proxy",
      });
    }

    const history = store.consoleHistory({ limit: 200 });
    for (let i = history.messages.length - 1; i >= 0; i--) {
      const msg = history.messages[i]!;
      if (msg.role === "assistant") collectOutputsFromText(msg.text, msg.createdAt, "chat", deviceNames, workerHost, outMap);
    }

    for (const task of store.listRootTasks().slice(0, 50)) {
      if (task.summary) {
        collectOutputsFromText(task.summary, task.updatedAt, "task", deviceNames, workerHost, outMap);
      }
    }

    listWorkspaceOutputs(ctx.workspaceDir, outMap);
    if (ctx.filterOutputs) await ctx.filterOutputs(outMap);
    const outputs = [...outMap.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    json(res, 200, { outputs });
    return true;
  }
  if (method === "GET" && segments.length === 2 && segments[1] === "history") {
    const params = [...url.searchParams];
    if (new Set(params.map(([key]) => key)).size !== params.length) {
      json(res, 400, { error: "duplicate history parameter" });
      return true;
    }
    const parsed = consoleHistoryQuerySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success) {
      json(res, 400, { error: "invalid history query" });
      return true;
    }
    json(res, 200, store.consoleHistory(parsed.data));
    return true;
  }
  if (method === "POST" && segments.length === 2 && segments[1] === "uploads") {
    // Raw request body; the file name rides in the query so any byte content
    // (images, PDFs, archives) uploads without multipart parsing.
    const name = url.searchParams.get("name") ?? "";
    if (!name.trim() || name.length > 512) {
      req.resume();
      json(res, 400, { error: "upload requires a file name" });
      return true;
    }
    try {
      json(res, 201, await saveUpload(ctx.workspaceDir, req, name));
    } catch (error) {
      if (!(error instanceof UploadError)) throw error;
      json(res, error.status, { error: error.message });
    }
    return true;
  }
  if (method === "POST" && segments.length === 2 && segments[1] === "messages") {
    const parsed = consoleMessageSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid console message", issues: parsed.error.issues });
      return true;
    }
    const { attachments: ids, ...message } = parsed.data;
    const attachments = (ids ?? []).map(id => resolveUpload(ctx.workspaceDir, id));
    if (attachments.some(attachment => !attachment)) {
      json(res, 400, { error: "unknown attachment" });
      return true;
    }
    const receipt = pi.postMessage({
      ...message,
      ...(attachments.length && { attachments: attachments as MessageAttachment[] }),
    });
    if (!receipt.ok) {
      json(res, receipt.status, { error: receipt.error });
      return true;
    }
    const { ok: _ok, ...body } = receipt;
    json(res, 202, body);
    return true;
  }
  if (method === "GET" && segments.length === 2 && segments[1] === "tasks") {
    const params = [...url.searchParams];
    if (new Set(params.map(([key]) => key)).size !== params.length) {
      json(res, 400, { error: "duplicate task query parameter" });
      return true;
    }
    const parsed = taskListQuerySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success) {
      json(res, 400, { error: "invalid task query" });
      return true;
    }
    const tasks = store.listTasksFiltered({
      status: parsed.data.status,
      archived: parsed.data.archived === undefined ? undefined : parsed.data.archived === "true",
      q: parsed.data.q,
    }).map(task => ({
      taskId: task.taskId, text: task.text, status: task.status, summary: task.summary,
      createdAt: task.createdAt, updatedAt: task.updatedAt,
      archived: task.archivedAt !== null,
    }));
    json(res, 200, { tasks });
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[1] === "tasks") {
    const taskId = segments[2];
    const action = segments[3];
    if (!uuidSchema.safeParse(taskId).success) {
      json(res, 404, { error: "unknown task" });
      return true;
    }
    if (action === "cancel") {
      const outcome = pi.cancelTask(taskId);
      if (!outcome.ok) {
        json(res, outcome.status, { error: outcome.error });
        return true;
      }
      // The cancel intent is durable; the socket push happens inside the
      // bridge. A reconnecting worker replays outstanding cancels on
      // registration.
      ctx.refreshConsole();
      json(res, 200, { taskId, cancelled: true, alreadyCancelled: outcome.alreadyCancelled });
      return true;
    }
    if (action === "archive" || action === "unarchive") {
      if (!store.getTask(taskId) || store.isChildTask(taskId)) {
        json(res, 404, { error: "unknown task" });
        return true;
      }
      store.setArchived(taskId, action === "archive");
      if (action === "archive") void pi.retireWatcher(taskId);
      ctx.refreshConsole();
      json(res, 200, { taskId, archived: action === "archive" });
      return true;
    }
    if (action === "supplement") {
      const parsed = supplementSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        json(res, 400, { error: "invalid supplement body", issues: parsed.error.issues });
        return true;
      }
      if (!store.getTask(taskId) || store.isChildTask(taskId)) {
        json(res, 404, { error: "unknown root task" });
        return true;
      }
      const receipt = pi.postMessage({
        requestId: parsed.data.requestId, text: parsed.data.text, taskId, source: "supplement",
      });
      if (!receipt.ok) {
        json(res, receipt.status, { error: receipt.error });
        return true;
      }
      const { ok: _ok, ...body } = receipt;
      json(res, 202, body);
      return true;
    }
  }
  // GET /console/tasks/:id — the console task detail shares its response
  // assembly with the CLI route; it is handled there.
  return false;
}

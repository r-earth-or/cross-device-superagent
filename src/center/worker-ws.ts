import { randomUUID } from "node:crypto";
import type { FsListing } from "../shared/fs-list.js";
import type { Server } from "node:http";
import { PassThrough, type Readable } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { nameSchema, type Dispatch, type Report } from "../protocol/index.js";
import {
  FILE_TRANSFER_MAX_BYTES, WORKER_SOCKET_ID_HEADER, WORKER_SOCKET_MAX_PAYLOAD, WORKER_SOCKET_PATH,
  LEASE_SUPERVISION_CAPABILITY, RUN_ACTIVITY_CAPABILITY, SESSION_APPEND_CAPABILITY, WS_STREAM_CHUNK_BYTES, workerMessageSchema,
  type CenterMessage, type ContextQuery, type ContextResultBody, type PluginCommand, type PluginResultBody, type RunQuestionBody, type SessionDigest, type WorkerRelease, type WorkerUpdateResultBody,
} from "../protocol/worker-ws.js";
import { logError } from "../shared/diagnostics.js";
import { safeWsCloseCode, truncateWsCloseReason } from "../shared/http.js";
import type { CenterStore, DispatchRow, ReportRow } from "./store.js";
import { registerWebSocketUpgrade } from "./console-events.js";

interface WorkerSocketOptions {
  authorize(workerId: string, token: string): boolean;
  onRegistered?(workerId: string): void;
  onVisibleChange?(): void;
  onStarted?(taskId: string, dispatchId: string): void;
  onRunQuestion?(workerId: string, body: RunQuestionBody): void;
  onResult?(taskId: string, dispatchId: string): void;
  onReport?(row: ReportRow): void;
  /** Optional policy gate checked before persisting a report; returning a reason sends an error frame instead. */
  validateReport?(workerId: string, body: Report): string | null;
  onContextResult?(requestId: string, body: ContextResultBody): void;
  /** Periodic session-list digest from a registered worker. */
  onSessionDigest?(workerId: string, digest: SessionDigest): void;
  /**
   * Bytes of one user attachment, for delivery to the worker that owns a
   * dispatch listing it. null when the upload no longer exists.
   */
  openAttachment?(attachmentId: string): { size: number; stream: NodeJS.ReadableStream & { destroy(): void } } | null;
  /** Deadline for a center-initiated context_query (default 10s). */
  contextQueryTimeoutMs?: number;
}

export const CONTEXT_QUERY_TIMEOUT_MS = 10_000;
/** Installing downloads and verifies a package on the device: allow for slow links. */
export const PLUGIN_COMMAND_TIMEOUT_MS = 180_000;

/** A failed center-side context query. `code` drives the HTTP mapping. */
export class ContextQueryError extends Error {
  readonly code: "offline" | "timeout";
  constructor(code: "offline" | "timeout", message: string) {
    super(message);
    this.name = "ContextQueryError";
    this.code = code;
  }
}

export class TunnelError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TunnelError";
    this.status = status;
  }
}

export interface FileHead {
  size: number;
  name: string;
  mime: string;
}

export interface OpenedFileStream {
  head: FileHead;
  stream: PassThrough;
  abort(): void;
}

export interface ProxyResponseStream {
  status: number;
  headers: Array<[string, string]>;
  stream: PassThrough;
  abort(): void;
}

export interface ProxyWebSocketTunnel {
  protocol?: string;
  send(data: Buffer, binary: boolean): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: Buffer, binary: boolean) => void): void;
  onClose(handler: (code?: number, reason?: string) => void): void;
}

interface PendingQuery {
  workerId: string;
  resolve(body: ContextResultBody): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

interface PendingFile {
  workerId: string;
  stream: PassThrough | null;
  settledHead: boolean;
  timer: NodeJS.Timeout;
  resolve(res: OpenedFileStream): void;
  reject(err: Error): void;
  abort(): void;
}

interface PendingProxy {
  workerId: string;
  stream: PassThrough | null;
  settledHead: boolean;
  timer: NodeJS.Timeout;
  resolve(res: ProxyResponseStream): void;
  reject(err: Error): void;
  abort(): void;
}

interface PendingWs {
  workerId: string;
  opened: boolean;
  timer: NodeJS.Timeout;
  resolve(tunnel: ProxyWebSocketTunnel): void;
  reject(err: Error): void;
  onMessage?: (data: Buffer, binary: boolean) => void;
  onClose?: (code?: number, reason?: string) => void;
  fragments?: { chunks: Buffer[]; bytes: number; binary: boolean };
}

interface Peer {
  workerId: string;
  registered: boolean;
  alive: boolean;
}

function dispatchPayload(row: DispatchRow): Dispatch {
  return {
    dispatchId: row.dispatchId,
    taskId: row.taskId,
    pluginId: row.pluginId,
    goal: row.goal,
    ...(row.brief && { brief: row.brief }),
    ...(row.resumeBindingId && { resumeBindingId: row.resumeBindingId }),
    ...(row.nativeSessionId && { nativeSessionId: row.nativeSessionId }),
    ...(row.attachments?.length && { attachments: row.attachments }),
  };
}

/** Pause an outgoing stream while this much is still queued on the socket. */
const ATTACHMENT_BUFFER_HIGH = 8 * 1024 * 1024;

export function attachWorkerSockets(server: Server, store: CenterStore, options: WorkerSocketOptions) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: WORKER_SOCKET_MAX_PAYLOAD });
  const peers = new Map<WebSocket, Peer>();
  const online = new Map<string, WebSocket>();
  const isOnline = (workerId: string): boolean => online.get(workerId)?.readyState === WebSocket.OPEN;
  store.setWorkerPresence(isOnline);
  const pendingQueries = new Map<string, PendingQuery>();
  const pendingFiles = new Map<string, PendingFile>();
  const pendingProxies = new Map<string, PendingProxy>();
  const pendingWs = new Map<string, PendingWs>();
  const pendingFs = new Map<string, { workerId: string; resolve(listing: FsListing): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const settleFs = (requestId: string) => {
    const pending = pendingFs.get(requestId);
    if (!pending) return undefined;
    pendingFs.delete(requestId);
    clearTimeout(pending.timer);
    return pending;
  };
  const queryTimeoutMs = options.contextQueryTimeoutMs ?? CONTEXT_QUERY_TIMEOUT_MS;
  const pendingPlugins = new Map<string, { workerId: string; resolve(body: PluginResultBody | WorkerUpdateResultBody): void; reject(err: Error): void; timer: NodeJS.Timeout }>();
  const settlePlugin = (requestId: string) => {
    const pending = pendingPlugins.get(requestId);
    if (!pending) return undefined;
    pendingPlugins.delete(requestId);
    clearTimeout(pending.timer);
    return pending;
  };

  const settleQuery = (requestId: string): PendingQuery | undefined => {
    const pending = pendingQueries.get(requestId);
    if (!pending) return undefined;
    pendingQueries.delete(requestId);
    clearTimeout(pending.timer);
    return pending;
  };

  function failPendingFile(requestId: string, err: Error): void {
    const pending = pendingFiles.get(requestId);
    if (!pending) return;
    pendingFiles.delete(requestId);
    clearTimeout(pending.timer);
    if (!pending.settledHead) {
      pending.settledHead = true;
      pending.reject(err);
    } else {
      pending.stream?.destroy(err);
    }
  }

  function failPendingProxy(requestId: string, err: Error): void {
    const pending = pendingProxies.get(requestId);
    if (!pending) return;
    pendingProxies.delete(requestId);
    clearTimeout(pending.timer);
    if (!pending.settledHead) {
      pending.settledHead = true;
      pending.reject(err);
    } else {
      pending.stream?.destroy(err);
    }
  }

  function failPendingWs(requestId: string, err: Error): void {
    const pending = pendingWs.get(requestId);
    if (!pending) return;
    pendingWs.delete(requestId);
    clearTimeout(pending.timer);
    pending.fragments = undefined;
    if (!pending.opened) {
      pending.opened = true;
      pending.reject(err);
    } else {
      pending.onClose?.(1006, truncateWsCloseReason(err.message));
    }
  }

  function rejectQueries(workerId: string | null, err: () => ContextQueryError): void {
    for (const [requestId, pending] of [...pendingQueries]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      settleQuery(requestId)?.reject(err());
    }
    for (const [requestId, pending] of [...pendingFiles]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      const e = err();
      failPendingFile(requestId, new TunnelError(503, e.message));
    }
    for (const [requestId, pending] of [...pendingFs]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      settleFs(requestId)?.reject(new TunnelError(503, err().message));
    }
    for (const [requestId, pending] of [...pendingPlugins]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      settlePlugin(requestId)?.reject(err());
    }
    for (const [requestId, pending] of [...pendingProxies]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      const e = err();
      failPendingProxy(requestId, new TunnelError(503, e.message));
    }
    for (const [requestId, pending] of [...pendingWs]) {
      if (workerId !== null && pending.workerId !== workerId) continue;
      const e = err();
      failPendingWs(requestId, new TunnelError(503, e.message));
    }
  }

  const releaseUpgrade = registerWebSocketUpgrade(server, WORKER_SOCKET_PATH, (req, socket, head) => {
    const workerId = nameSchema.safeParse(req.headers[WORKER_SOCKET_ID_HEADER]);
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1].trim();
    if (!token || !workerId.success || !options.authorize(workerId.data, token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      peers.set(ws, { workerId: workerId.data, registered: false, alive: true });
      sockets.emit("connection", ws);
    });
  });

  const send = (connection: WebSocket, message: CenterMessage) => {
    if (connection.readyState === WebSocket.OPEN) {
      connection.send(JSON.stringify(message), err => {
        if (err) connection.terminate();
      });
    }
  };

  function notify(workerId?: string): void {
    for (const [id, ws] of online) {
      if ((workerId && workerId !== id) || ws.readyState !== WebSocket.OPEN) continue;
      for (const row of store.pendingPush(id)) {
        if (store.reservePush(id, row.dispatchId)) {
          send(ws, { type: "dispatch", body: dispatchPayload(row), replay: false });
          options.onVisibleChange?.();
        }
      }
    }
  }

  // Push outstanding cancellations to one worker. Durable intent lives in
  // cancel_requested_at, so a reconnect replays every unresolved cancel.
  function notifyCancel(workerId: string): void {
    const ws = online.get(workerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const row of store.pendingCancels(workerId)) {
      send(ws, { type: "cancel", dispatchId: row.dispatchId });
    }
  }

  function notifyCancelDispatch(workerId: string, dispatchId: string): void {
    const ws = online.get(workerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    send(ws, { type: "cancel", dispatchId });
  }

  /** True when the frame was handed to an open socket (not a delivery receipt). */
  function notifyLeaseRenew(workerId: string, dispatchId: string): boolean {
    const ws = online.get(workerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    send(ws, { type: "lease_renew", dispatchId });
    return true;
  }

  function notifySteer(workerId: string, dispatchId: string, steerId: string, message: string): boolean {
    const ws = online.get(workerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    send(ws, { type: "steer", dispatchId, steerId, message });
    return true;
  }

  function notifyQuestionAnswer(
    workerId: string, dispatchId: string, questionId: string, text: string, approved?: boolean,
  ): boolean {
    const ws = online.get(workerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    send(ws, { type: "question_answer", dispatchId, questionId, text, ...(approved !== undefined && { approved }) });
    return true;
  }

  // Attachment deliveries in flight, keyed by the worker's requestId.
  const activeAttachments = new Map<string, { workerId: string; ws: WebSocket; destroy(): void }>();

  /**
   * Stream one attachment to the worker that owns the dispatch listing it.
   * The dispatch row is the authorization: a worker can only pull files the
   * watcher attached to its own dispatches.
   */
  function serveAttachment(ws: WebSocket, workerId: string, requestId: string, dispatchId: string, attachmentId: string): void {
    const fail = (status: number, message: string) => send(ws, { type: "attachment_error", requestId, status, message });
    if (activeAttachments.has(requestId)) return fail(409, "duplicate attachment request");
    const row = store.getDispatch(dispatchId);
    const listed = row?.attachments?.find(attachment => attachment.id === attachmentId);
    if (!row || row.workerId !== workerId || !listed) return fail(403, "attachment is not part of a dispatch for this worker");
    const opened = options.openAttachment?.(attachmentId);
    if (!opened) return fail(404, "attachment is no longer available on the center");
    if (opened.size !== listed.size) {
      opened.stream.destroy();
      return fail(409, "attachment changed on the center");
    }
    const { stream } = opened;
    let seq = 0;
    let done = false;
    const finish = () => {
      done = true;
      activeAttachments.delete(requestId);
    };
    activeAttachments.set(requestId, { workerId, ws, destroy: () => { finish(); stream.destroy(); } });
    send(ws, { type: "attachment_head", requestId, size: opened.size });
    const drain = () => {
      if (done) return;
      if (ws.readyState !== WebSocket.OPEN) {
        finish();
        stream.destroy();
      } else if (ws.bufferedAmount > ATTACHMENT_BUFFER_HIGH) {
        setTimeout(drain, 20);
      } else {
        stream.resume();
      }
    };
    stream.on("data", chunk => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < buf.length; offset += WS_STREAM_CHUNK_BYTES) {
        send(ws, { type: "attachment_chunk", requestId, seq: seq++, data: buf.subarray(offset, offset + WS_STREAM_CHUNK_BYTES).toString("base64") });
      }
      if (ws.bufferedAmount > ATTACHMENT_BUFFER_HIGH) {
        stream.pause();
        setTimeout(drain, 20);
      }
    });
    stream.on("end", () => {
      if (done) return;
      finish();
      send(ws, { type: "attachment_end", requestId });
    });
    stream.on("error", error => {
      if (done) return;
      finish();
      logError(`delivering attachment ${attachmentId}`, error);
      fail(500, "attachment read failed on the center");
    });
  }

  sockets.on("connection", ws => {
    const peer = peers.get(ws)!;
    const workerId = peer.workerId;
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => { peer.alive = true; });
    ws.on("close", () => {
      peers.delete(ws);
      for (const active of [...activeAttachments.values()]) if (active.ws === ws) active.destroy();
      if (online.get(workerId) === ws) {
        online.delete(workerId);
        store.setRunActivity(workerId, []);
        rejectQueries(workerId, () => new ContextQueryError("offline", `worker ${workerId} disconnected`));
        options.onVisibleChange?.();
      }
    });
    ws.on("message", (raw, binary) => {
      let rawMessage: { type?: unknown; requestId?: unknown } | undefined;
      try {
        if (binary) throw new Error("binary worker event");
        const decoded: unknown = JSON.parse(raw.toString());
        if (decoded && typeof decoded === "object") rawMessage = decoded as { type?: unknown; requestId?: unknown };
        const event = workerMessageSchema.parse(decoded);
        if (!peer.registered) {
          if (event.type !== "register" || event.body.workerId !== workerId) {
            ws.close(1008, "registration identity mismatch");
            return;
          }
          store.upsertWorker(event.body);
          const previous = online.get(workerId);
          online.set(workerId, ws);
          peer.registered = true;
          previous?.terminate();
          store.setRunActivity(workerId, []);
          const activity = Boolean(event.body.workerCapabilities?.includes(RUN_ACTIVITY_CAPABILITY)) ||
            event.body.plugins.some(plugin => plugin.capabilities.includes(RUN_ACTIVITY_CAPABILITY));
          const lease = Boolean(event.body.workerCapabilities?.includes(LEASE_SUPERVISION_CAPABILITY)) ||
            event.body.plugins.some(plugin => plugin.capabilities.includes(LEASE_SUPERVISION_CAPABILITY));
          send(ws, { type: "registered", ...(activity && { runActivity: true as const }), ...(lease && { leaseSupervision: true as const }) });
          for (const row of store.pushesToReconcile(workerId, event.body.journalEpoch)) {
            if (row.nativeSessionId && !event.body.plugins.some(plugin =>
              plugin.id === row.pluginId && plugin.capabilities.includes(SESSION_APPEND_CAPABILITY))) continue;
            send(ws, { type: "dispatch", body: dispatchPayload(row), replay: row.replayOnly });
          }
          notifyCancel(workerId);
          notify(workerId);
          options.onVisibleChange?.();
          options.onRegistered?.(workerId);
          return;
        }
        if (online.get(workerId) !== ws) return;
        if (event.type === "register") {
          ws.close(1008, "already registered");
          return;
        }
        if (event.type === "heartbeat") {
          store.touchWorker(workerId);
          store.setRunActivity(workerId, event.runs ?? []);
          return;
        }
        if (event.type === "run_question") {
          options.onRunQuestion?.(workerId, event.body);
          return;
        }
        if (event.type === "run_progress") {
          if (store.appendRunProgress(workerId, event.body)) {
            options.onVisibleChange?.();
          }
          return;
        }
        if (event.type === "report") {
          const rejection = options.validateReport?.(workerId, event.body);
          if (rejection) {
            send(ws, { type: "error", eventId: event.eventId, message: rejection });
            return;
          }
          const outcome = store.saveReport(event.body, workerId);
          if (outcome.ok) {
            send(ws, { type: "report_receipt", eventId: event.eventId, body: {
              status: "saved", reportId: event.body.reportId, receivedAt: outcome.receivedAt, duplicate: outcome.duplicate,
            } });
            if (!outcome.duplicate) {
              options.onVisibleChange?.();
              options.onReport?.(outcome.row);
            }
          } else {
            send(ws, { type: "error", eventId: event.eventId, message: outcome.error });
          }
          return;
        }

        if (event.type === "session_digest") {
          options.onSessionDigest?.(workerId, event.body);
          return;
        }

        // context_result carries no dispatchId; handle it before the shared
        // dispatchId destructure below.
        if (event.type === "context_result") {
          // Only the worker the query was sent to may answer it; unknown or
          // foreign requestIds are dropped silently.
          const pending = pendingQueries.get(event.requestId);
          if (pending && pending.workerId === workerId) settleQuery(event.requestId)!.resolve(event.body);
          options.onContextResult?.(event.requestId, event.body);
          return;
        }

        if (event.type === "worker_update_result") {
          const pending = pendingPlugins.get(event.requestId);
          if (pending && pending.workerId === workerId) settlePlugin(event.requestId)!.resolve(event.body);
          return;
        }

        if (event.type === "plugin_result") {
          const pending = pendingPlugins.get(event.requestId);
          if (pending && pending.workerId === workerId) settlePlugin(event.requestId)!.resolve(event.body);
          return;
        }

        if (event.type === "fs_result" || event.type === "fs_error") {
          const pending = pendingFs.get(event.requestId);
          if (!pending || pending.workerId !== workerId) return;
          if (event.type === "fs_result") settleFs(event.requestId)?.resolve(event.listing);
          else settleFs(event.requestId)?.reject(new TunnelError(event.status, event.message));
          return;
        }

        if (event.type === "file_head" || event.type === "file_chunk" || event.type === "file_end" || event.type === "file_error") {
          const pending = pendingFiles.get(event.requestId);
          if (!pending || pending.workerId !== workerId) return;
          pending.timer.refresh();
          if (event.type === "file_head") {
            if (pending.settledHead) return;
            pending.settledHead = true;
            const stream = new PassThrough();
            pending.stream = stream;
            pending.resolve({
              head: { size: event.size, name: event.name, mime: event.mime },
              stream,
              abort: pending.abort,
            });
          } else if (event.type === "file_chunk") {
            pending.stream?.write(Buffer.from(event.data, "base64"));
          } else if (event.type === "file_end") {
            clearTimeout(pending.timer);
            pendingFiles.delete(event.requestId);
            pending.stream?.end();
          } else {
            failPendingFile(event.requestId, new TunnelError(event.status, event.message));
          }
          return;
        }

        if (event.type === "proxy_res_head" || event.type === "proxy_res_chunk" || event.type === "proxy_res_end" || event.type === "proxy_res_error") {
          const pending = pendingProxies.get(event.requestId);
          if (!pending || pending.workerId !== workerId) return;
          pending.timer.refresh();
          if (event.type === "proxy_res_head") {
            if (pending.settledHead) return;
            pending.settledHead = true;
            const stream = new PassThrough();
            pending.stream = stream;
            pending.resolve({
              status: event.status,
              headers: event.headers,
              stream,
              abort: pending.abort,
            });
          } else if (event.type === "proxy_res_chunk") {
            pending.stream?.write(Buffer.from(event.data, "base64"));
          } else if (event.type === "proxy_res_end") {
            clearTimeout(pending.timer);
            pendingProxies.delete(event.requestId);
            pending.stream?.end();
          } else {
            failPendingProxy(event.requestId, new TunnelError(event.status, event.message));
          }
          return;
        }

        if (event.type === "proxy_ws_opened" || event.type === "proxy_ws_msg" || event.type === "proxy_ws_close" || event.type === "proxy_ws_error") {
          const pending = pendingWs.get(event.requestId);
          if (!pending || pending.workerId !== workerId) return;
          if (event.type === "proxy_ws_opened") {
            if (pending.opened) return;
            pending.opened = true;
            clearTimeout(pending.timer);
            const activeWs = () => online.get(workerId);
            const tunnel: ProxyWebSocketTunnel = {
              protocol: event.protocol,
              send(data, binary) {
                const conn = activeWs();
                if (!conn || conn.readyState !== WebSocket.OPEN) return;
                if (data.length <= WS_STREAM_CHUNK_BYTES) {
                  send(conn, {
                    type: "proxy_ws_msg",
                    requestId: event.requestId,
                    binary,
                    data: data.toString("base64"),
                  });
                  return;
                }
                for (let offset = 0; offset < data.length; offset += WS_STREAM_CHUNK_BYTES) {
                  const fin = offset + WS_STREAM_CHUNK_BYTES >= data.length;
                  send(conn, {
                    type: "proxy_ws_msg",
                    requestId: event.requestId,
                    binary,
                    data: data.subarray(offset, offset + WS_STREAM_CHUNK_BYTES).toString("base64"),
                    fin,
                  });
                }
              },
              close(code, reason) {
                pendingWs.delete(event.requestId);
                const conn = activeWs();
                if (conn && conn.readyState === WebSocket.OPEN) {
                  const cleanCode = safeWsCloseCode(code);
                  const cleanReason = reason ? truncateWsCloseReason(reason) : "";
                  send(conn, {
                    type: "proxy_ws_close",
                    requestId: event.requestId,
                    ...(cleanCode !== undefined ? { code: cleanCode } : {}),
                    ...(cleanReason ? { reason: cleanReason } : {}),
                  });
                }
              },
              onMessage(handler) {
                pending.onMessage = handler;
              },
              onClose(handler) {
                pending.onClose = handler;
              },
            };
            pending.resolve(tunnel);
          } else if (event.type === "proxy_ws_msg") {
            const chunk = Buffer.from(event.data, "base64");
            const isFin = event.fin !== false;
            if (!pending.fragments && isFin) {
              pending.onMessage?.(chunk, event.binary);
              return;
            }
            const entry = pending.fragments ?? (pending.fragments = { chunks: [], bytes: 0, binary: event.binary });
            entry.bytes += chunk.length;
            if (entry.bytes > FILE_TRANSFER_MAX_BYTES) {
              pending.fragments = undefined;
              const conn = online.get(workerId);
              if (conn && conn.readyState === WebSocket.OPEN) {
                send(conn, { type: "proxy_ws_close", requestId: event.requestId, code: 1009, reason: "message too large" });
              }
              failPendingWs(event.requestId, new TunnelError(413, "WebSocket message exceeded size limit"));
              return;
            }
            entry.chunks.push(chunk);
            if (!isFin) return;
            const full = Buffer.concat(entry.chunks, entry.bytes);
            const binary = entry.binary;
            pending.fragments = undefined;
            pending.onMessage?.(full, binary);
          } else if (event.type === "proxy_ws_close") {
            pendingWs.delete(event.requestId);
            pending.fragments = undefined;
            clearTimeout(pending.timer);
            pending.onClose?.(event.code, event.reason);
          } else {
            failPendingWs(event.requestId, new TunnelError(event.status, event.message));
          }
          return;
        }
        if (event.type === "attachment_read" || event.type === "attachment_abort") {
          if (event.type === "attachment_abort") {
            const active = activeAttachments.get(event.requestId);
            if (active?.workerId === workerId) active.destroy();
            return;
          }
          serveAttachment(ws, workerId, event.requestId, event.dispatchId, event.attachmentId);
          return;
        }
        const { dispatchId } = event.body;
        if (event.type === "ack") {
          const acknowledged = store.pushAcknowledgedAt(dispatchId);
          if (!store.acknowledgePush(workerId, dispatchId)) {
            send(ws, { type: "error", message: "dispatch not claimed by this worker" });
          } else if (!acknowledged) {
            options.onVisibleChange?.();
          }
          return;
        }
        if (event.type === "started") {
          const known = store.getBinding(event.body.bindingId);
          const outcome = store.markStarted(workerId, event.body);
          if (!outcome.ok) {
            send(ws, { type: "error", message: outcome.error });
          } else {
            if (!known) options.onVisibleChange?.();
            const row = store.getDispatch(dispatchId);
            if (row && ["claimed", "started"].includes(row.status)) {
              options.onStarted?.(row.taskId, dispatchId);
            }
          }
          return;
        }
        const outcome = event.type === "result"
          ? store.markResult(workerId, event.body)
          : store.markPushUncertain(workerId, dispatchId);
        if (!outcome.ok) {
          send(ws, { type: "error", message: outcome.error });
          return;
        }
        send(ws, { type: "settled", dispatchId });
        if (!outcome.duplicate) {
          options.onVisibleChange?.();
          options.onResult?.(outcome.taskId, dispatchId);
        }
      } catch (err) {
        logError(`worker socket ${workerId}`, err);
        if (rawMessage?.type === "context_result" && typeof rawMessage.requestId === "string") {
          const pending = pendingQueries.get(rawMessage.requestId);
          if (pending && pending.workerId === workerId) {
            settleQuery(rawMessage.requestId)?.resolve({ error: "worker returned an invalid context result" });
            return;
          }
        }
        send(ws, { type: "error", message: "invalid or unhandled worker event" });
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const [ws, peer] of peers) {
      if (!peer.registered || !peer.alive) {
        ws.terminate();
        continue;
      }
      peer.alive = false;
      ws.ping();
    }
  }, 15_000);
  heartbeat.unref();

  function queryContext(workerId: string, query: ContextQuery): Promise<ContextResultBody> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ContextQueryError("offline", `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<ContextResultBody>((resolve, reject) => {
      const timer = setTimeout(() => {
        settleQuery(requestId)?.reject(new ContextQueryError("timeout", `worker ${workerId} did not answer in time`));
      }, queryTimeoutMs);
      timer.unref();
      pendingQueries.set(requestId, { workerId, resolve, reject, timer });
      send(ws, { type: "context_query", requestId, query });
    });
  }

  /**
   * Install or uninstall a plugin on a Worker. The Worker downloads and
   * verifies the package itself and answers once; on success it registers
   * again with its new plugin list.
   */
  function managePlugin(workerId: string, command: PluginCommand): Promise<PluginResultBody> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ContextQueryError("offline", `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<PluginResultBody>((resolve, reject) => {
      const timer = setTimeout(() => {
        settlePlugin(requestId)?.reject(new ContextQueryError("timeout", `worker ${workerId} did not finish in time`));
      }, PLUGIN_COMMAND_TIMEOUT_MS);
      timer.unref();
      pendingPlugins.set(requestId, { workerId, resolve: resolve as (body: PluginResultBody | WorkerUpdateResultBody) => void, reject, timer });
      if (command.action === "provider_set") {
        send(ws, { type: "provider_set", requestId, providerId: command.providerId, agentId: command.agentId, enabled: command.enabled });
        return;
      }
      send(ws, command.action === "install"
        ? { type: "plugin_install", requestId, package: command.package, ...(command.version && { version: command.version }) }
        : command.action === "set_registry"
          ? { type: "plugin_registry_set", requestId, source: command.source }
          : { type: "plugin_uninstall", requestId, pluginId: command.pluginId });
    });
  }

  /**
   * Ask a Worker to replace itself with the center's release. It downloads
   * and verifies the bundle, answers, then restarts and registers again.
   */
  function updateWorker(workerId: string, release: WorkerRelease): Promise<WorkerUpdateResultBody> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ContextQueryError("offline", `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<WorkerUpdateResultBody>((resolve, reject) => {
      const timer = setTimeout(() => {
        settlePlugin(requestId)?.reject(new ContextQueryError("timeout", `worker ${workerId} did not finish in time`));
      }, PLUGIN_COMMAND_TIMEOUT_MS);
      timer.unref();
      pendingPlugins.set(requestId, { workerId, resolve: resolve as (body: PluginResultBody | WorkerUpdateResultBody) => void, reject, timer });
      send(ws, { type: "worker_update", requestId, release });
    });
  }

  /** One directory listing (or bounded search, with `query`) on a Worker. */
  function listFiles(workerId: string, dirPath: string, query?: string): Promise<FsListing> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TunnelError(503, `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<FsListing>((resolve, reject) => {
      // Workers from before the file tree never answer fs_list.
      const timer = setTimeout(() => {
        settleFs(requestId)?.reject(new TunnelError(504, `worker ${workerId} did not list the directory in time (it may need an update)`));
      }, 20_000);
      timer.unref();
      pendingFs.set(requestId, { workerId, resolve, reject, timer });
      send(ws, { type: "fs_list", requestId, path: dirPath, ...(query ? { query } : {}) });
    });
  }

  function openFileStream(
    workerId: string,
    filePath: string,
    maxBytes: number = FILE_TRANSFER_MAX_BYTES,
  ): Promise<OpenedFileStream> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TunnelError(503, `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<OpenedFileStream>((resolve, reject) => {
      const abort = () => {
        if (!pendingFiles.has(requestId)) return;
        send(ws, { type: "file_abort", requestId });
        failPendingFile(requestId, new TunnelError(499, "aborted"));
      };
      const timer = setTimeout(() => {
        send(ws, { type: "file_abort", requestId });
        failPendingFile(requestId, new TunnelError(504, `worker ${workerId} file transfer timed out`));
      }, 30_000);
      timer.unref();
      pendingFiles.set(requestId, {
        workerId,
        stream: null,
        settledHead: false,
        timer,
        resolve,
        reject,
        abort,
      });
      send(ws, { type: "file_read", requestId, path: filePath, maxBytes });
    });
  }

  function proxyHttp(
    workerId: string,
    req: { port: number; method: string; path: string; headers: Array<[string, string]>; body?: Readable | null },
  ): Promise<ProxyResponseStream> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TunnelError(503, `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    const hasBody = Boolean(req.body);
    return new Promise<ProxyResponseStream>((resolve, reject) => {
      const abort = () => {
        if (!pendingProxies.has(requestId)) return;
        send(ws, { type: "proxy_abort", requestId });
        failPendingProxy(requestId, new TunnelError(499, "aborted"));
      };
      const timer = setTimeout(() => {
        send(ws, { type: "proxy_abort", requestId });
        failPendingProxy(requestId, new TunnelError(504, `worker ${workerId} proxy request timed out`));
      }, 30_000);
      timer.unref();
      pendingProxies.set(requestId, {
        workerId,
        stream: null,
        settledHead: false,
        timer,
        resolve,
        reject,
        abort,
      });
      send(ws, {
        type: "proxy_req",
        requestId,
        port: req.port,
        method: req.method,
        path: req.path,
        headers: req.headers,
        hasBody,
      });
      if (req.body) {
        let seq = 0;
        req.body.on("data", chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          for (let offset = 0; offset < buf.length; offset += WS_STREAM_CHUNK_BYTES) {
            const slice = buf.subarray(offset, offset + WS_STREAM_CHUNK_BYTES);
            send(ws, { type: "proxy_req_chunk", requestId, seq: seq++, data: slice.toString("base64") });
          }
        });
        req.body.on("end", () => {
          send(ws, { type: "proxy_req_end", requestId });
        });
        req.body.on("error", () => {
          abort();
        });
      }
    });
  }

  function openProxyWebSocket(
    workerId: string,
    req: { port: number; path: string; headers: Array<[string, string]>; protocols?: string[] },
  ): Promise<ProxyWebSocketTunnel> {
    const ws = online.get(workerId);
    const peer = ws && peers.get(ws);
    if (!ws || !peer?.registered || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TunnelError(503, `worker ${workerId} is offline`));
    }
    const requestId = randomUUID();
    return new Promise<ProxyWebSocketTunnel>((resolve, reject) => {
      const timer = setTimeout(() => {
        send(ws, { type: "proxy_ws_close", requestId });
        failPendingWs(requestId, new TunnelError(504, `worker ${workerId} WebSocket upgrade timed out`));
      }, 15_000);
      timer.unref();
      pendingWs.set(requestId, {
        workerId,
        opened: false,
        timer,
        resolve,
        reject,
      });
      send(ws, {
        type: "proxy_ws_open",
        requestId,
        port: req.port,
        path: req.path,
        headers: req.headers,
        ...(req.protocols?.length ? { protocols: req.protocols } : {}),
      });
    });
  }

  /** The registered socket of a worker, for session sync. */
  function syncPeer(workerId: string): WebSocket | "offline" {
    const ws = online.get(workerId);
    if (!ws || !peers.get(ws)?.registered || ws.readyState !== WebSocket.OPEN) return "offline";
    return ws;
  }

  /** Ask a worker for an immediate session digest. */
  function requestSessionSync(workerId: string, requestId: string): "sent" | "offline" {
    const ws = syncPeer(workerId);
    if (typeof ws === "string") return ws;
    send(ws, { type: "sync_sessions", requestId });
    return "sent";
  }

  /** Turn a worker's periodic session reports on or off. */
  function pushSessionSyncConfig(workerId: string, enabled: boolean): boolean {
    const ws = syncPeer(workerId);
    if (typeof ws === "string") return false;
    send(ws, { type: "session_sync_config", enabled });
    return true;
  }

  /** Disconnect an online worker socket (e.g. after device removal). */
  function disconnect(workerId: string, reason = "device removed"): void {
    const ws = online.get(workerId);
    if (!ws) return;
    online.delete(workerId);
    store.setRunActivity(workerId, []);
    rejectQueries(workerId, () => new ContextQueryError("offline", reason));
    for (const active of [...activeAttachments.values()]) if (active.ws === ws) active.destroy();
    try {
      ws.close(4003, truncateWsCloseReason(reason));
    } catch {
      ws.terminate();
    }
  }

  return {
    notify,
    queryContext,
    managePlugin,
    updateWorker,
    requestSessionSync,
    pushSessionSyncConfig,
    openFileStream,
    listFiles,
    proxyHttp,
    openProxyWebSocket,
    notifyCancel: notifyCancelDispatch,
    notifyLeaseRenew,
    notifySteer,
    notifyQuestionAnswer,
    disconnect,
    online: isOnline,
    close: () => new Promise<void>(resolve => {
      clearInterval(heartbeat);
      releaseUpgrade();
      rejectQueries(null, () => new ContextQueryError("offline", "center shutting down"));
      for (const ws of peers.keys()) ws.terminate();
      sockets.close(() => resolve());
    }),
  };
}

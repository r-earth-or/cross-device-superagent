import { createReadStream, promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import WebSocket from "ws";
import { FILE_TRANSFER_MAX_BYTES, WS_STREAM_CHUNK_BYTES, type CenterMessage, type WorkerMessage } from "../protocol/worker-ws.js";
import { FsListError, listDirectory, searchFiles } from "../shared/fs-list.js";
import { safeWsCloseCode, truncateWsCloseReason } from "../shared/http.js";
import { mimeForPath } from "../shared/mime.js";
import { isBlockedProxyPort } from "../shared/security.js";
import { createProxyUpstreamResolver, localProxyLocation } from "../shared/proxy-upstream.js";

/*
 * Security boundary notes (Worker Tunnel):
 * 1. Low-cost runtime protections currently enforced here:
 *    - `allowFileRead` / `allowPortProxy` policy toggles (`SUPERAGENT_HARNESS_ONLY=1` disables both).
 *    - `authorizedRoots` confines file reads, directory listings, and searches to authorized workspaces with `realpath` symlink checks.
 *    - `isBlockedProxyPort` denies SSH (22), RDP (3389), VNC (5900-5910), WinRM (5985-5986).
 *    - Upstreams are limited to addresses on this machine. Center auth cookies are stripped.
 * 2. Possible future hardening:
 *    - Verify Ed25519 signed per-request capability grants from Center rather than relying
 *      solely on the long-lived Worker bearer token over /worker/ws.
 */

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-connection", "te", "trailer", "host", "accept-encoding",
  "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol",
]);

function stripCenterCookies(value: string): string {
  return value
    .split(";")
    .map(part => part.trim())
    .filter(part => part && !/^(?:superagent_web|_sa_proxy_auth)=/i.test(part))
    .join("; ");
}

function sanitizeOutgoingHeaders(headers: Array<[string, string]>, authority: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, rawVal] of headers) {
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    const val = key === "cookie" ? stripCenterCookies(rawVal) : rawVal;
    if (!val) continue;
    const prev = out[key];
    if (prev === undefined) out[key] = val;
    else if (Array.isArray(prev)) prev.push(val);
    else out[key] = [prev, val];
  }
  out.host = authority;
  out["accept-encoding"] = "identity";
  return out;
}

function collectIncomingHeaders(rawHeaders: http.IncomingHttpHeaders): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) pairs.push([key, item]);
    } else {
      pairs.push([key, value]);
    }
  }
  return pairs;
}

function resolveWorkerFilePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0")) return null;
  let normalized = rawPath;
  if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(normalized)) {
    normalized = normalized.slice(1);
  }
  const expanded = normalized === "~"
    ? os.homedir()
    : normalized.startsWith("~/") || normalized.startsWith("~\\")
      ? path.join(os.homedir(), normalized.slice(2))
      : normalized;
  if (!path.isAbsolute(expanded)) return null;
  return path.resolve(expanded);
}

function isInsideRoot(target: string, root: string): boolean {
  const normTarget = process.platform === "win32" ? path.resolve(target).toLowerCase() : path.resolve(target);
  const normRoot = process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget.startsWith(prefix);
}

async function checkAuthorizedPath(
  resolved: string,
  getRoots: () => readonly string[],
): Promise<{ ok: true; realPath: string } | { ok: false; status: number; message: string }> {
  const roots = getRoots();
  if (!roots.length) {
    return { ok: false, status: 403, message: "path is outside authorized workspaces" };
  }
  const resolvedRoots = await Promise.all(roots.map(async root => {
    const lexical = path.resolve(root);
    const real = await fs.realpath(lexical).catch(() => lexical);
    return { lexical, real };
  }));
  // Reject lexically out-of-scope paths before touching the filesystem so we
  // do not leak whether external files exist.
  if (!resolvedRoots.some(r => isInsideRoot(resolved, r.lexical) || isInsideRoot(resolved, r.real))) {
    return { ok: false, status: 403, message: "path is outside authorized workspaces" };
  }
  let realPath: string;
  try {
    realPath = await fs.realpath(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const status = code === "ENOENT" || code === "ENOTDIR" ? 404 : code === "EACCES" || code === "EPERM" ? 403 : 500;
    return { ok: false, status, message: code ? `${code}: ${resolved}` : "realpath failed" };
  }
  if (!resolvedRoots.some(r => isInsideRoot(realPath, r.real))) {
    return { ok: false, status: 403, message: "path is outside authorized workspaces" };
  }
  return { ok: true, realPath };
}

export interface WorkerTunnelPolicy {
  allowFileRead?: boolean;
  allowPortProxy?: boolean;
  authorizedRoots?: () => readonly string[];
}

/**
 * Worker-side handler for cross-worker file reads (`file_read`/`file_abort`),
 * localhost HTTP port forwarding (`proxy_req*`/`proxy_abort`), and WebSocket
 * forwarding (`proxy_ws_*`) over WS.
 */
export function createWorkerTunnelHandler(
  send: (message: WorkerMessage) => void,
  policy: WorkerTunnelPolicy = {},
) {
  const allowFileRead = policy.allowFileRead !== false;
  const allowPortProxy = policy.allowPortProxy !== false;
  const upstreams = createProxyUpstreamResolver();
  const activeFiles = new Map<string, { destroy(): void }>();
  const activeProxies = new Map<string, { body: PassThrough; request?: http.ClientRequest }>();
  const activeSockets = new Map<string, WebSocket | null>();
  const wsFragments = new Map<string, { chunks: Buffer[]; bytes: number; binary: boolean }>();

  function emitChunks(type: "file_chunk" | "proxy_res_chunk", requestId: string, buf: Buffer, seqStart: number): number {
    let seq = seqStart;
    for (let offset = 0; offset < buf.length; offset += WS_STREAM_CHUNK_BYTES) {
      const slice = buf.subarray(offset, offset + WS_STREAM_CHUNK_BYTES);
      send({ type, requestId, seq: seq++, data: slice.toString("base64") });
    }
    return seq;
  }

  async function handleFileRead(msg: Extract<CenterMessage, { type: "file_read" }>): Promise<void> {
    if (!allowFileRead) {
      send({ type: "file_error", requestId: msg.requestId, status: 403, message: "file read disabled by worker policy" });
      return;
    }
    const resolved = resolveWorkerFilePath(msg.path);
    if (!resolved) {
      send({ type: "file_error", requestId: msg.requestId, status: 400, message: "file path must be absolute" });
      return;
    }
    let targetPath = resolved;
    if (policy.authorizedRoots) {
      const auth = await checkAuthorizedPath(resolved, policy.authorizedRoots);
      if (!auth.ok) {
        send({ type: "file_error", requestId: msg.requestId, status: auth.status, message: auth.message });
        return;
      }
      targetPath = auth.realPath;
    }
    const maxBytes = msg.maxBytes ?? FILE_TRANSFER_MAX_BYTES;
    let stat;
    try {
      stat = await fs.stat(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const status = code === "ENOENT" || code === "ENOTDIR" ? 404 : code === "EACCES" || code === "EPERM" ? 403 : 500;
      send({ type: "file_error", requestId: msg.requestId, status, message: code ? `${code}: ${resolved}` : "stat failed" });
      return;
    }
    if (!stat.isFile()) {
      send({ type: "file_error", requestId: msg.requestId, status: 400, message: "path is not a regular file" });
      return;
    }
    if (stat.size > FILE_TRANSFER_MAX_BYTES) {
      send({ type: "file_error", requestId: msg.requestId, status: 413, message: `file exceeds ${FILE_TRANSFER_MAX_BYTES} byte limit` });
      return;
    }

    let aborted = false;
    // Project inspection requests just the prefix. Report the full size in
    // file_head so the center knows whether the excerpt was truncated.
    const stream = createReadStream(targetPath, { highWaterMark: WS_STREAM_CHUNK_BYTES, end: maxBytes - 1 });
    const handle = {
      destroy: () => {
        aborted = true;
        stream.destroy();
      },
    };
    activeFiles.set(msg.requestId, handle);
    send({
      type: "file_head",
      requestId: msg.requestId,
      size: stat.size,
      name: path.basename(resolved),
      mime: mimeForPath(resolved),
    });

    let seq = 0;
    stream.on("data", chunk => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seq = emitChunks("file_chunk", msg.requestId, buf, seq);
    });
    stream.on("end", () => {
      activeFiles.delete(msg.requestId);
      if (!aborted) send({ type: "file_end", requestId: msg.requestId });
    });
    stream.on("error", err => {
      activeFiles.delete(msg.requestId);
      if (aborted) return;
      send({ type: "file_error", requestId: msg.requestId, status: 500, message: err.message });
    });
  }

  async function handleFsList(msg: Extract<CenterMessage, { type: "fs_list" }>): Promise<void> {
    const fail = (status: number, message: string) => send({ type: "fs_error", requestId: msg.requestId, status, message });
    if (!allowFileRead) return fail(403, "file read disabled by worker policy");
    const resolved = resolveWorkerFilePath(msg.path);
    if (!resolved) return fail(400, "directory path must be absolute");
    let targetDir = resolved;
    if (policy.authorizedRoots) {
      const auth = await checkAuthorizedPath(resolved, policy.authorizedRoots);
      if (!auth.ok) return fail(auth.status, auth.message);
      targetDir = auth.realPath;
    }
    try {
      const listing = msg.query?.trim() ? await searchFiles(targetDir, msg.query) : await listDirectory(targetDir);
      send({ type: "fs_result", requestId: msg.requestId, listing });
    } catch (error) {
      fail(error instanceof FsListError ? error.status : 500, error instanceof Error ? error.message : "listing failed");
    }
  }

  function handleFileAbort(requestId: string): void {
    const active = activeFiles.get(requestId);
    if (!active) return;
    activeFiles.delete(requestId);
    active.destroy();
  }

  async function handleProxyReq(msg: Extract<CenterMessage, { type: "proxy_req" }>): Promise<void> {
    if (!allowPortProxy) {
      send({ type: "proxy_res_error", requestId: msg.requestId, status: 403, message: "port forwarding disabled by worker policy" });
      return;
    }
    const check = isBlockedProxyPort(msg.port);
    if (check.blocked) {
      send({ type: "proxy_res_error", requestId: msg.requestId, status: 403, message: check.reason ?? "port blocked" });
      return;
    }
    const active: { body: PassThrough; request?: http.ClientRequest } = { body: new PassThrough() };
    activeProxies.set(msg.requestId, active);
    const resolveTarget = await upstreams.resolve(msg.port).catch(error => {
      if (activeProxies.delete(msg.requestId)) {
        active.body.destroy();
        send({ type: "proxy_res_error", requestId: msg.requestId, status: 502, message: String(error.message) });
      }
      return null;
    });
    if (!resolveTarget || activeProxies.get(msg.requestId) !== active) return;
    const target = resolveTarget;
    const headers = sanitizeOutgoingHeaders(msg.headers, target.authority);
    let headSent = false;

    const transport = target.secure ? https : http;
    const req = transport.request({
      hostname: target.hostname,
      port: msg.port,
      method: msg.method,
      path: msg.path,
      headers,
      ca: target.ca,
      timeout: 30_000,
    }, res => {
      headSent = true;
      send({
        type: "proxy_res_head",
        requestId: msg.requestId,
        status: res.statusCode ?? 502,
        headers: collectIncomingHeaders(res.headers).map(([name, value]) =>
          [name, name === "location" ? localProxyLocation(value, target.authority) : value]),
      });
      let seq = 0;
      res.on("data", chunk => {
        if (!activeProxies.has(msg.requestId)) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        seq = emitChunks("proxy_res_chunk", msg.requestId, buf, seq);
      });
      res.on("end", () => {
        if (activeProxies.delete(msg.requestId)) send({ type: "proxy_res_end", requestId: msg.requestId });
        active.body.destroy();
      });
      res.on("error", err => {
        if (activeProxies.delete(msg.requestId)) send({ type: "proxy_res_error", requestId: msg.requestId, status: 502, message: err.message });
        active.body.destroy();
      });
    });

    active.request = req;

    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("upstream request timeout"), { code: "ETIMEDOUT" }));
    });
    req.on("error", err => {
      if (!activeProxies.delete(msg.requestId)) return;
      active.body.destroy();
      upstreams.forget(msg.port);
      const code = (err as NodeJS.ErrnoException).code;
      const status = code === "ETIMEDOUT" ? 504 : 502;
      if (!headSent) {
        send({ type: "proxy_res_error", requestId: msg.requestId, status, message: err.message });
      } else {
        send({ type: "proxy_res_end", requestId: msg.requestId });
      }
    });

    if (msg.hasBody) active.body.pipe(req);
    else req.end();
  }

  function handleProxyReqChunk(requestId: string, data: string): void {
    const body = activeProxies.get(requestId)?.body;
    if (body && !body.writableEnded) body.write(Buffer.from(data, "base64"));
  }

  function handleProxyReqEnd(requestId: string): void {
    activeProxies.get(requestId)?.body.end();
  }

  function handleProxyAbort(requestId: string): void {
    const active = activeProxies.get(requestId);
    if (!active) return;
    activeProxies.delete(requestId);
    active.body.destroy();
    active.request?.destroy();
  }

  async function handleProxyWsOpen(msg: Extract<CenterMessage, { type: "proxy_ws_open" }>): Promise<void> {
    if (!allowPortProxy) {
      send({ type: "proxy_ws_error", requestId: msg.requestId, status: 403, message: "port forwarding disabled by worker policy" });
      return;
    }
    const check = isBlockedProxyPort(msg.port);
    if (check.blocked) {
      send({ type: "proxy_ws_error", requestId: msg.requestId, status: 403, message: check.reason ?? "port blocked" });
      return;
    }
    activeSockets.set(msg.requestId, null);
    const target = await upstreams.resolve(msg.port).catch(error => {
      if (activeSockets.delete(msg.requestId)) send({ type: "proxy_ws_error", requestId: msg.requestId, status: 502, message: String(error.message) });
      return null;
    });
    if (!target || !activeSockets.has(msg.requestId)) return;
    const flatHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(sanitizeOutgoingHeaders(msg.headers, target.authority))) {
      if (k === "accept-encoding") continue;
      flatHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }

    let opened = false;
    const upstream = new WebSocket(`${target.secure ? "wss" : "ws"}://${target.authority}${msg.path}`, msg.protocols, {
      handshakeTimeout: 15_000,
      headers: flatHeaders,
      ca: target.ca,
    });
    activeSockets.set(msg.requestId, upstream);

    upstream.on("open", () => {
      opened = true;
      send({
        type: "proxy_ws_opened",
        requestId: msg.requestId,
        ...(upstream.protocol ? { protocol: upstream.protocol } : {}),
      });
    });

    upstream.on("message", (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (buf.length <= WS_STREAM_CHUNK_BYTES) {
        send({
          type: "proxy_ws_msg",
          requestId: msg.requestId,
          binary: isBinary,
          data: buf.toString("base64"),
        });
        return;
      }
      for (let offset = 0; offset < buf.length; offset += WS_STREAM_CHUNK_BYTES) {
        const fin = offset + WS_STREAM_CHUNK_BYTES >= buf.length;
        send({
          type: "proxy_ws_msg",
          requestId: msg.requestId,
          binary: isBinary,
          data: buf.subarray(offset, offset + WS_STREAM_CHUNK_BYTES).toString("base64"),
          fin,
        });
      }
    });

    upstream.on("close", (code, reason) => {
      activeSockets.delete(msg.requestId);
      wsFragments.delete(msg.requestId);
      if (opened) {
        const cleanCode = safeWsCloseCode(code);
        const cleanReason = reason?.length ? truncateWsCloseReason(reason.toString("utf8")) : "";
        send({
          type: "proxy_ws_close",
          requestId: msg.requestId,
          ...(cleanCode !== undefined ? { code: cleanCode } : {}),
          ...(cleanReason ? { reason: cleanReason } : {}),
        });
      }
    });

    upstream.on("error", err => {
      activeSockets.delete(msg.requestId);
      wsFragments.delete(msg.requestId);
      upstreams.forget(msg.port);
      if (!opened) {
        send({ type: "proxy_ws_error", requestId: msg.requestId, status: 502, message: err.message });
      } else {
        send({ type: "proxy_ws_close", requestId: msg.requestId });
      }
    });
  }

  function handleProxyWsMsg(msg: Extract<CenterMessage, { type: "proxy_ws_msg" }>): void {
    const ws = activeSockets.get(msg.requestId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const chunk = Buffer.from(msg.data, "base64");
    const isFin = msg.fin !== false;
    let entry = wsFragments.get(msg.requestId);
    if (!entry && isFin) {
      ws.send(msg.binary ? chunk : chunk.toString("utf8"), { binary: msg.binary });
      return;
    }
    if (!entry) {
      entry = { chunks: [], bytes: 0, binary: msg.binary };
      wsFragments.set(msg.requestId, entry);
    }
    entry.bytes += chunk.length;
    if (entry.bytes > FILE_TRANSFER_MAX_BYTES) {
      wsFragments.delete(msg.requestId);
      activeSockets.delete(msg.requestId);
      ws.close(1009, "message too large");
      return;
    }
    entry.chunks.push(chunk);
    if (!isFin) return;
    const full = Buffer.concat(entry.chunks, entry.bytes);
    const binary = entry.binary;
    wsFragments.delete(msg.requestId);
    ws.send(binary ? full : full.toString("utf8"), { binary });
  }

  function handleProxyWsClose(msg: Extract<CenterMessage, { type: "proxy_ws_close" }>): void {
    const ws = activeSockets.get(msg.requestId);
    activeSockets.delete(msg.requestId);
    wsFragments.delete(msg.requestId);
    if (!ws) return;
    const code = safeWsCloseCode(msg.code);
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      if (code !== undefined) ws.close(code, truncateWsCloseReason(msg.reason ?? ""));
      else ws.terminate();
    }
  }

  function closeAll(): void {
    for (const file of activeFiles.values()) file.destroy();
    activeFiles.clear();
    for (const id of activeProxies.keys()) handleProxyAbort(id);
    for (const ws of activeSockets.values()) ws?.terminate();
    activeSockets.clear();
    wsFragments.clear();
  }

  return {
    handleFileRead,
    handleFileAbort,
    handleFsList,
    handleProxyReq,
    handleProxyReqChunk,
    handleProxyReqEnd,
    handleProxyAbort,
    handleProxyWsOpen,
    handleProxyWsMsg,
    handleProxyWsClose,
    closeAll,
  };
}

import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http, { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import https, { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { PassThrough } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { nameSchema } from "../protocol/index.js";
import { matchesSecret } from "../shared/auth.js";
import { logError } from "../shared/diagnostics.js";
import { safeWsCloseCode, truncateWsCloseReason } from "../shared/http.js";
import { createProxyUpstreamResolver, localProxyLocation } from "../shared/proxy-upstream.js";
import { isBlockedProxyPort } from "../shared/security.js";
import { json } from "./http-helpers.js";
import { TunnelError, type ProxyResponseStream, type ProxyWebSocketTunnel } from "./worker-ws.js";

const PROXY_AUTH_COOKIE = "_sa_proxy_auth";
const TICKET_TTL_MS = 60_000;
const HOP_BY_HOP_REQ = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-connection", "te", "trailer", "host", "accept-encoding",
]);
const STRIP_RES_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-connection", "te", "trailer",
  "x-frame-options", "content-security-policy", "content-security-policy-report-only",
]);

export interface PortForwardSlotInfo {
  slotId: string;
  workerId: string;
  port: number;
  mode: "port" | "subdomain";
  allocatedPort?: number;
  origin: string;
  url: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface PortPoolOptions {
  httpHost: string;
  portStart?: number;
  portEnd?: number;
  useEphemeral?: boolean;
  idleMs?: number;
  previewDomain?: string;
  tls?: { host: string; key: string; cert: string };
  blockedPorts?: Iterable<number>;
  isSessionValid(token: string): boolean;
  isCliToken(token: string | null): boolean;
  proxyHttp(
    workerId: string,
    req: { port: number; method: string; path: string; headers: Array<[string, string]>; body?: IncomingMessage | null },
  ): Promise<ProxyResponseStream>;
  openProxyWebSocket(
    workerId: string,
    req: { port: number; path: string; headers: Array<[string, string]>; protocols?: string[] },
  ): Promise<ProxyWebSocketTunnel>;
}

interface ActiveSlot {
  slotId: string;
  key: string;
  workerId: string;
  targetPort: number;
  mode: "port" | "subdomain";
  useTls: boolean;
  allocatedPort?: number;
  origin: string;
  server?: Server;
  wss?: WebSocketServer;
  activeClients: Set<WebSocket>;
  createdAt: string;
  lastActiveAt: number;
}

interface PendingTicket {
  slotId: string;
  sessionToken: string;
  expiresAt: number;
}

interface SlotCookieSession {
  slotId: string;
  sessionToken: string;
}

function stripAuthCookies(value: string): string {
  return value
    .split(";")
    .map(part => part.trim())
    .filter(part => part && !/^(?:superagent_web|_sa_proxy_auth)=/i.test(part))
    .join("; ");
}

export function forwardRequestHeaders(req: IncomingMessage): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQ.has(lower)) continue;
    const raw = Array.isArray(value) ? value.join(", ") : value;
    const val = lower === "cookie" ? stripAuthCookies(raw) : raw;
    if (!val) continue;
    out.push([key, val]);
  }
  out.push(["accept-encoding", "identity"]);
  return out;
}

function cookieFromRequest(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  const prefix = `${name}=`;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length) || null;
  }
  return null;
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1]!.trim() : null;
}

function toHeaderObject(entries: Array<[string, string]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of entries) {
    const prev = out[k];
    if (prev === undefined) out[k] = v;
    else if (Array.isArray(prev)) prev.push(v);
    else out[k] = [prev, v];
  }
  return out;
}

function rewriteRootOriginLocation(value: string, port: number): string {
  const match = new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):${port}(/.*)?$`, "i").exec(value);
  if (match) return match[1] ?? "/";
  return value;
}

async function proxyCenterLocalhost(
  reqInfo: { port: number; method: string; path: string; headers: Array<[string, string]>; body?: IncomingMessage | null },
  upstreams: ReturnType<typeof createProxyUpstreamResolver>,
): Promise<ProxyResponseStream> {
  const target = await upstreams.resolve(reqInfo.port).catch(error => { throw new TunnelError(502, error.message); });
  return new Promise<ProxyResponseStream>((resolve, reject) => {
    const outHeaders: Record<string, string | string[]> = {};
    for (const [key, val] of reqInfo.headers) {
      const lower = key.toLowerCase();
      const prev = outHeaders[lower];
      if (prev === undefined) outHeaders[lower] = val;
      else if (Array.isArray(prev)) prev.push(val);
      else outHeaders[lower] = [prev, val];
    }
    outHeaders.host = target.authority;

    let settled = false;
    const transport = target.secure ? https : http;
    const upstream = transport.request({
      hostname: target.hostname,
      port: reqInfo.port,
      method: reqInfo.method,
      path: reqInfo.path,
      headers: outHeaders,
      ca: target.ca,
      timeout: 30_000,
    }, res => {
      settled = true;
      const headers: Array<[string, string]> = [];
      for (const [key, val] of Object.entries(res.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) for (const v of val) headers.push([key, v]);
        else headers.push([key, key === "location" ? localProxyLocation(val, target.authority) : val]);
      }
      const stream = new PassThrough();
      res.pipe(stream);
      resolve({
        status: res.statusCode ?? 502,
        headers,
        stream,
        abort: () => {
          upstream.destroy();
          stream.destroy();
        },
      });
    });

    upstream.on("timeout", () => upstream.destroy(Object.assign(new Error("upstream request timeout"), { code: "ETIMEDOUT" })));
    upstream.on("error", err => {
      if (settled) return;
      settled = true;
      upstreams.forget(reqInfo.port);
      const code = (err as NodeJS.ErrnoException).code;
      reject(new TunnelError(code === "ETIMEDOUT" ? 504 : 502, err.message));
    });
    if (reqInfo.body) {
      reqInfo.body.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}

async function openCenterLocalWebSocket(
  reqInfo: { port: number; path: string; headers: Array<[string, string]>; protocols?: string[] },
  upstreams: ReturnType<typeof createProxyUpstreamResolver>,
): Promise<ProxyWebSocketTunnel> {
  const target = await upstreams.resolve(reqInfo.port);
  return new Promise<ProxyWebSocketTunnel>((resolve, reject) => {
    const flatHeaders: Record<string, string> = {};
    for (const [k, v] of reqInfo.headers) {
      const lower = k.toLowerCase();
      if (lower === "accept-encoding" || lower.startsWith("sec-websocket-")) continue;
      flatHeaders[lower] = flatHeaders[lower] ? `${flatHeaders[lower]}, ${v}` : v;
    }
    flatHeaders.host = target.authority;

    let opened = false;
    let msgCb: ((data: Buffer, binary: boolean) => void) | undefined;
    let closeCb: ((code?: number, reason?: string) => void) | undefined;
    const upstream = new WebSocket(`${target.secure ? "wss" : "ws"}://${target.authority}${reqInfo.path}`, reqInfo.protocols, {
      handshakeTimeout: 15_000,
      headers: flatHeaders,
      ca: target.ca,
    });

    upstream.on("open", () => {
      opened = true;
      resolve({
        protocol: upstream.protocol || undefined,
        send(data, binary) {
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(binary ? data : data.toString("utf8"), { binary });
          }
        },
        close(code, reason) {
          const clean = safeWsCloseCode(code);
          if (clean !== undefined) upstream.close(clean, truncateWsCloseReason(reason ?? ""));
          else upstream.terminate();
        },
        onMessage(cb) { msgCb = cb; },
        onClose(cb) { closeCb = cb; },
      });
    });
    upstream.on("message", (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      msgCb?.(buf, isBinary);
    });
    upstream.on("close", (code, reason) => {
      if (opened) closeCb?.(safeWsCloseCode(code), reason?.toString("utf8"));
    });
    upstream.on("error", err => {
      if (!opened) reject(new TunnelError(502, err.message));
      else closeCb?.(1006, truncateWsCloseReason(err.message));
    });
  });
}

function hostNameOnly(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end >= 0 ? hostHeader.slice(0, end + 1) : hostHeader;
  }
  const colon = hostHeader.indexOf(":");
  return colon >= 0 ? hostHeader.slice(0, colon) : hostHeader;
}

/**
 * Origin-level port forwarding pool supporting:
 * 1. On-demand dynamic HTTP/HTTPS ports (`portStart..portEnd`, default `39000..39999`)
 *    with full HTTP + WebSocket/HMR forwarding and unmodified root paths (`/`).
 * 2. Reserved wildcard subdomain hook (`SUPERAGENT_PREVIEW_DOMAIN`) sharing the
 *    exact same cryptographic ticket handshake and WebSocket/HTTP tunnel.
 */
export function createPortForwardPool(options: PortPoolOptions) {
  const localUpstreams = createProxyUpstreamResolver();
  const portStart = options.portStart ?? 39000;
  const portEnd = options.portEnd ?? 39999;
  const useEphemeral = options.useEphemeral ?? (portStart === 0);
  const idleMs = options.idleMs ?? 30 * 60 * 1000;
  const previewDomain = options.previewDomain?.toLowerCase().replace(/^\.+|\.+$/g, "") || undefined;
  const staticBlocked = new Set<number>(options.blockedPorts ?? []);
  const tlsCreds = options.tls
    ? { host: options.tls.host, key: readFileSync(options.tls.key), cert: readFileSync(options.tls.cert) }
    : null;

  const slotsById = new Map<string, ActiveSlot>();
  const slotByTargetKey = new Map<string, ActiveSlot>();
  const allocatedPorts = new Set<number>();
  const tickets = new Map<string, PendingTicket>();
  const cookieSessions = new Map<string, SlotCookieSession>();
  const negotiatedProto = new WeakMap<IncomingMessage, string>();

  function slotBlocked(port: number): { blocked: boolean; reason?: string } {
    const base = isBlockedProxyPort(port, staticBlocked);
    if (base.blocked) return base;
    if (allocatedPorts.has(port)) return { blocked: true, reason: `port ${port} is a center proxy slot` };
    return { blocked: false };
  }

  function proxyLocalHttp(req: Parameters<typeof proxyCenterLocalhost>[0]): Promise<ProxyResponseStream> {
    const blocked = slotBlocked(req.port);
    if (blocked.blocked) return Promise.reject(new TunnelError(403, blocked.reason ?? "port forwarding prohibited"));
    return proxyCenterLocalhost(req, localUpstreams);
  }

  function authorizeSlotRequest(slot: ActiveSlot, req: IncomingMessage): boolean {
    if (options.isCliToken(bearerToken(req))) return true;
    const cookieVal = cookieFromRequest(req, PROXY_AUTH_COOKIE);
    if (!cookieVal) return false;
    const entry = cookieSessions.get(cookieVal);
    if (!entry || entry.slotId !== slot.slotId) return false;
    if (!options.isSessionValid(entry.sessionToken)) {
      cookieSessions.delete(cookieVal);
      return false;
    }
    return true;
  }

  function issueTicket(slotId: string, sessionToken: string): string {
    const now = Date.now();
    for (const [k, t] of tickets) {
      if (t.expiresAt <= now) tickets.delete(k);
    }
    const token = randomBytes(32).toString("base64url");
    tickets.set(token, { slotId, sessionToken, expiresAt: now + TICKET_TTL_MS });
    return token;
  }

  function consumeTicket(slotId: string, provided: string | null): PendingTicket | null {
    if (!provided) return null;
    const now = Date.now();
    for (const [k, t] of tickets) {
      if (t.expiresAt <= now) tickets.delete(k);
    }
    const ticket = tickets.get(provided);
    if (!ticket || ticket.slotId !== slotId || !matchesSecret(provided, provided)) return null;
    tickets.delete(provided);
    return ticket;
  }

  async function handleSlotHttp(slot: ActiveSlot, req: IncomingMessage, res: ServerResponse): Promise<void> {
    slot.lastActiveAt = Date.now();
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      json(res, 400, { error: "invalid request url" });
      return;
    }

    if (url.pathname === "/_sa_auth") {
      const provided = url.searchParams.get("ticket");
      const ticket = consumeTicket(slot.slotId, provided);
      if (!ticket || !options.isSessionValid(ticket.sessionToken)) {
        json(res, 401, { error: "invalid or expired proxy auth ticket" });
        return;
      }
      const nextRaw = url.searchParams.get("next") ?? "/";
      const nextPath = nextRaw.startsWith("/") && !nextRaw.startsWith("//") ? nextRaw : "/";
      const cookieSecret = randomBytes(32).toString("base64url");
      cookieSessions.set(cookieSecret, { slotId: slot.slotId, sessionToken: ticket.sessionToken });
      const encrypted = slot.useTls || Boolean((req.socket as { encrypted?: boolean }).encrypted);
      const secure = encrypted ? "; Secure" : "";
      res.writeHead(302, {
        "set-cookie": `${PROXY_AUTH_COOKIE}=${cookieSecret}; HttpOnly; SameSite=Lax; Path=/${secure}`,
        location: nextPath,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (!authorizeSlotRequest(slot, req)) {
      json(res, 401, { error: "unauthorized proxy session" });
      return;
    }

    const method = req.method ?? "GET";
    const forwardPath = `${url.pathname}${url.search}`;
    const hasBody = method !== "GET" && method !== "HEAD" && (
      req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined
    );
    const reqPayload = {
      port: slot.targetPort,
      method,
      path: forwardPath,
      headers: forwardRequestHeaders(req),
      body: hasBody ? req : null,
    };

    let upstream: ProxyResponseStream;
    try {
      upstream = slot.workerId === "center"
        ? await proxyLocalHttp(reqPayload)
        : await options.proxyHttp(slot.workerId, reqPayload);
    } catch (err) {
      if (err instanceof TunnelError) {
        json(res, err.status, { error: err.message });
        return;
      }
      logError("port pool proxy request", err);
      json(res, 502, { error: "port forwarding failed" });
      return;
    }

    const headerEntries: Array<[string, string]> = [];
    for (const [key, val] of upstream.headers) {
      const lower = key.toLowerCase();
      if (STRIP_RES_HEADERS.has(lower)) continue;
      if (lower === "location") {
        headerEntries.push([lower, rewriteRootOriginLocation(val, slot.targetPort)]);
        continue;
      }
      headerEntries.push([lower, val]);
    }

    res.writeHead(upstream.status, toHeaderObject(headerEntries));
    res.on("close", () => {
      if (!res.writableEnded) upstream.abort();
    });
    upstream.stream.on("error", err => {
      logError("port pool stream", err);
      if (!res.destroyed) res.destroy();
    });
    upstream.stream.pipe(res);
  }

  async function handleSlotUpgrade(slot: ActiveSlot, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    slot.lastActiveAt = Date.now();
    if (!authorizeSlotRequest(slot, req)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const rawProto = req.headers["sec-websocket-protocol"];
    const protocols = typeof rawProto === "string"
      ? rawProto.split(",").map(p => p.trim()).filter(Boolean).slice(0, 16)
      : undefined;

    let tunnel: ProxyWebSocketTunnel;
    try {
      const reqInfo = {
        port: slot.targetPort,
        path: `${url.pathname}${url.search}`,
        headers: forwardRequestHeaders(req),
        ...(protocols?.length ? { protocols } : {}),
      };
      tunnel = slot.workerId === "center"
        ? await openCenterLocalWebSocket(reqInfo, localUpstreams)
        : await options.openProxyWebSocket(slot.workerId, reqInfo);
    } catch (err) {
      const status = err instanceof TunnelError && err.status === 403 ? "403 Forbidden" : "502 Bad Gateway";
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }

    if (tunnel.protocol) negotiatedProto.set(req, tunnel.protocol);
    const wss = slot.wss;
    if (!wss) {
      tunnel.close(1001, "slot closing");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, clientWs => {
      slot.activeClients.add(clientWs);
      clientWs.on("message", (data, isBinary) => {
        slot.lastActiveAt = Date.now();
        const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        tunnel.send(buf, isBinary);
      });
      clientWs.on("close", (code, reason) => {
        slot.activeClients.delete(clientWs);
        tunnel.close(safeWsCloseCode(code), reason?.toString("utf8"));
      });
      clientWs.on("error", () => {
        slot.activeClients.delete(clientWs);
        tunnel.close(1006, "client socket error");
      });
      tunnel.onMessage((data, isBinary) => {
        slot.lastActiveAt = Date.now();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(isBinary ? data : data.toString("utf8"), { binary: isBinary });
        }
      });
      tunnel.onClose((code, reason) => {
        slot.activeClients.delete(clientWs);
        const clean = safeWsCloseCode(code);
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          if (clean !== undefined) clientWs.close(clean, truncateWsCloseReason(reason ?? ""));
          else clientWs.close();
        }
      });
    });
  }

  function createSlotWss(): WebSocketServer {
    return new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols, req) => {
        const chosen = negotiatedProto.get(req);
        if (chosen && protocols.has(chosen)) return chosen;
        return false;
      },
    });
  }

  async function bindSlotServer(
    server: Server,
    bindHost: string,
  ): Promise<number> {
    if (useEphemeral) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, bindHost, () => resolve());
      });
      const addr = server.address();
      if (!addr || typeof addr !== "object") throw new Error("failed to inspect allocated proxy port");
      return addr.port;
    }

    for (let candidate = portStart; candidate <= portEnd; candidate++) {
      if (slotBlocked(candidate).blocked) continue;
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            server.off("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(candidate, bindHost);
        });
        return candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
        throw err;
      }
    }
    throw new TunnelError(503, `no available proxy ports in range ${portStart}-${portEnd}`);
  }

  function closeSlot(slotId: string): boolean {
    const slot = slotsById.get(slotId);
    if (!slot) return false;
    slotsById.delete(slotId);
    slotByTargetKey.delete(slot.key);
    if (slot.allocatedPort !== undefined) allocatedPorts.delete(slot.allocatedPort);
    for (const [k, c] of cookieSessions) {
      if (c.slotId === slotId) cookieSessions.delete(k);
    }
    for (const [k, t] of tickets) {
      if (t.slotId === slotId) tickets.delete(k);
    }
    for (const ws of slot.activeClients) ws.terminate();
    slot.activeClients.clear();
    slot.wss?.close();
    slot.server?.close();
    return true;
  }

  async function openSlot(params: {
    workerId: string;
    port: number;
    path?: string;
    protocol: "http" | "https";
    hostHeader?: string;
    sessionToken: string;
  }): Promise<PortForwardSlotInfo> {
    const { workerId, port } = params;
    if (workerId !== "center" && !nameSchema.safeParse(workerId).success) {
      throw new TunnelError(400, "invalid workerId");
    }
    const blocked = slotBlocked(port);
    if (blocked.blocked) {
      throw new TunnelError(403, blocked.reason ?? "port forwarding prohibited");
    }

    const wantTls = params.protocol === "https" && tlsCreds !== null;
    const subPath = params.path && params.path.trim() ? (params.path.trim().startsWith("/") ? params.path.trim() : `/${params.path.trim()}`) : "/";
    const mode: "port" | "subdomain" = previewDomain ? "subdomain" : "port";
    const key = `${mode}:${wantTls ? "https" : "http"}:${workerId}:${port}`;

    let slot = slotByTargetKey.get(key);
    if (slot) {
      slot.lastActiveAt = Date.now();
      const ticket = issueTicket(slot.slotId, params.sessionToken);
      const authUrl = `${slot.origin}/_sa_auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(subPath)}`;
      return {
        slotId: slot.slotId,
        workerId: slot.workerId,
        port: slot.targetPort,
        mode: slot.mode,
        ...(slot.allocatedPort !== undefined && { allocatedPort: slot.allocatedPort }),
        origin: slot.origin,
        url: authUrl,
        createdAt: slot.createdAt,
        lastActiveAt: new Date(slot.lastActiveAt).toISOString(),
      };
    }

    const slotId = randomUUID().slice(0, 12);
    const createdAt = new Date().toISOString();

    if (previewDomain) {
      const reqHostPort = params.hostHeader?.includes(":") ? `:${params.hostHeader.split(":").pop()}` : "";
      const scheme = params.protocol;
      const origin = `${scheme}://${slotId}.${previewDomain}${reqHostPort}`;
      slot = {
        slotId,
        key,
        workerId,
        targetPort: port,
        mode: "subdomain",
        useTls: wantTls,
        origin,
        wss: createSlotWss(),
        activeClients: new Set(),
        createdAt,
        lastActiveAt: Date.now(),
      };
    } else {
      const bindHost = wantTls && tlsCreds ? tlsCreds.host : options.httpHost;
      const publicHost = hostNameOnly(params.hostHeader) || (bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost);
      const wss = createSlotWss();

      const slotPlaceholder: ActiveSlot = {
        slotId,
        key,
        workerId,
        targetPort: port,
        mode: "port",
        useTls: wantTls,
        origin: "",
        wss,
        activeClients: new Set(),
        createdAt,
        lastActiveAt: Date.now(),
      };

      const handler = (req: IncomingMessage, res: ServerResponse) => {
        void handleSlotHttp(slotPlaceholder, req, res).catch(err => {
          logError("port pool http", err);
          if (!res.headersSent) json(res, 500, { error: "internal proxy error" });
          else res.end();
        });
      };

      const server = wantTls && tlsCreds
        ? createHttpsServer({ key: tlsCreds.key, cert: tlsCreds.cert, minVersion: "TLSv1.2" }, handler)
        : createHttpServer(handler);

      server.on("upgrade", (req, socket, head) => {
        void handleSlotUpgrade(slotPlaceholder, req, socket, head).catch(err => {
          logError("port pool ws upgrade", err);
          socket.destroy();
        });
      });

      const allocatedPort = await bindSlotServer(server, bindHost);
      allocatedPorts.add(allocatedPort);
      slotPlaceholder.server = server;
      slotPlaceholder.allocatedPort = allocatedPort;
      slotPlaceholder.origin = `${wantTls ? "https" : "http"}://${publicHost}:${allocatedPort}`;
      slot = slotPlaceholder;
    }

    slotsById.set(slot.slotId, slot);
    slotByTargetKey.set(slot.key, slot);

    const ticket = issueTicket(slot.slotId, params.sessionToken);
    const authUrl = `${slot.origin}/_sa_auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(subPath)}`;
    return {
      slotId: slot.slotId,
      workerId: slot.workerId,
      port: slot.targetPort,
      mode: slot.mode,
      ...(slot.allocatedPort !== undefined && { allocatedPort: slot.allocatedPort }),
      origin: slot.origin,
      url: authUrl,
      createdAt: slot.createdAt,
      lastActiveAt: new Date(slot.lastActiveAt).toISOString(),
    };
  }

  function matchSubdomainSlot(req: IncomingMessage): ActiveSlot | null {
    if (!previewDomain) return null;
    const host = hostNameOnly(req.headers.host).toLowerCase();
    const suffix = `.${previewDomain}`;
    if (!host.endsWith(suffix)) return null;
    const sub = host.slice(0, -suffix.length);
    if (!sub || sub.includes(".")) return null;
    const slot = slotsById.get(sub);
    return slot?.mode === "subdomain" ? slot : null;
  }

  function handleSubdomainRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const slot = matchSubdomainSlot(req);
    if (!slot) return false;
    void handleSlotHttp(slot, req, res).catch(err => {
      logError("subdomain proxy http", err);
      if (!res.headersSent) json(res, 500, { error: "internal proxy error" });
      else res.end();
    });
    return true;
  }

  function handleSubdomainUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const slot = matchSubdomainSlot(req);
    if (!slot) return false;
    void handleSlotUpgrade(slot, req, socket, head).catch(err => {
      logError("subdomain proxy ws", err);
      socket.destroy();
    });
    return true;
  }

  function listSlots(): PortForwardSlotInfo[] {
    return [...slotsById.values()].map(s => ({
      slotId: s.slotId,
      workerId: s.workerId,
      port: s.targetPort,
      mode: s.mode,
      ...(s.allocatedPort !== undefined && { allocatedPort: s.allocatedPort }),
      origin: s.origin,
      url: `${s.origin}/`,
      createdAt: s.createdAt,
      lastActiveAt: new Date(s.lastActiveAt).toISOString(),
    }));
  }

  function revokeBySession(tokens: string[]): void {
    const tokenSet = new Set(tokens);
    for (const [cookieVal, entry] of cookieSessions) {
      if (tokenSet.has(entry.sessionToken)) cookieSessions.delete(cookieVal);
    }
    for (const [k, ticket] of tickets) {
      if (tokenSet.has(ticket.sessionToken)) tickets.delete(k);
    }
  }

  const idleTimer = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const slot of [...slotsById.values()]) {
      if (slot.activeClients.size === 0 && slot.lastActiveAt < cutoff) {
        closeSlot(slot.slotId);
      }
    }
  }, 60_000);
  idleTimer.unref();

  async function close(): Promise<void> {
    clearInterval(idleTimer);
    for (const slotId of [...slotsById.keys()]) {
      closeSlot(slotId);
    }
  }

  return {
    proxyLocalHttp,
    openSlot,
    closeSlot,
    listSlots,
    revokeBySession,
    handleSubdomainRequest,
    handleSubdomainUpgrade,
    close,
  };
}

export type PortForwardPool = ReturnType<typeof createPortForwardPool>;

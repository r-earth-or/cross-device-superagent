import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { bearer } from "./auth-config.js";
import { CONSOLE_HEARTBEAT_MS, type ConsoleAssistantDraft } from "../protocol/console.js";
import { WebAuth } from "./web-auth.js";

export const CONSOLE_EVENTS_PATH = "/console/events";
export const CONSOLE_SUBPROTOCOL = "superagent.console.v1";
const MAX_BUFFERED_BYTES = 512 * 1024;
const DRAFT_INTERVAL_MS = 50;
type EventFrame =
  | { type: "ready" | "invalidate" }
  | { type: "assistant_draft"; draft: ConsoleAssistantDraft | null };

type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
type PreUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
interface UpgradeRouter {
  routes: Map<string, UpgradeHandler>;
  preHandlers: PreUpgradeHandler[];
  listener: UpgradeHandler;
}

const routers = new WeakMap<Server, UpgradeRouter>();

function ensureUpgradeRouter(server: Server): UpgradeRouter {
  let router = routers.get(server);
  if (!router) {
    const routes = new Map<string, UpgradeHandler>();
    const preHandlers: PreUpgradeHandler[] = [];
    const listener: UpgradeHandler = (req, socket, head) => {
      for (const pre of preHandlers) {
        if (pre(req, socket, head)) return;
      }
      const route = routes.get(req.url ?? "");
      if (route) route(req, socket, head);
      else rejectUpgrade(socket, "404 Not Found");
    };
    router = { routes, preHandlers, listener };
    routers.set(server, router);
    server.on("upgrade", listener);
  }
  return router;
}

/** Register a host/prefix upgrade interceptor evaluated before exact path routes and 404. */
export function registerPreUpgradeHandler(server: Server, handler: PreUpgradeHandler): () => void {
  const router = ensureUpgradeRouter(server);
  router.preHandlers.push(handler);
  return () => {
    const idx = router.preHandlers.indexOf(handler);
    if (idx >= 0) router.preHandlers.splice(idx, 1);
  };
}

/** Route each upgrade to a single transport so rejection cannot race another handler. */
export function registerWebSocketUpgrade(server: Server, path: string, handler: UpgradeHandler): () => void {
  const router = ensureUpgradeRouter(server);
  if (router.routes.has(path)) throw new Error(`WebSocket upgrade already registered for ${path}`);
  router.routes.set(path, handler);
  return () => {
    if (router.routes.get(path) !== handler) return;
    router.routes.delete(path);
    if (!router.routes.size && !router.preHandlers.length) {
      server.off("upgrade", router.listener);
      routers.delete(server);
    }
  };
}

function rejectUpgrade(socket: Duplex, status: "401 Unauthorized" | "404 Not Found"): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function consoleBearer(req: IncomingMessage): string | null {
  const token = bearer(req);
  if (token) return token;

  // Browser workbench: authenticate with the HttpOnly web session cookie.
  // sameOrigin() guards against cross-site WebSocket hijacking.
  const header = req.headers["sec-websocket-protocol"];
  if (typeof header !== "string") return null;
  const protocols = header.split(",").map(value => value.trim());
  if (!protocols.includes(CONSOLE_SUBPROTOCOL)) return null;
  return WebAuth.tokenFromRequest(req);
}

/**
 * Same-site guard for the browser upgrade. Host comparison only, not scheme:
 * behind a TLS-terminating reverse proxy the page is https://host while this
 * server sees plain http on loopback, so comparing schemes would reject every
 * legitimate connection. Cross-site WebSocket hijacking rides the victim's
 * cookie, and the Host header cannot lie about which virtual host the request
 * targeted, so matching hosts is the meaningful check here.
 */
function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (origin === undefined) return true;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function attachConsoleEvents(server: Server, options: { authorize(token: string): boolean }) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    handleProtocols: offered => offered.has(CONSOLE_SUBPROTOCOL) ? CONSOLE_SUBPROTOCOL : false,
  });
  const active = new Map<WebSocket, boolean>();
  // credential -> sockets upgraded with it, so logout/password-change can end
  // already-established browser sessions instead of leaving them live for days.
  const byCredential = new Map<string, Set<WebSocket>>();
  let scheduled = false;
  let closing = false;
  let draft: ConsoleAssistantDraft | null = null;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;

  const releaseUpgrade = registerWebSocketUpgrade(server, CONSOLE_EVENTS_PATH, (req, socket, head) => {
    const token = consoleBearer(req);
    if (!token || !sameOrigin(req) || !options.authorize(token)) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit("connection", ws, token));
  });

  function send(ws: WebSocket, frame: EventFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(frame), error => {
      if (error) ws.terminate();
    });
  }

  sockets.on("connection", (ws: WebSocket, credential: string) => {
    active.set(ws, true);
    let peers = byCredential.get(credential);
    if (!peers) byCredential.set(credential, peers = new Set());
    peers.add(ws);
    ws.on("pong", () => active.set(ws, true));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      active.delete(ws);
      peers.delete(ws);
      if (!peers.size) byCredential.delete(credential);
    });
    ws.on("message", () => ws.close(1008, "console events are read-only"));
    send(ws, { type: "ready" });
    if (draft) send(ws, { type: "assistant_draft", draft });
  });

  const heartbeat = setInterval(() => {
    for (const [ws, alive] of active) {
      if (!alive) {
        ws.terminate();
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) continue;
      active.set(ws, false);
      ws.ping();
    }
  }, CONSOLE_HEARTBEAT_MS);
  heartbeat.unref();

  let closed: Promise<void> | undefined;
  return {
    /** Close every socket that was upgraded with one of these credentials
        (called when a web session ends through logout or password change). */
    revoke(credentials: string[]): void {
      for (const credential of credentials) {
        for (const ws of byCredential.get(credential) ?? []) ws.close(1000, "session ended");
      }
    },
    invalidate(): void {
      if (scheduled || closing) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!closing) for (const ws of active.keys()) send(ws, { type: "invalidate" });
      });
    },
    assistantDraft(next: ConsoleAssistantDraft | null): void {
      if (closing || (draft?.id === next?.id && draft?.text === next?.text)) return;
      draft = next;
      if (!draft) {
        clearTimeout(draftTimer);
        draftTimer = undefined;
        for (const ws of active.keys()) send(ws, { type: "assistant_draft", draft });
      } else if (!draftTimer) {
        draftTimer = setTimeout(() => {
          draftTimer = undefined;
          for (const ws of active.keys()) send(ws, { type: "assistant_draft", draft });
        }, DRAFT_INTERVAL_MS);
        draftTimer.unref();
      }
    },
    close(): Promise<void> {
      if (closed) return closed;
      closing = true;
      clearInterval(heartbeat);
      clearTimeout(draftTimer);
      releaseUpgrade();
      for (const ws of active.keys()) ws.terminate();
      return closed = new Promise(resolve => sockets.close(() => resolve()));
    },
  };
}

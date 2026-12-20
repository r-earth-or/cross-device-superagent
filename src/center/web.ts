/**
 * HTTP routing for the web workbench: login/password/logout JSON endpoints
 * under /web/<action> plus static assets under /web/static/* and the two HTML
 * shells at /. Keeping this in its own module minimizes edits to index.ts.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebAuth, WEB_CSRF_HEADER, WEB_SESSION_COOKIE, passwordLengthError } from "./web-auth.js";
import { HttpBodyError, readBody } from "./http-helpers.js";
import { logError } from "../shared/diagnostics.js";

const STATIC_ROOT = path.resolve(fileURLToPath(new URL("../web-static/", import.meta.url)));

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

// Strict CSP: everything is same-origin static files, no inline script or style.
// The workbench shell additionally allows inline styles (used by Mermaid SVG
// rendering), data/blob/https images, and same-origin preview iframes.
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

const WORKBENCH_CSP = "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; frame-src 'self' http: https:";

function securityHeaders(contentType: string, csp?: string): Record<string, string> {
  return {
    ...SECURITY_HEADERS,
    ...(csp && { "content-security-policy": csp }),
    "content-type": contentType,
    // HTML shells must never be cached: the / page depends on session state,
    // and static assets are small and local so revalidation costs nothing.
    "cache-control": "no-store",
  };
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    ...securityHeaders("application/json"),
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * CSRF guard for state-changing web endpoints. SameSite=Strict on the session
 * cookie already blocks cross-site sends; additionally requiring a custom
 * header closes the rest because a cross-site form POST cannot set one.
 */
function csrfOk(req: IncomingMessage): boolean {
  return req.headers[WEB_CSRF_HEADER] === "1";
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

function sessionCookie(req: IncomingMessage, token: string, expiresAt: number): string {
  // Secure only over TLS: loopback/intranet plain HTTP must keep working.
  const secure = (req.socket as { encrypted?: boolean }).encrypted ? "; Secure" : "";
  const maxAge = Math.ceil((expiresAt - Date.now()) / 1000);
  return `${WEB_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function serveFile(res: ServerResponse, file: string, csp?: string): void {
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { ...securityHeaders(type, csp), "content-length": statSync(file).size });
  const stream = createReadStream(file);
  // Without an error listener a mid-read failure (disk hiccup, race with a
  // rebuild rewriting the asset) would raise an uncaught exception.
  stream.on("error", err => {
    logError("web static stream", err);
    res.destroy();
  });
  stream.pipe(res);
}

/** Resolve a static path inside STATIC_ROOT, rejecting traversal. */
function resolveStatic(pathname: string): string | null {
  const relative = pathname.slice("/web/static/".length);
  if (!relative || relative.includes("\0")) return null;
  const resolved = path.resolve(STATIC_ROOT, relative);
  if (resolved !== STATIC_ROOT && !resolved.startsWith(STATIC_ROOT + path.sep)) return null;
  if (!existsSync(resolved) || !statSync(resolved).isFile()) return null;
  if (!CONTENT_TYPES[path.extname(resolved).toLowerCase()]) return null;
  return resolved;
}

/**
 * Handle a web workbench request. Returns true when the request was handled,
 * false when the path does not belong to the web namespace.
 *
 * Namespace layout:
 *   GET  /                     login or workbench shell depending on session
 *   GET  /web/static/<file>    static assets (public, no session needed)
 *   POST /web/login            {password} -> {token, mustChangePassword}
 *   POST /web/password         {currentPassword, newPassword} (session required)
 *   POST /web/logout           invalidate the current session
 */
export async function handleWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  auth: WebAuth,
  parsedUrl?: URL,
): Promise<boolean> {
  const method = req.method ?? "GET";
  let url = parsedUrl;
  if (!url) {
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      json(res, 400, { error: "invalid request url" });
      return true;
    }
  }
  const pathname = url.pathname;

  if (method === "GET" && (pathname === "/" || pathname === "/console")) {
    const token = WebAuth.tokenFromRequest(req);
    const expiresAt = auth.sessionExpiry(token);
    const signedIn = expiresAt !== null && !auth.initialPasswordPending;
    // Refresh the browser's expiry on page load and workbench overview requests.
    if (token && expiresAt !== null && signedIn && !req.headers.authorization) {
      res.setHeader("set-cookie", sessionCookie(req, token, expiresAt));
    }
    if (pathname === "/console") return false;
    const shell = path.join(STATIC_ROOT, signedIn ? "workbench.html" : "login.html");
    if (!signedIn && auth.initialPasswordPending) {
      const html = readFileSync(shell, "utf8").replace('<body class="auth">', '<body class="auth" data-initial-password="1">');
      res.writeHead(200, { ...securityHeaders("text/html; charset=utf-8"), "content-length": Buffer.byteLength(html) });
      res.end(html);
      return true;
    }
    serveFile(res, shell, signedIn ? WORKBENCH_CSP : undefined);
    return true;
  }

  if (method === "GET" && pathname.startsWith("/web/static/")) {
    const file = resolveStatic(pathname);
    if (!file) {
      json(res, 404, { error: "not found" });
      return true;
    }
    serveFile(res, file);
    return true;
  }

  if (method !== "POST") {
    if (pathname === "/" || pathname.startsWith("/web/")) {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    return false;
  }

  if (!["/web/login", "/web/password", "/web/logout"].includes(pathname)) {
    if (pathname.startsWith("/web/")) {
      json(res, 404, { error: "not found" });
      return true;
    }
    return false;
  }

  if (!csrfOk(req)) {
    json(res, 403, { error: "missing web request header" });
    return true;
  }

  if (pathname === "/web/login") {
    const ip = clientIp(req);
    if (auth.rateLimited(ip)) {
      json(res, 429, { error: "too many attempts, slow down" });
      return true;
    }
    const body = await readBody(req) as { password?: unknown };
    if (typeof body?.password !== "string") {
      json(res, 400, { error: "password must be a string" });
      return true;
    }
    const lenErr = passwordLengthError(body.password);
    if (lenErr) {
      json(res, 400, { error: lenErr });
      return true;
    }
    const outcome = await auth.login(body.password, ip);
    if (!outcome) {
      json(res, 401, { error: "invalid password" });
      return true;
    }
    res.writeHead(200, {
      ...securityHeaders("application/json"),
      "set-cookie": sessionCookie(req, outcome.token, outcome.expiresAt),
    });
    res.end(JSON.stringify({ token: outcome.token, mustChangePassword: outcome.mustChangePassword }));
    return true;
  }

  const token = WebAuth.tokenFromRequest(req);
  if (!token || !auth.authorize(token)) {
    json(res, 401, { error: "unauthorized" });
    return true;
  }

  if (pathname === "/web/logout") {
    auth.logout(token);
    res.writeHead(200, {
      ...securityHeaders("application/json"),
      "set-cookie": `${WEB_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  // /web/password — throttled like login: it verifies the current password.
  const ip = clientIp(req);
  if (auth.rateLimited(ip)) {
    json(res, 429, { error: "too many attempts, slow down" });
    return true;
  }
  const body = await readBody(req) as { currentPassword?: unknown; newPassword?: unknown };
  if (typeof body?.currentPassword !== "string" || typeof body?.newPassword !== "string") {
    json(res, 400, { error: "currentPassword and newPassword must be strings" });
    return true;
  }
  const lengthError = passwordLengthError(body.currentPassword) ?? passwordLengthError(body.newPassword);
  if (lengthError) {
    json(res, 400, { error: lengthError });
    return true;
  }
  const result = await auth.changePassword(body.currentPassword, body.newPassword);
  if (!result.ok) {
    if (result.status === 401) auth.recordPasswordFailure(ip);
    json(res, result.status, { error: result.error });
    return true;
  }
  // Sessions are invalidated including the current one; clear the cookie.
  res.writeHead(200, {
    ...securityHeaders("application/json"),
    "set-cookie": `${WEB_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
  });
  res.end(JSON.stringify({ ok: true }));
  return true;
}

/** Convenience wrapper so index.ts wiring stays a single call site. */
export function createWebHandler(auth: WebAuth) {
  return async (req: IncomingMessage, res: ServerResponse, url?: URL): Promise<boolean> => {
    try {
      return await handleWebRequest(req, res, auth, url);
    } catch (err) {
      if (err instanceof HttpBodyError) {
        if (!res.headersSent) json(res, err.status, { error: err.message });
        else res.end();
        return true;
      }
      logError("web request", err);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
      return true;
    }
  };
}

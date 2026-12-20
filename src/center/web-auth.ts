/**
 * Web workbench authentication: a single shared password (single user, no
 * multi-tenancy) with scrypt password hashing. Persist only the SHA-256 digest
 * and expiry of each session so login survives a restart of the center.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import type { CenterStore } from "./store.js";
import { bearer } from "./auth-config.js";

const PASSWORD_HASH_META = "web.passwordHash";
const INITIAL_PENDING_META = "web.initialPasswordPending";
const SESSION_RENEWAL_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * SESSION_RENEWAL_INTERVAL_MS;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
// Passwords longer than this are rejected before hashing: scrypt cost is
// length-independent, but multi-megabyte passwords are never legitimate and
// hashing them is pure waste.
export const MAX_PASSWORD_LENGTH = 1024;
// Per-IP throttling for password verification: a slow trickle of failures per
// minute, not per second — scrypt verification already costs ~10ms per try.
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 10;
// Entries expire after two windows without a new failure, so the map stays small.
export interface WebAuthRateLimit {
  windowMs: number;
  maxAttempts: number;
}

const scryptAsync = promisify(scrypt) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number },
) => Promise<Buffer>;

function sessionHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function hashPassword(password: string, salt?: Buffer): Promise<string> {
  const useSalt = salt ?? randomBytes(16);
  const hash = await scryptAsync(password, useSalt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt:${SCRYPT.N}:${SCRYPT.r}:${SCRYPT.p}:${useSalt.toString("hex")}:${hash.toString("hex")}`;
}

/** Synchronous hash for the one-time initial-password generation at startup,
    before the server accepts traffic: the event-loop argument does not apply. */
function hashPasswordSync(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt:${SCRYPT.N}:${SCRYPT.r}:${SCRYPT.p}:${salt.toString("hex")}:${hash.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) {
    // Run a dummy scrypt so a missing password hash cannot be distinguished
    // from a wrong password by response timing.
    await scryptAsync(password, randomBytes(16), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
    return false;
  }
  const parts = stored.split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  let expected: Buffer;
  try {
    expected = await scryptAsync(password, Buffer.from(saltHex, "hex"), Buffer.from(hashHex, "hex").length,
      { N: Number(n), r: Number(r), p: Number(p) });
  } catch {
    return false;
  }
  const actual = Buffer.from(hashHex, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Readable 12-character initial password from an unambiguous base32-ish alphabet. */
function generateInitialPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(12);
  return [...bytes].map(byte => alphabet[byte % alphabet.length]).join("");
}

/**
 * Check a password string is a string within the length bounds used on every
 * verification path. Returns a stable error message or null when acceptable.
 */
export function passwordLengthError(password: unknown): string | null {
  if (typeof password !== "string" || password.length === 0) return "password must be a non-empty string";
  if (password.length > MAX_PASSWORD_LENGTH) return `password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  return null;
}

export class WebAuth {
  /** Credentials seen by this process, for closing its live sockets on revocation. */
  private readonly activeTokens = new Map<string, string>();
  /** ip -> timestamps of recent failed password attempts (in-memory throttling). */
  private readonly attempts = new Map<string, number[]>();
  /** Called with every session token when a password change or logout ends
      sessions, so listeners (e.g. the events WebSocket) can drop them too. */
  private onSessionsRevoked: ((tokens: string[]) => void) | null = null;

  private readonly windowMs: number;
  private readonly maxAttempts: number;

  constructor(
    private readonly store: CenterStore,
    private readonly stateDir: string,
    log: (line: string) => void = line => process.stdout.write(line + "\n"),
    rateLimit?: Partial<WebAuthRateLimit>,
  ) {
    this.windowMs = rateLimit?.windowMs ?? RATE_LIMIT_WINDOW_MS;
    this.maxAttempts = rateLimit?.maxAttempts ?? RATE_LIMIT_MAX_ATTEMPTS;
    this.pruneExpiredSessions(Date.now());
    if (!store.getMeta(PASSWORD_HASH_META)) {
      const initial = generateInitialPassword();
      store.setMeta(PASSWORD_HASH_META, hashPasswordSync(initial));
      store.setMeta(INITIAL_PENDING_META, "1");
      const file = path.join(stateDir, "initial-password.txt");
      writeFileSync(file, initial + "\n", { mode: 0o600 });
      // Printed exactly once, at the moment the initial password is generated.
      log(`web initial password: ${initial}`);
    }
  }

  /** Register the revoke hook once (from index.ts wiring). */
  setRevokeHook(hook: (tokens: string[]) => void): void {
    this.onSessionsRevoked = hook;
  }

  private passwordHash(): string | null {
    return this.store.getMeta(PASSWORD_HASH_META);
  }

  /** True while the generated initial password has not been changed yet. */
  get initialPasswordPending(): boolean {
    return this.store.getMeta(INITIAL_PENDING_META) === "1";
  }

  private pruneAttempts(now: number): void {
    for (const [ip, stamps] of this.attempts) {
      if (stamps.some(at => now - at < 2 * this.windowMs)) continue;
      this.attempts.delete(ip);
    }
  }

  /** True when this IP has burned through its failure budget for the window. */
  rateLimited(ip: string): boolean {
    const now = Date.now();
    this.pruneAttempts(now);
    const recent = this.attempts.get(ip);
    if (!recent) return false;
    const active = recent.filter(at => now - at < this.windowMs);
    if (active.length) this.attempts.set(ip, active);
    else this.attempts.delete(ip);
    return active.length >= this.maxAttempts;
  }

  private recordFailure(ip: string): void {
    const now = Date.now();
    const recent = (this.attempts.get(ip) ?? []).filter(at => now - at < this.windowMs);
    recent.push(now);
    this.attempts.set(ip, recent);
  }

  /** Record one failed password verification for an IP (password change path). */
  recordPasswordFailure(ip: string): void {
    this.recordFailure(ip);
  }

  private pruneExpiredSessions(now: number): void {
    const expired = this.store.db.prepare("DELETE FROM web_sessions WHERE expires_at <= ? RETURNING token_hash")
      .all(now) as Array<{ token_hash: string }>;
    const revoked: string[] = [];
    for (const { token_hash: hash } of expired) {
      const token = this.activeTokens.get(hash);
      this.activeTokens.delete(hash);
      if (token) revoked.push(token);
    }
    if (revoked.length) this.onSessionsRevoked?.(revoked);
  }

  /**
   * Re-check the password for a sensitive action by an already signed-in
   * user (installing a plugin, for instance). Shares the login rate limit.
   */
  async confirmPassword(password: string, ip: string): Promise<boolean> {
    const passwordHash = this.passwordHash();
    if (this.rateLimited(ip) || passwordLengthError(password) !== null ||
        !(await verifyPassword(password, passwordHash)) || passwordHash !== this.passwordHash()) {
      this.recordFailure(ip);
      return false;
    }
    return true;
  }

  /**
   * Verify a password and, on success, create a session token. Returns null on
   * failure (also recording the attempt for rate limiting).
   */
  async login(password: string, ip: string): Promise<{ token: string; expiresAt: number; mustChangePassword: boolean } | null> {
    const passwordHash = this.passwordHash();
    if (this.rateLimited(ip) || passwordLengthError(password) !== null ||
        !(await verifyPassword(password, passwordHash)) || passwordHash !== this.passwordHash()) {
      this.recordFailure(ip);
      return null;
    }
    this.attempts.delete(ip);
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const hash = sessionHash(token);
    this.pruneExpiredSessions(now);
    this.store.db.prepare("INSERT INTO web_sessions (token_hash, expires_at) VALUES (?, ?)").run(hash, expiresAt);
    this.activeTokens.set(hash, token);
    return { token, expiresAt, mustChangePassword: this.initialPasswordPending };
  }

  /** Return the expiry of a live session, renewing it at most once per day. */
  sessionExpiry(token: string | null): number | null {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const hash = sessionHash(token);
    const session = this.store.db.prepare("SELECT expires_at FROM web_sessions WHERE token_hash = ?")
      .get(hash) as { expires_at: number } | undefined;
    const now = Date.now();
    if (!session || session.expires_at <= now) return null;
    this.activeTokens.set(hash, token);
    const expiresAt = now + SESSION_TTL_MS;
    if (expiresAt - session.expires_at >= SESSION_RENEWAL_INTERVAL_MS) {
      this.store.db.prepare("UPDATE web_sessions SET expires_at = ? WHERE token_hash = ?").run(expiresAt, hash);
      return expiresAt;
    }
    return session.expires_at;
  }

  logout(token: string): void {
    const hash = sessionHash(token);
    this.store.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(hash);
    this.activeTokens.delete(hash);
    this.onSessionsRevoked?.([token]);
  }

  /**
   * Change the password after verifying the current one. On success every
   * existing session is invalidated and the initial-password state is cleared.
   */
  async changePassword(currentPassword: string, newPassword: string):
    Promise<{ ok: true } | { ok: false; error: string; status: number }> {
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return { ok: false, error: "new password must be at least 8 characters", status: 400 };
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      return { ok: false, error: `new password must be at most ${MAX_PASSWORD_LENGTH} characters`, status: 400 };
    }
    const currentHash = this.passwordHash();
    if (passwordLengthError(currentPassword) !== null || !(await verifyPassword(currentPassword, currentHash))) {
      return { ok: false, error: "current password incorrect", status: 401 };
    }
    const newHash = await hashPassword(newPassword);
    if (currentHash !== this.passwordHash()) return { ok: false, error: "current password incorrect", status: 401 };
    this.store.transaction(() => {
      this.store.setMeta(PASSWORD_HASH_META, newHash);
      this.store.setMeta(INITIAL_PENDING_META, "0");
      this.store.db.exec("DELETE FROM web_sessions");
    });
    const revoked = [...this.activeTokens.values()];
    this.activeTokens.clear();
    this.onSessionsRevoked?.(revoked);
    const file = path.join(this.stateDir, "initial-password.txt");
    if (existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        // best effort; the pending marker is already cleared
      }
    }
    return { ok: true };
  }

  /** Extract the web session token from a cookie or an Authorization bearer header. */
  static tokenFromRequest(req: IncomingMessage): string | null {
    const token = bearer(req);
    if (token) return token;
    const cookie = req.headers.cookie;
    if (cookie) {
      for (const part of cookie.split(";")) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        if (part.slice(0, index).trim() === "superagent_web") {
          return part.slice(index + 1).trim() || null;
        }
      }
    }
    return null;
  }

  /** Authorization callback shared by the console HTTP API and the events WebSocket. */
  authorize(token: string | null): boolean {
    return this.sessionExpiry(token) !== null;
  }
}

export const WEB_SESSION_COOKIE = "superagent_web";
export const WEB_CSRF_HEADER = "x-superagent-web";

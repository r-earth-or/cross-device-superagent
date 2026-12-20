import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { nameSchema } from "../protocol/index.js";

export function loadOrCreateCliToken(stateDir: string): string {
  // mode only applies to directories this call creates; an existing
  // user-specified directory is never chmodded.
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "cli-token");
  if (existsSync(file)) {
    return readFileSync(file, "utf8").trim();
  }
  const token = randomBytes(24).toString("hex");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort
  }
  return token;
}

export function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

export function workerCredentials(cliToken: string): Map<string, string> {
  const credentials = new Map<string, string>();
  const used = new Set([cliToken]);
  const add = (id: string, token: unknown) => {
    if (!nameSchema.safeParse(id).success || typeof token !== "string" || !token.trim() ||
        token !== token.trim() || used.has(token) || credentials.has(id)) {
      throw new Error("Each worker requires a valid unique ID and a separate bearer token");
    }
    credentials.set(id, token);
    used.add(token);
  };
  const configured = process.env.SUPERAGENT_WORKERS_JSON;
  if (configured) {
    let entries: unknown;
    try { entries = JSON.parse(configured); } catch { throw new Error("Invalid SUPERAGENT_WORKERS_JSON"); }
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid worker credentials");
    for (const [id, token] of Object.entries(entries)) add(id, token);
  }
  const id = process.env.SUPERAGENT_WORKER_ID;
  const token = process.env.SUPERAGENT_WORKER_TOKEN;
  if (id || token) add(id ?? "", token);
  return credentials;
}

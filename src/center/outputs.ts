import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { FILE_TRANSFER_MAX_BYTES } from "../protocol/worker-ws.js";
import { errorMessage, sanitizeSecrets } from "../shared/diagnostics.js";
import type { FsListing } from "../shared/fs-list.js";
import type { CenterStore } from "./store.js";
import { UPLOADS_DIR } from "./uploads.js";
import type { ExtraToolSpec } from "./watcher.js";
import { TunnelError } from "./worker-ws.js";

type OutputFileKind = "image" | "pdf" | "docx" | "markdown" | "text" | "binary";

export interface AggregatedOutput {
  id: string;
  kind: "web" | "file";
  title: string;
  subtitle: string;
  workerId?: string;
  port?: number;
  path?: string;
  url?: string;
  fileKind?: OutputFileKind;
  createdAt: string;
  source: "chat" | "task" | "workspace" | "proxy" | "published";
}

const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"]);
const textExtensions = new Set([
  ".txt", ".log", ".csv", ".json", ".xml", ".html", ".htm", ".yaml", ".yml",
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".py", ".sh", ".bash",
  ".css", ".scss", ".sql", ".toml", ".ini", ".env", ".rs", ".go", ".java", ".c", ".cpp", ".h",
]);

export function classifyOutputFile(filePath: string): OutputFileKind {
  const ext = path.extname(filePath.split(/[?#]/, 1)[0] ?? "").toLowerCase();
  if (imageExtensions.has(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (textExtensions.has(ext)) return "text";
  return "binary";
}

export const webOutputId = (workerId: string, port: number, route = "/") => `web:${workerId}:${port}:${route}`;
export const PUBLICATION_TOOL = "superagent_publish_output";

export interface OutputPresenceOptions {
  workspaceDir: string;
  workerOnline(workerId: string): boolean;
  listFiles(workerId: string, dirPath: string): Promise<FsListing>;
  dirCacheTtlMs?: number;
  missingTtlMs?: number;
  probeTimeoutMs?: number;
  maxDirsPerRequest?: number;
  maxCacheEntries?: number;
}

export interface OutputPresenceFilter {
  filter(outMap: Map<string, AggregatedOutput>): Promise<void>;
  markMissing(workerId: string, filePath: string): void;
}

type DirCacheEntry =
  | { kind: "missing"; expiresAt: number }
  | { kind: "entries"; files: Set<string>; truncated: boolean; expiresAt: number };

function splitOutputPath(filePath: string): { parentDir: string; baseName: string; caseInsensitive: boolean } | null {
  if (!filePath || filePath.includes("\0")) return null;
  if (/^[a-zA-Z]:[\\/]/.test(filePath)) {
    const parentDir = path.win32.dirname(filePath);
    const baseName = path.win32.basename(filePath);
    if (!baseName || parentDir === filePath) return null;
    return { parentDir, baseName, caseInsensitive: true };
  }
  const parentDir = path.posix.dirname(filePath);
  const baseName = path.posix.basename(filePath);
  if (!baseName || baseName === "/" || baseName === "~" || parentDir === filePath) return null;
  return { parentDir, baseName, caseInsensitive: false };
}

function isInsideRoot(targetPath: string, rootPath: string, followSymlink: boolean): boolean {
  if (!existsSync(rootPath)) return false;
  try {
    const root = followSymlink ? realpathSync(rootPath) : path.resolve(rootPath);
    return targetPath === root || targetPath.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

function existsInCenterWorkspace(workspaceDir: string, requestedPath: string): boolean {
  if (!requestedPath || requestedPath.includes("\0")) return false;
  const cleanRel = requestedPath.startsWith("/") ? requestedPath : path.resolve(workspaceDir, requestedPath);
  if (!isInsideRoot(path.resolve(cleanRel), workspaceDir, false)) return false;
  try {
    const real = realpathSync(cleanRel);
    if (!isInsideRoot(real, workspaceDir, true)) return false;
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

function pruneMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("output presence probe timed out")), timeoutMs);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

export function createOutputPresenceFilter(options: OutputPresenceOptions): OutputPresenceFilter {
  const dirCacheTtlMs = options.dirCacheTtlMs ?? 15_000;
  const missingTtlMs = options.missingTtlMs ?? 60_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2_500;
  const maxDirsPerRequest = options.maxDirsPerRequest ?? 20;
  const maxCacheEntries = options.maxCacheEntries ?? 256;

  const dirCache = new Map<string, DirCacheEntry>();
  const missingFiles = new Map<string, number>();

  function getCachedDir(key: string, now: number): DirCacheEntry | undefined {
    const entry = dirCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      dirCache.delete(key);
      return undefined;
    }
    return entry;
  }

  function isMarkedMissing(key: string, now: number): boolean {
    const expiresAt = missingFiles.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      missingFiles.delete(key);
      return false;
    }
    return true;
  }

  function markMissing(workerId: string, filePath: string): void {
    const parts = splitOutputPath(filePath);
    if (parts) dirCache.delete(`${workerId}\0${parts.parentDir}`);
    const key = `${workerId}\0${filePath}`;
    missingFiles.delete(key);
    missingFiles.set(key, Date.now() + missingTtlMs);
    pruneMap(missingFiles, maxCacheEntries);
  }

  async function filter(outMap: Map<string, AggregatedOutput>): Promise<void> {
    const now = Date.now();
    const groups = new Map<string, {
      workerId: string;
      parentDir: string;
      caseInsensitive: boolean;
      items: Array<{ id: string; baseName: string }>;
    }>();

    for (const [id, item] of [...outMap.entries()]) {
      if (item.kind !== "file" || !item.workerId || !item.path) continue;
      if (item.workerId === "center") {
        if (!existsInCenterWorkspace(options.workspaceDir, item.path)) outMap.delete(id);
        continue;
      }
      if (isMarkedMissing(`${item.workerId}\0${item.path}`, now)) {
        outMap.delete(id);
        continue;
      }
      if (!options.workerOnline(item.workerId)) continue;
      const parts = splitOutputPath(item.path);
      if (!parts) continue;
      const dirKey = `${item.workerId}\0${parts.parentDir}`;
      let group = groups.get(dirKey);
      if (!group) {
        if (groups.size >= maxDirsPerRequest) continue;
        group = { workerId: item.workerId, parentDir: parts.parentDir, caseInsensitive: parts.caseInsensitive, items: [] };
        groups.set(dirKey, group);
      }
      group.items.push({ id, baseName: parts.caseInsensitive ? parts.baseName.toLowerCase() : parts.baseName });
    }

    const toProbe: Array<[string, { workerId: string; parentDir: string; caseInsensitive: boolean; items: Array<{ id: string; baseName: string }> }]> = [];
    for (const entry of groups.entries()) {
      if (!getCachedDir(entry[0], now)) toProbe.push(entry);
    }

    await Promise.all(toProbe.map(async ([dirKey, group]) => {
      try {
        const listing = await withTimeout(options.listFiles(group.workerId, group.parentDir), probeTimeoutMs);
        const files = new Set<string>();
        for (const entry of listing.entries) {
          if (entry.kind !== "file") continue;
          files.add(group.caseInsensitive ? entry.name.toLowerCase() : entry.name);
        }
        dirCache.delete(dirKey);
        dirCache.set(dirKey, { kind: "entries", files, truncated: listing.truncated, expiresAt: Date.now() + dirCacheTtlMs });
        pruneMap(dirCache, maxCacheEntries);
      } catch (err) {
        if (err instanceof TunnelError && err.status === 404) {
          dirCache.delete(dirKey);
          dirCache.set(dirKey, { kind: "missing", expiresAt: Date.now() + dirCacheTtlMs });
          pruneMap(dirCache, maxCacheEntries);
        }
        // Other errors (offline, timeout, 403, etc.) fail open so valid entries stay visible.
      }
    }));

    const checkNow = Date.now();
    for (const [dirKey, group] of groups.entries()) {
      const cached = getCachedDir(dirKey, checkNow);
      if (!cached) continue;
      if (cached.kind === "missing") {
        for (const item of group.items) outMap.delete(item.id);
      } else if (!cached.truncated) {
        for (const item of group.items) {
          if (!cached.files.has(item.baseName)) outMap.delete(item.id);
        }
      }
    }
  }

  return { filter, markMissing };
}

export class OutputRegistry {
  constructor(
    private readonly store: CenterStore,
    private readonly workspaceDir: string,
    private readonly onChange: () => void,
  ) {}

  list(): AggregatedOutput[] {
    // Exclude entries made by the earlier automatic report publisher.
    return this.store.db.prepare(`
      SELECT output FROM published_outputs WHERE json_extract(output, '$.source') = 'published'
      ORDER BY created_at DESC
    `)
      .all().map(row => JSON.parse(String(row.output)) as AggregatedOutput);
  }

  private save(output: AggregatedOutput): void {
    const outcome = this.store.db.prepare(`
      INSERT INTO published_outputs(id, created_at, output) VALUES(?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, output = excluded.output
      WHERE published_outputs.output <> excluded.output
    `).run(output.id, output.createdAt, JSON.stringify(output));
    if (outcome.changes) this.onChange();
  }

  private workspacePath(requested: string): string {
    const root = realpathSync(this.workspaceDir);
    const file = realpathSync(path.resolve(this.workspaceDir, requested));
    const relative = path.relative(root, file);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        relative.split(path.sep)[0] === UPLOADS_DIR) {
      throw new Error("Publish an output file in the main workspace outside uploads.");
    }
    const info = statSync(file);
    if (!info.isFile() || info.size > FILE_TRANSFER_MAX_BYTES) throw new Error("Select a regular file within the preview size limit.");
    return relative;
  }

  tool(): ExtraToolSpec {
    const title = Type.Optional(Type.String({ minLength: 1, maxLength: 160 }));
    const description = Type.Optional(Type.String({ maxLength: 240 }));
    return {
      name: PUBLICATION_TOOL,
      label: "Publish a user-facing output",
      description: "Add a completed deliverable to the home Outputs panel. Register an existing workspace file, a website served on a local port, or the HTTP(S) URL of a deployed website.",
      parameters: Type.Union([
        Type.Object({ kind: Type.Literal("file"), path: Type.String({ minLength: 1, maxLength: 4096 }), title, description }, { additionalProperties: false }),
        Type.Object({ kind: Type.Literal("web"), port: Type.Integer({ minimum: 1, maximum: 65535 }), path: Type.Optional(Type.String({ maxLength: 4096 })), title, description }, { additionalProperties: false }),
        Type.Object({ kind: Type.Literal("web"), url: Type.String({ minLength: 1, maxLength: 4096 }), title, description }, { additionalProperties: false }),
      ]),
      execute: (_id, input) => {
        try {
          const description = typeof input.description === "string" ? input.description.trim().slice(0, 240) : "";
          const title = typeof input.title === "string" ? input.title.trim().slice(0, 160) : "";
          const common = { createdAt: new Date().toISOString(), source: "published" as const };
          let output: AggregatedOutput;
          let link: string;
          if (input.kind === "file" && typeof input.path === "string" && input.path) {
            const relative = this.workspacePath(input.path);
            output = { ...common, id: `file:center:${relative}`, kind: "file", workerId: "center",
              path: relative, title: title || path.basename(relative), subtitle: description || relative, fileKind: classifyOutputFile(relative) };
            link = `sa-file://center/${relative.split(path.sep).map(encodeURIComponent).join("/")}`;
          } else if (input.kind === "web" && typeof input.url === "string") {
            const url = new URL(input.url);
            if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
              throw new Error("Enter an HTTP or HTTPS website URL without embedded credentials.");
            }
            output = { ...common, id: `url:${url.href}`, kind: "web", url: url.href,
              title: title || url.hostname, subtitle: description || url.host };
            link = url.href;
          } else if (input.kind === "web" && typeof input.port === "number" &&
              Number.isInteger(input.port) && input.port >= 1 && input.port <= 65535) {
            const route = typeof input.path === "string" && input.path ? input.path : "/";
            if (!route.startsWith("/") || route.startsWith("//") || /[\s\\]/.test(route)) {
              throw new Error("Enter a website path beginning with a single slash.");
            }
            output = { ...common, id: webOutputId("center", input.port, route), kind: "web", workerId: "center",
              port: input.port, path: route, title: title || `主工作区:${input.port}`, subtitle: description || `端口 ${input.port}${route}` };
            link = `sa-port://center:${input.port}${route}`;
          } else {
            throw new Error("Provide an existing file path, a local port, or a deployed website URL.");
          }
          this.save(output);
          return { content: [{ type: "text", text: JSON.stringify({ title: output.title, link }) }] };
        } catch (error) {
          return { isError: true, content: [{ type: "text", text: sanitizeSecrets(errorMessage(error)) }] };
        }
      },
    };
  }
}

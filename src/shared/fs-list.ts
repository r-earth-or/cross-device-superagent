import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";

/**
 * Directory listing and file search for the preview pane's file tree. The
 * Worker runs it for its device and the center for its own workspace; both
 * apply their own access rules before calling it.
 */

export const FS_LIST_MAX_ENTRIES = 2000;
export const FS_SEARCH_MAX_RESULTS = 100;
export const FS_QUERY_MAX_CHARS = 200;
/** How many directory entries one search may visit before it stops. */
const SEARCH_VISIT_LIMIT = 40_000;
const SEARCH_MAX_DEPTH = 12;
/** Directories a search does not descend into (listing still shows them). */
const SEARCH_SKIP = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", ".cache", ".next", ".turbo",
  "dist", "build", "target", ".gradle", ".idea", ".mypy_cache", ".pytest_cache",
]);

export interface FsEntry {
  name: string;
  /** Absolute path. */
  path: string;
  kind: "dir" | "file";
  size?: number;
  mtimeMs?: number;
}

export interface FsListing {
  /** The resolved absolute directory. */
  path: string;
  entries: FsEntry[];
  truncated: boolean;
}

export class FsListError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function statusFor(error: unknown): number {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return 404;
  if (code === "EACCES" || code === "EPERM") return 403;
  return 500;
}

/** Symlinks count as what they point to; broken ones are skipped. */
async function kindOf(dir: string, entry: Dirent): Promise<"dir" | "file" | null> {
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (!entry.isSymbolicLink()) return null;
  try {
    const stat = await fs.stat(path.join(dir, entry.name));
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

function sortEntries(entries: FsEntry[]): FsEntry[] {
  return entries.sort((a, b) => a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1)
    : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

export async function listDirectory(dir: string): Promise<FsListing> {
  let raw: Dirent[];
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) throw new FsListError(400, "path is not a directory");
    raw = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof FsListError) throw error;
    throw new FsListError(statusFor(error), `${(error as NodeJS.ErrnoException).code ?? "error"}: ${dir}`);
  }
  const found: FsEntry[] = [];
  for (const entry of raw) {
    const kind = await kindOf(dir, entry);
    if (!kind) continue;
    found.push({ name: entry.name, path: path.join(dir, entry.name), kind });
  }
  sortEntries(found);
  const truncated = found.length > FS_LIST_MAX_ENTRIES;
  const entries = found.slice(0, FS_LIST_MAX_ENTRIES);
  for (const item of entries) {
    if (item.kind !== "file") continue;
    try {
      const stat = await fs.stat(item.path);
      item.size = stat.size;
      item.mtimeMs = Math.round(stat.mtimeMs);
    } catch {
      // Listed without size; the preview will report the error.
    }
  }
  return { path: dir, entries, truncated };
}

/**
 * Files and folders under `root` whose path relative to it contains every
 * whitespace-separated term of `query` (case-insensitive), breadth first so
 * shallow matches come first. Bounded in depth, visits and results.
 */
export async function searchFiles(root: string, query: string, limit = FS_SEARCH_MAX_RESULTS): Promise<FsListing> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return listDirectory(root);
  try {
    if (!(await fs.stat(root)).isDirectory()) throw new FsListError(400, "path is not a directory");
  } catch (error) {
    if (error instanceof FsListError) throw error;
    throw new FsListError(statusFor(error), `${(error as NodeJS.ErrnoException).code ?? "error"}: ${root}`);
  }
  const found: FsEntry[] = [];
  let visited = 0;
  let truncated = false;
  let level: string[] = [root];
  for (let depth = 0; depth < SEARCH_MAX_DEPTH && level.length && !truncated; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let raw: Dirent[];
      try {
        raw = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of raw) {
        if (++visited > SEARCH_VISIT_LIMIT || found.length >= limit) {
          truncated = true;
          break;
        }
        const kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : null;
        if (!kind) continue;
        const full = path.join(dir, entry.name);
        const relative = path.relative(root, full).toLowerCase();
        if (terms.every(term => relative.includes(term))) found.push({ name: entry.name, path: full, kind });
        if (kind === "dir" && !SEARCH_SKIP.has(entry.name)) next.push(full);
      }
      if (truncated) break;
    }
    level = next;
  }
  return { path: root, entries: found, truncated };
}

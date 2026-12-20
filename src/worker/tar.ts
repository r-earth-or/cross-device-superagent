import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Unpack an npm package tarball (.tgz) into `dest`, without a tar binary.
 *
 * Deliberately narrow: only regular files and directories are accepted, the
 * first path component (npm's `package/`) is stripped, and anything that
 * could land outside `dest` (absolute paths, `..`, links, devices) rejects the
 * whole archive instead of being skipped. File modes are not restored: a
 * plugin is loaded by import, never executed directly.
 */

export const TARBALL_MAX_BYTES = 50 * 1024 * 1024;
const UNPACKED_MAX_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const BLOCK = 512;

function field(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString("utf8");
}

function octal(header: Buffer, offset: number, length: number): number {
  const text = field(header, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error("corrupt tar header");
  return text ? parseInt(text, 8) : 0;
}

/** `path=...` records of a pax extended header. */
function paxPath(data: Buffer): string | undefined {
  let rest = data.toString("utf8");
  let found: string | undefined;
  while (rest.length) {
    const space = rest.indexOf(" ");
    const length = Number(rest.slice(0, space));
    if (space <= 0 || !Number.isSafeInteger(length) || length <= space) throw new Error("corrupt pax header");
    const record = rest.slice(space + 1, length - 1);
    if (record.startsWith("path=")) found = record.slice(5);
    rest = rest.slice(length);
  }
  return found;
}

function safeRelative(entryPath: string): string | null {
  if (entryPath.includes("\0") || entryPath.includes("\\")) throw new Error(`unsafe path in package: ${entryPath}`);
  const parts = entryPath.split("/").filter(part => part && part !== ".");
  if (parts.some(part => part === "..")) throw new Error(`unsafe path in package: ${entryPath}`);
  if (entryPath.startsWith("/")) throw new Error(`unsafe path in package: ${entryPath}`);
  parts.shift(); // npm's top-level directory, usually "package"
  return parts.length ? parts.join("/") : null;
}

export function extractTarball(gzipped: Buffer, dest: string): string[] {
  const tar = gunzipSync(gzipped, { maxOutputLength: UNPACKED_MAX_BYTES + BLOCK * MAX_ENTRIES * 2 });
  const root = path.resolve(dest);
  const written: string[] = [];
  let offset = 0;
  let total = 0;
  let pendingPath: string | undefined;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("truncated tarball");
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x") { pendingPath = paxPath(data); continue; }
    if (type === "g") continue; // global pax header: nothing we use
    if (type === "L") { pendingPath = data.toString("utf8").replace(/\0+$/, ""); continue; }

    const prefix = field(header, 345, 155);
    const name = pendingPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    pendingPath = undefined;
    if (written.length >= MAX_ENTRIES) throw new Error("package has too many files");

    if (type === "5") {
      const rel = safeRelative(name);
      if (rel) mkdirSync(path.join(root, rel), { recursive: true });
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "7") {
      throw new Error(`package contains a link or special file (${name}); plugins may only contain regular files`);
    }
    const rel = safeRelative(name);
    if (!rel) continue;
    const target = path.join(root, rel);
    if (!target.startsWith(root + path.sep)) throw new Error(`unsafe path in package: ${name}`);
    total += size;
    if (total > UNPACKED_MAX_BYTES) throw new Error("package is too large once unpacked");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data, { mode: 0o644, flag: "wx" });
    written.push(rel);
  }
  return written;
}

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { DEV_PLUGIN_REGISTRY_PATH, WORKER_SOCKET_ID_HEADER } from "../protocol/worker-ws.js";
import { compareSemver, isExactVersion, isNpmPackageName } from "../shared/npm-spec.js";
import { bearer } from "./auth-config.js";
import { json } from "./http-helpers.js";

/**
 * Development-only npm-compatible plugin registry served by the Center.
 *
 * Omitted from production builds (scripts/build-mode.mjs deletes the compiled
 * module when SUPERAGENT_DEV_BUILD !== "1"). Packs local plugin checkouts and
 * their exact-pinned direct dependencies on demand so dev-built Workers can
 * install and update plugins directly from the Center.
 */

interface PackageJson {
  name?: unknown;
  version?: unknown;
  files?: unknown;
  superagent?: unknown;
  dependencies?: Record<string, unknown>;
}

interface PackedPackage {
  name: string;
  version: string;
  tarball: Buffer;
  integrity: string;
  fingerprint: string;
  superagent?: Record<string, unknown>;
}

interface PackageSource {
  dir: string;
  name: string;
  version: string;
  files: string[];
  superagent?: Record<string, unknown>;
}

export interface DevPluginRegistryOptions {
  authorizeWorker(id: string, token: string): boolean;
  pluginDirs?: string[];
}

const CORE_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function defaultPluginDirs(): string[] {
  const fromEnv = process.env.SUPERAGENT_DEV_PLUGIN_DIRS?.trim();
  if (fromEnv) {
    return fromEnv.split(path.delimiter).map(entry => entry.trim()).filter(Boolean);
  }
  const parent = path.resolve(CORE_ROOT, "..");
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.endsWith("-worker-context"))
      .map(entry => path.join(parent, entry.name))
      .filter(dir => {
        const pkg = readPackageJson(dir) as (PackageJson & { superagent?: unknown }) | null;
        return Boolean(pkg?.superagent && typeof pkg.superagent === "object");
      })
      .sort();
  } catch {
    return [
      path.resolve(CORE_ROOT, "../claude-code-worker-context"),
      path.resolve(CORE_ROOT, "../codex-worker-context"),
    ].filter(dir => existsSync(path.join(dir, "package.json")));
  }
}

function readPackageJson(dir: string): PackageJson | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as PackageJson;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isTopLevelDoc(name: string): boolean {
  return /^(README|LICENSE|LICENCE|NOTICE)(\..+)?$/i.test(name);
}

function collectFiles(dir: string, pkg: PackageJson): string[] {
  const entries = new Set<string>();
  const addRelative = (rel: string) => {
    const clean = rel.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean.includes("..") || path.isAbsolute(clean)) return;
    const base = clean.split("/")[0];
    if (base === "node_modules" || base === ".git") return;
    const full = path.join(dir, clean);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      entries.add(clean);
      return;
    }
    if (!stat.isDirectory()) return;
    for (const child of readdirSync(full).sort()) {
      if (child === "node_modules" || child === ".git") continue;
      addRelative(`${clean}/${child}`);
    }
  };

  if (existsSync(path.join(dir, "package.json"))) entries.add("package.json");
  try {
    for (const child of readdirSync(dir)) {
      if (isTopLevelDoc(child)) addRelative(child);
    }
  } catch { /* ignore */ }

  const declared = Array.isArray(pkg.files)
    ? pkg.files.filter((entry): entry is string => typeof entry === "string")
    : ["dist"];
  for (const item of declared) addRelative(item);

  return [...entries].sort();
}

function resolveDependencyDir(pluginDir: string, depName: string): string | null {
  const parts = depName.split("/");
  const candidates = [
    path.join(pluginDir, "node_modules", ...parts),
    path.join(CORE_ROOT, "node_modules", ...parts),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  return null;
}

function discoverSources(pluginDirs: string[]): Map<string, PackageSource> {
  const map = new Map<string, PackageSource>();
  for (const rawDir of pluginDirs) {
    const dir = path.resolve(rawDir);
    const pkg = readPackageJson(dir);
    if (!pkg || typeof pkg.name !== "string" || !isNpmPackageName(pkg.name)) continue;
    if (typeof pkg.version !== "string" || !isExactVersion(pkg.version)) continue;
    const superagent = pkg.superagent && typeof pkg.superagent === "object" && !Array.isArray(pkg.superagent)
      ? pkg.superagent as Record<string, unknown>
      : undefined;
    map.set(`${pkg.name}@${pkg.version}`, {
      dir,
      name: pkg.name,
      version: pkg.version,
      files: collectFiles(dir, pkg),
      ...(superagent && { superagent }),
    });
    for (const [depName, depVersion] of Object.entries(pkg.dependencies ?? {})) {
      if (!isNpmPackageName(depName) || typeof depVersion !== "string" || !isExactVersion(depVersion)) continue;
      const key = `${depName}@${depVersion}`;
      if (map.has(key)) continue;
      const depDir = resolveDependencyDir(dir, depName);
      if (!depDir) continue;
      const depPkg = readPackageJson(depDir);
      if (!depPkg || depPkg.name !== depName || depPkg.version !== depVersion) continue;
      map.set(key, {
        dir: depDir,
        name: depName,
        version: depVersion,
        files: collectFiles(depDir, depPkg),
      });
    }
  }
  return map;
}

function tarHeader(nameBytes: Buffer, size: number, type: string): Buffer {
  const block = Buffer.alloc(512);
  nameBytes.copy(block, 0, 0, Math.min(nameBytes.length, 100));
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(size.toString(8).padStart(11, "0") + "\0", 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}

function paxRecord(key: string, value: string): Buffer {
  const body = `${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 2;
  for (;;) {
    const line = `${len} ${body}`;
    const actual = Buffer.byteLength(line);
    if (actual === len) return Buffer.from(line, "utf8");
    len = actual;
  }
}

function pad512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem);
}

function buildTarball(source: PackageSource): Buffer {
  const chunks: Buffer[] = [];
  for (const rel of source.files) {
    const entryPath = `package/${rel}`;
    const entryBytes = Buffer.from(entryPath, "utf8");
    const data = readFileSync(path.join(source.dir, rel));
    if (entryBytes.length > 100) {
      const pax = paxRecord("path", entryPath);
      chunks.push(tarHeader(Buffer.from("PaxHeader/entry", "utf8"), pax.length, "x"));
      chunks.push(pax, pad512(pax));
      chunks.push(tarHeader(entryBytes.subarray(0, 100), data.length, "0"));
    } else {
      chunks.push(tarHeader(entryBytes, data.length, "0"));
    }
    chunks.push(data, pad512(data));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function fingerprintSource(source: PackageSource): string {
  const hash = createHash("sha256");
  for (const rel of source.files) {
    const st = statSync(path.join(source.dir, rel));
    hash.update(`${rel}:${st.size}:${st.mtimeMs}\n`);
  }
  return hash.digest("hex");
}

function requestOrigin(req: IncomingMessage): string {
  const proto = req.socket instanceof TLSSocket ? "https" : "http";
  const host = String(req.headers.host ?? "127.0.0.1").split(",")[0].trim() || "127.0.0.1";
  return `${proto}://${host}`;
}

function encodePkgName(name: string): string {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function createDevPluginRegistryHandler(options: DevPluginRegistryOptions) {
  const prefixSegments = DEV_PLUGIN_REGISTRY_PATH.split("/").filter(Boolean);
  const cache = new Map<string, PackedPackage>();

  const packIfNeeded = (source: PackageSource): PackedPackage => {
    const key = `${source.name}@${source.version}`;
    const fingerprint = fingerprintSource(source);
    const cached = cache.get(key);
    if (cached && cached.fingerprint === fingerprint) return cached;
    const tarball = buildTarball(source);
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const packed: PackedPackage = {
      name: source.name, version: source.version, tarball, integrity, fingerprint,
      ...(source.superagent && { superagent: source.superagent }),
    };
    cache.set(key, packed);
    return packed;
  };

  const resolvePackage = (pkgName: string, versionOrTag: string): PackedPackage | null => {
    const dirs = options.pluginDirs ?? defaultPluginDirs();
    const sources = discoverSources(dirs);
    if (versionOrTag === "latest") {
      const matches = [...sources.values()]
        .filter(entry => entry.name === pkgName)
        .sort((a, b) => compareSemver(a.version, b.version));
      if (!matches.length) return null;
      return packIfNeeded(matches[matches.length - 1]);
    }
    const found = sources.get(`${pkgName}@${versionOrTag}`);
    return found ? packIfNeeded(found) : null;
  };

  const resolvePackument = (pkgName: string): PackedPackage[] => {
    const dirs = options.pluginDirs ?? defaultPluginDirs();
    const sources = discoverSources(dirs);
    return [...sources.values()]
      .filter(entry => entry.name === pkgName)
      .sort((a, b) => compareSemver(a.version, b.version))
      .map(packIfNeeded);
  };

  return async function handleDevPluginRegistry(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    segments: string[],
  ): Promise<boolean> {
    if (segments.length < prefixSegments.length) return false;
    for (let i = 0; i < prefixSegments.length; i++) {
      if (segments[i] !== prefixSegments[i]) return false;
    }
    if (method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    const workerId = req.headers[WORKER_SOCKET_ID_HEADER];
    const token = bearer(req);
    if (typeof workerId !== "string" || !token || !options.authorizeWorker(workerId, token)) {
      json(res, 401, { error: "unauthorized" });
      return true;
    }

    const rest = segments.slice(prefixSegments.length);
    // Tarball route: /-/tarball/<encodedPkg>/<version> or /-/tarball/@scope/<name>/<version>
    if (rest[0] === "-" && rest[1] === "tarball") {
      let pkgName: string | null = null;
      let version: string | null = null;
      if (rest.length === 4) {
        pkgName = safeDecode(rest[2]);
        version = safeDecode(rest[3]);
      } else if (rest.length === 5 && rest[2].startsWith("@")) {
        const scope = safeDecode(rest[2]);
        const name = safeDecode(rest[3]);
        version = safeDecode(rest[4]);
        pkgName = scope && name ? `${scope}/${name}` : null;
      }
      if (!pkgName || !version || !isNpmPackageName(pkgName) || !isExactVersion(version)) {
        json(res, 404, { error: "tarball not found in center dev registry" });
        return true;
      }
      const packed = resolvePackage(pkgName, version);
      if (!packed) {
        json(res, 404, { error: "tarball not found in center dev registry" });
        return true;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": packed.tarball.length,
        "cache-control": "no-store",
      });
      res.end(packed.tarball);
      return true;
    }

    // Packument route: /<encodedPkg> or unencoded /@scope/<name>
    const decodedFirst = rest.length >= 1 ? safeDecode(rest[0]) : null;
    const isUnencodedScopedPackument = rest.length === 2 && Boolean(decodedFirst?.startsWith("@") && !decodedFirst.includes("/"));
    if (rest.length === 1 || isUnencodedScopedPackument) {
      const pkgName = rest.length === 1
        ? decodedFirst
        : (() => {
            const name = safeDecode(rest[1]);
            return decodedFirst && name ? `${decodedFirst}/${name}` : null;
          })();
      if (!pkgName || !isNpmPackageName(pkgName)) {
        json(res, 404, { error: "package not found in center dev registry" });
        return true;
      }
      const versions = resolvePackument(pkgName);
      if (!versions.length) {
        json(res, 404, { error: "package not found in center dev registry" });
        return true;
      }
      const origin = requestOrigin(req);
      const latestPacked = versions[versions.length - 1];
      json(res, 200, {
        name: pkgName,
        "dist-tags": { latest: latestPacked.version },
        versions: Object.fromEntries(versions.map(packed => [packed.version, {
          name: packed.name,
          version: packed.version,
          ...(packed.superagent && { superagent: packed.superagent }),
          dist: {
            tarball: `${origin}${DEV_PLUGIN_REGISTRY_PATH}/-/tarball/${encodePkgName(packed.name)}/${packed.version}`,
            integrity: packed.integrity,
          },
        }])),
      });
      return true;
    }

    // Metadata route: /<encodedPkg>/<version|latest> or /@scope/<name>/<version|latest>
    let pkgName: string | null = null;
    let versionOrTag: string | null = null;
    if (rest.length === 2) {
      pkgName = safeDecode(rest[0]);
      versionOrTag = safeDecode(rest[1]);
    } else if (rest.length === 3 && rest[0].startsWith("@")) {
      const scope = safeDecode(rest[0]);
      const name = safeDecode(rest[1]);
      versionOrTag = safeDecode(rest[2]);
      pkgName = scope && name ? `${scope}/${name}` : null;
    }
    if (!pkgName || !versionOrTag || !isNpmPackageName(pkgName) || (versionOrTag !== "latest" && !isExactVersion(versionOrTag))) {
      json(res, 404, { error: "package not found in center dev registry" });
      return true;
    }
    const packed = resolvePackage(pkgName, versionOrTag);
    if (!packed) {
      json(res, 404, { error: "package not found in center dev registry" });
      return true;
    }
    const origin = requestOrigin(req);
    json(res, 200, {
      name: packed.name,
      version: packed.version,
      ...(packed.superagent && { superagent: packed.superagent }),
      dist: {
        tarball: `${origin}${DEV_PLUGIN_REGISTRY_PATH}/-/tarball/${encodePkgName(packed.name)}/${packed.version}`,
        integrity: packed.integrity,
      },
    });
    return true;
  };
}

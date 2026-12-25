import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PLUGIN_REGISTRY_CHOICES, nameSchema, type PluginRegistryChoice, type PluginRegistrySource, type PluginSource } from "../protocol/index.js";
import { DEV_PLUGIN_REGISTRY_PATH } from "../protocol/worker-ws.js";
import { compareSemver, formatNpmSpec, isExactVersion, isNpmPackageName, isPrerelease, satisfiesMinVersion, type NpmSpec } from "../shared/npm-spec.js";
import { isDevBuild, workerVersion } from "./build-info.js";
import { PLUGIN_API_VERSION, officialById, officialByPackage } from "./official-plugins.js";
import { TARBALL_MAX_BYTES, extractTarball } from "./tar.js";

declare const __SUPERAGENT_DEV_BUILD__: boolean | undefined;

/**
 * Downloading and installing plugin packages from npm.
 *
 * Nothing from the package runs during installation: there is no `npm
 * install`, no lifecycle script and no dependency resolution. The Worker
 * fetches one tarball, checks it against the registry's sha512 integrity and
 * (for official plugins, mandatorily) its npm provenance, unpacks it with a
 * strict extractor and only then records it. Plugins must therefore bundle
 * their runtime dependencies.
 *
 * Layout under the Worker state directory:
 *   plugins/installed.json        what is installed and where it came from
 *   plugins/<id>/<version>-<sha>/ one unpacked package per installed version
 */

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const NPMMIRROR_REGISTRY = "https://registry.npmmirror.com";
const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
const FETCH_TIMEOUT_MS = 60_000;
const METADATA_MAX_BYTES = 8 * 1024 * 1024;
const MAX_TARBALL_REDIRECTS = 3;

export interface PluginManifest {
  apiVersion: number;
  minWorkerVersion?: string;
  id: string;
  /** Module, relative to the package root, that exports createWorkerPlugin(host). */
  entry: string;
  /** Executable that marks the harness as installed; optional for third-party plugins. */
  binary?: string;
  /**
   * Runtime dependencies, each pinned to an exact version in the plugin's own
   * package.json. Installed one tarball each (sha512-verified, no transitive
   * dependencies, no install scripts) into the plugin's node_modules.
   */
  dependencies?: Record<string, string>;
}

/** Higher plugin version that was skipped because the current Worker is too old. */
export interface HeldBackUpgrade {
  latestVersion: string;
  minWorkerVersion?: string;
  apiVersion?: number;
}

export class PluginCompatibilityError extends Error {
  constructor(message: string, readonly required: { minWorkerVersion?: string; apiVersion?: number } = {}) {
    super(message);
    this.name = "PluginCompatibilityError";
  }
}

/** At most this many pinned dependencies per plugin. */
const MAX_PLUGIN_DEPENDENCIES = 8;

export interface InstalledPlugin {
  id: string;
  package: string;
  version: string;
  integrity: string;
  /** Unpacked package, relative to the plugins directory. */
  dir: string;
  /** Pinned dependencies installed with the plugin, for audit. */
  dependencies?: { package: string; version: string; integrity: string }[];
  manifest: PluginManifest;
  source: PluginSource;
  installedAt: string;
}

interface InstalledFile {
  plugins: InstalledPlugin[];
  /** Official plugin IDs the user uninstalled: auto discovery leaves them alone. */
  removed: string[];
}

export function pluginsDir(stateDir: string): string {
  return path.join(stateDir, "plugins");
}

function installedPath(stateDir: string): string {
  return path.join(pluginsDir(stateDir), "installed.json");
}

function registryPreferencePath(stateDir: string): string {
  return path.join(pluginsDir(stateDir), "registry.json");
}

export function readPluginRegistryPreference(stateDir: string): PluginRegistryChoice | null {
  try {
    const parsed = JSON.parse(readFileSync(registryPreferencePath(stateDir), "utf8")) as { source?: unknown };
    if (typeof parsed.source === "string" && (PLUGIN_REGISTRY_CHOICES as readonly string[]).includes(parsed.source)) {
      return parsed.source as PluginRegistryChoice;
    }
    return null;
  } catch {
    return null;
  }
}

export function writePluginRegistryPreference(stateDir: string, source: PluginRegistryChoice): void {
  if (source === "center" && !isDevBuild()) {
    throw new Error("center dev plugin registry is only available in dev builds");
  }
  const target = registryPreferencePath(stateDir);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ source }, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, target);
}

function classifyRegistryUrl(url: string): PluginRegistrySource {
  const normalized = url.replace(/\/+$/, "").toLowerCase();
  if (normalized === DEFAULT_NPM_REGISTRY) return "npm";
  if (normalized === NPMMIRROR_REGISTRY) return "npmmirror";
  return "custom";
}

export interface ResolvedPluginRegistry {
  source: PluginRegistrySource;
  url: string;
  useCenterAuth: boolean;
  allowDevUnverified: boolean;
}

export function resolvePluginRegistry(config: { stateDir: string; centerUrl: string; npmRegistry?: string }): ResolvedPluginRegistry {
  const pref = readPluginRegistryPreference(config.stateDir);
  if (typeof __SUPERAGENT_DEV_BUILD__ === "undefined" ? isDevBuild() : __SUPERAGENT_DEV_BUILD__) {
    const centerRegistry = () => ({
      source: "center" as const,
      url: `${config.centerUrl.replace(/\/+$/, "")}${DEV_PLUGIN_REGISTRY_PATH}`,
      useCenterAuth: true,
      allowDevUnverified: true,
    });
    if (pref === "center") return centerRegistry();
    if (!pref && !config.npmRegistry) return centerRegistry();
  }
  if (pref === "npm") return { source: "npm", url: DEFAULT_NPM_REGISTRY, useCenterAuth: false, allowDevUnverified: false };
  if (pref === "npmmirror") return { source: "npmmirror", url: NPMMIRROR_REGISTRY, useCenterAuth: false, allowDevUnverified: false };
  if (config.npmRegistry) {
    const clean = config.npmRegistry.replace(/\/+$/, "");
    return { source: classifyRegistryUrl(clean), url: clean, useCenterAuth: false, allowDevUnverified: false };
  }
  return { source: "npm", url: DEFAULT_NPM_REGISTRY, useCenterAuth: false, allowDevUnverified: false };
}

export function readInstalled(stateDir: string): InstalledFile {
  try {
    const parsed = JSON.parse(readFileSync(installedPath(stateDir), "utf8")) as Partial<InstalledFile>;
    return {
      plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
      removed: Array.isArray(parsed.removed) ? parsed.removed.filter(entry => typeof entry === "string") : [],
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { plugins: [], removed: [] };
    throw new Error(`cannot read ${installedPath(stateDir)}: ${(err as Error).message}`);
  }
}

function writeInstalled(stateDir: string, file: InstalledFile): void {
  const target = installedPath(stateDir);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, target);
}

/** Validate the `superagent` block of a plugin's package.json. */
export function readManifest(packageJson: unknown, options?: { workerVersion?: string }): PluginManifest {
  const pkg = packageJson as { superagent?: Record<string, unknown>; dependencies?: Record<string, unknown> } | null;
  const block = pkg?.superagent;
  if (!block || typeof block !== "object") {
    throw new Error("package.json has no \"superagent\" block: this is not a Superagent plugin");
  }
  const { apiVersion, id, entry, binary, minWorkerVersion } = block;
  if (apiVersion !== PLUGIN_API_VERSION) {
    throw new PluginCompatibilityError(
      `plugin targets plugin API ${String(apiVersion)}, this Worker implements ${PLUGIN_API_VERSION}（需要同步升级中心本体和 Worker）`,
      typeof apiVersion === "number" && Number.isInteger(apiVersion) && apiVersion > 0 ? { apiVersion } : {},
    );
  }
  if (minWorkerVersion !== undefined) {
    if (typeof minWorkerVersion !== "string" || !isExactVersion(minWorkerVersion)) {
      throw new Error("plugin manifest has an invalid minWorkerVersion");
    }
    const current = options?.workerVersion ?? workerVersion();
    if (!satisfiesMinVersion(current, minWorkerVersion)) {
      throw new PluginCompatibilityError(
        `该插件要求 Worker >= ${minWorkerVersion}（当前为 ${current}），请先同步升级中心本体和 Worker`,
        { minWorkerVersion },
      );
    }
  }
  if (typeof id !== "string" || !nameSchema.safeParse(id).success) throw new Error("plugin manifest has an invalid id");
  if (typeof entry !== "string" || !entry || entry.length > 256 || path.isAbsolute(entry) ||
      entry.split(/[\\/]/).includes("..")) {
    throw new Error("plugin manifest has an invalid entry");
  }
  if (binary !== undefined && (typeof binary !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(binary))) {
    throw new Error("plugin manifest has an invalid binary");
  }
  const dependencies: Record<string, string> = {};
  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (!isNpmPackageName(name) || typeof version !== "string" || !isExactVersion(version)) {
      throw new Error(`plugin dependency ${name}@${String(version)} must name an exact version (no ranges or tags)`);
    }
    dependencies[name] = version;
  }
  if (Object.keys(dependencies).length > MAX_PLUGIN_DEPENDENCIES) {
    throw new Error(`plugin declares more than ${MAX_PLUGIN_DEPENDENCIES} dependencies`);
  }
  return {
    apiVersion,
    ...(minWorkerVersion !== undefined && { minWorkerVersion }),
    id, entry, ...(binary !== undefined && { binary: binary as string }),
    ...(Object.keys(dependencies).length > 0 && { dependencies }),
  };
}

interface FetchOptions {
  headers?: Record<string, string>;
  allowHttpsRedirect?: boolean;
}

async function fetchBytes(url: string, maxBytes: number, options?: FetchOptions): Promise<Buffer> {
  let current = url;
  const allowRedirect = Boolean(options?.allowHttpsRedirect && !options?.headers);
  let response: Response;
  for (let redirects = 0; ; redirects++) {
    response = await fetch(current, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: allowRedirect ? "manual" : "error",
      ...(options?.headers && { headers: options.headers }),
    });
    if (allowRedirect && [301, 302, 303, 307, 308].includes(response.status)) {
      if (redirects >= MAX_TARBALL_REDIRECTS) throw new Error(`GET ${url}: too many redirects`);
      const location = response.headers.get("location");
      if (!location) throw new Error(`GET ${url}: redirect missing location`);
      const next = new URL(location, current);
      if (next.protocol !== "https:") throw new Error(`GET ${url}: refusing non-HTTPS redirect to ${next.protocol}`);
      current = next.href;
      continue;
    }
    break;
  }
  if (!response.ok) throw new Error(`GET ${current} failed: HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error(`GET ${current}: response too large`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`GET ${current}: response too large`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function fetchJson(url: string, options?: FetchOptions): Promise<unknown> {
  const bytes = await fetchBytes(url, METADATA_MAX_BYTES, options);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`GET ${url}: not JSON`);
  }
}

/** URLs the registry hands back must stay on the registry itself. */
function sameOrigin(registry: string, url: unknown, what: string): string {
  if (typeof url !== "string") throw new Error(`registry metadata has no ${what}`);
  const parsed = new URL(url);
  if (parsed.origin !== new URL(registry).origin) throw new Error(`${what} is not served by the registry: ${url}`);
  return parsed.href;
}

interface VersionDoc {
  name: string;
  version: string;
  tarball: string;
  integrity: string;
  attestationsUrl?: string;
  superagent?: { apiVersion?: unknown; minWorkerVersion?: unknown };
}

function encodePackageName(name: string): string {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function parseVersionDoc(registry: string, expectedName: string, raw: unknown, expectedVersion?: string): VersionDoc {
  const doc = raw as {
    name?: unknown; version?: unknown;
    superagent?: unknown;
    dist?: { tarball?: unknown; integrity?: unknown; attestations?: { url?: unknown } };
  } | null;
  if (!doc || typeof doc !== "object" || doc.name !== expectedName || typeof doc.version !== "string" || !isExactVersion(doc.version) ||
      (expectedVersion && doc.version !== expectedVersion)) {
    throw new Error(`registry answered with a different package than ${formatNpmSpec({ name: expectedName, ...(expectedVersion && { version: expectedVersion }) })}`);
  }
  const integrity = doc.dist?.integrity;
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new Error(`${expectedName}@${doc.version} has no sha512 integrity in the registry`);
  }
  const superagent = doc.superagent && typeof doc.superagent === "object" && !Array.isArray(doc.superagent)
    ? doc.superagent as { apiVersion?: unknown; minWorkerVersion?: unknown }
    : undefined;
  return {
    name: doc.name, version: doc.version, integrity,
    tarball: sameOrigin(registry, doc.dist?.tarball, "tarball"),
    ...(doc.dist?.attestations?.url !== undefined &&
      { attestationsUrl: sameOrigin(registry, doc.dist.attestations.url, "attestations") }),
    ...(superagent && { superagent }),
  };
}

function checkDocCompatibility(doc: VersionDoc, currentWorker: string):
  | { ok: true }
  | { ok: false; required: { minWorkerVersion?: string; apiVersion?: number }; message: string } {
  const block = doc.superagent;
  if (!block) return { ok: true };
  if (typeof block.apiVersion === "number" && block.apiVersion !== PLUGIN_API_VERSION) {
    const apiVersion = Number.isInteger(block.apiVersion) && block.apiVersion > 0 ? block.apiVersion : undefined;
    return {
      ok: false,
      required: apiVersion !== undefined ? { apiVersion } : {},
      message: `${doc.name}@${doc.version} 要求插件 API v${block.apiVersion}（当前 Worker 为 v${PLUGIN_API_VERSION}），请先同步升级中心本体和 Worker`,
    };
  }
  if (typeof block.minWorkerVersion === "string" && isExactVersion(block.minWorkerVersion) &&
      !satisfiesMinVersion(currentWorker, block.minWorkerVersion)) {
    return {
      ok: false,
      required: { minWorkerVersion: block.minWorkerVersion },
      message: `${doc.name}@${doc.version} 要求 Worker >= ${block.minWorkerVersion}（当前为 ${currentWorker}），请先同步升级中心本体和 Worker`,
    };
  }
  return { ok: true };
}

function formatHeldBackError(name: string, heldBack: HeldBackUpgrade, currentWorker: string): PluginCompatibilityError {
  const requirement = heldBack.minWorkerVersion
    ? `要求 Worker >= ${heldBack.minWorkerVersion}（当前为 ${currentWorker}）`
    : heldBack.apiVersion !== undefined
      ? `要求插件 API v${heldBack.apiVersion}（当前 Worker 为 v${PLUGIN_API_VERSION}）`
      : `与当前 Worker（${currentWorker}）不兼容`;
  return new PluginCompatibilityError(
    `未找到当前 Worker 支持的 ${name} 版本；最新版本 ${heldBack.latestVersion} ${requirement}，请先同步升级中心本体和 Worker`,
    {
      ...(heldBack.minWorkerVersion && { minWorkerVersion: heldBack.minWorkerVersion }),
      ...(heldBack.apiVersion !== undefined && { apiVersion: heldBack.apiVersion }),
    },
  );
}

async function resolveVersion(registry: string, spec: NpmSpec, headers?: Record<string, string>): Promise<VersionDoc> {
  const encoded = encodePackageName(spec.name);
  const raw = await fetchJson(`${registry}/${encoded}/${spec.version ?? "latest"}`, headers ? { headers } : undefined);
  return parseVersionDoc(registry, spec.name, raw, spec.version);
}

async function fetchCompatibleCandidates(
  registry: string, name: string, latestDoc: VersionDoc, currentWorker: string, headers?: Record<string, string>,
): Promise<VersionDoc[]> {
  const encoded = encodePackageName(name);
  const packument = await fetchJson(`${registry}/${encoded}`, headers ? { headers } : undefined) as {
    versions?: Record<string, unknown>;
  } | null;
  const versions = packument?.versions;
  if (!versions || typeof versions !== "object" || Array.isArray(versions)) return [];
  const entries = Object.entries(versions);
  const hasAnySuperagent = entries.some(([, raw]) => {
    const block = (raw as { superagent?: unknown } | null)?.superagent;
    return Boolean(block && typeof block === "object" && !Array.isArray(block));
  });
  const latestIsPre = isPrerelease(latestDoc.version);
  const candidates: VersionDoc[] = [];
  for (const [ver, raw] of entries) {
    if (!isExactVersion(ver) || ver === latestDoc.version) continue;
    if (compareSemver(ver, latestDoc.version) >= 0) continue;
    if (!latestIsPre && isPrerelease(ver)) continue;
    let doc: VersionDoc;
    try {
      doc = parseVersionDoc(registry, name, raw, ver);
    } catch {
      continue;
    }
    if (hasAnySuperagent && !doc.superagent) continue;
    if (!checkDocCompatibility(doc, currentWorker).ok) continue;
    candidates.push(doc);
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates;
}

function purl(name: string, version: string): string {
  return `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
}

/**
 * The GitHub repository that built this exact tarball, according to the npm
 * provenance attestation, or null when the package has none.
 *
 * The registry verifies the Sigstore signature of a provenance bundle when
 * the package is published, so this check trusts the registry (over TLS) for
 * the signature and re-checks the statement itself: the subject must be this
 * package version with this sha512, and the repository is read from the
 * GitHub Actions build definition.
 */
async function provenanceRepository(doc: VersionDoc, headers?: Record<string, string>): Promise<string | null> {
  if (!doc.attestationsUrl) return null;
  const body = await fetchJson(doc.attestationsUrl, headers ? { headers } : undefined) as { attestations?: Array<{ predicateType?: unknown; bundle?: unknown }> };
  const attestation = body.attestations?.find(entry => entry.predicateType === SLSA_PROVENANCE_V1);
  if (!attestation) return null;
  const envelope = (attestation.bundle as { dsseEnvelope?: { payload?: unknown; payloadType?: unknown } } | undefined)?.dsseEnvelope;
  if (typeof envelope?.payload !== "string" || envelope.payloadType !== "application/vnd.in-toto+json") {
    throw new Error("provenance attestation is malformed");
  }
  const statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")) as {
    subject?: Array<{ name?: unknown; digest?: { sha512?: unknown } }>;
    predicateType?: unknown;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: { repository?: unknown } } } };
  };
  const digest = Buffer.from(doc.integrity.slice("sha512-".length), "base64").toString("hex");
  const subject = statement.subject?.find(entry => entry.name === purl(doc.name, doc.version));
  if (statement.predicateType !== SLSA_PROVENANCE_V1 || !subject || subject.digest?.sha512 !== digest) {
    throw new Error("provenance attestation does not describe this package version");
  }
  const repository = statement.predicate?.buildDefinition?.externalParameters?.workflow?.repository;
  if (typeof repository !== "string" || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("provenance attestation names no GitHub repository");
  }
  return repository;
}

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase().replace(/\.git$/, "") === b.toLowerCase().replace(/\.git$/, "");
}

export interface InstallOptions {
  /** Validate ownership before replacing the installed package record. */
  beforeInstall?(id: string): void;
  stateDir: string;
  registry?: string;
  /** Third-party packages are refused unless the caller is the user's own console request. */
  allowThirdParty: boolean;
  /** Optional auth headers (used only for the center dev plugin registry). */
  headers?: Record<string, string>;
  /** Dev builds only: allow installing official plugins from the center dev registry without npm provenance. */
  allowDevUnverified?: boolean;
  /** Override current Worker version for compatibility checks (defaults to build-info workerVersion()). */
  workerVersion?: string;
}

const MAX_COMPAT_FALLBACK_ATTEMPTS = 8;

/** Download, verify and unpack one plugin package. Returns the recorded install. */
export async function installPlugin(
  spec: NpmSpec, options: InstallOptions,
): Promise<InstalledPlugin & { unchanged?: boolean; heldBack?: HeldBackUpgrade }> {
  if (!isNpmPackageName(spec.name) || (spec.version !== undefined && !isExactVersion(spec.version))) {
    throw new Error(`invalid package reference ${formatNpmSpec(spec)}`);
  }
  const registry = (options.registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/, "");
  const official = officialByPackage(spec.name);
  if (!official && !options.allowThirdParty) throw new Error(`${spec.name} is not an official plugin`);

  const currentWorker = options.workerVersion ?? workerVersion();
  const devUnverified = (typeof __SUPERAGENT_DEV_BUILD__ === "undefined" ? isDevBuild() : __SUPERAGENT_DEV_BUILD__)
    ? Boolean(options.allowDevUnverified)
    : false;
  const root = pluginsDir(options.stateDir);
  const expectedKind: PluginSource["kind"] = devUnverified ? "dev" : (official ? "official" : "third-party");

  const installResolvedDoc = async (
    doc: VersionDoc, heldBack?: HeldBackUpgrade,
  ): Promise<InstalledPlugin & { unchanged?: boolean; heldBack?: HeldBackUpgrade }> => {
    const repository = devUnverified ? null : await provenanceRepository(doc, options.headers);
    if (!devUnverified && official && (!repository || !sameRepository(repository, official.repository))) {
      throw new Error(repository
        ? `${doc.name}@${doc.version} was built from ${repository}, not ${official.repository}; refusing to install`
        : `${doc.name}@${doc.version} has no npm provenance; official plugins must be published with provenance`);
    }

    const currentState = readInstalled(options.stateDir);
    const existing = currentState.plugins.find(entry => entry.package === doc.name);
    if (existing && existing.version === doc.version && existing.integrity === doc.integrity &&
        existing.source.kind === expectedKind && existsSync(path.join(root, existing.dir, "package.json"))) {
      return { ...existing, unchanged: true, ...(heldBack && { heldBack }) };
    }

    const tarball = await fetchBytes(doc.tarball, TARBALL_MAX_BYTES, {
      ...(options.headers && { headers: options.headers }),
      allowHttpsRedirect: !options.headers,
    });
    const actual = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    if (actual !== doc.integrity) throw new Error(`${doc.name}@${doc.version}: downloaded tarball does not match the registry integrity`);

    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = path.join(root, `.staging-${randomUUID()}`);
    try {
      extractTarball(tarball, staging);
      const packageJson = JSON.parse(readFileSync(path.join(staging, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (packageJson.name !== doc.name || packageJson.version !== doc.version) {
        throw new Error("package.json inside the tarball does not match the registry");
      }
      const manifest = readManifest(packageJson, { workerVersion: currentWorker });
      if (!existsSync(path.join(staging, manifest.entry))) throw new Error(`plugin entry ${manifest.entry} is missing from the package`);
      if (official && manifest.id !== official.id) throw new Error(`${doc.name} declares plugin id ${manifest.id}, expected ${official.id}`);
      if (!official && officialById(manifest.id)) {
        throw new Error(`third-party package ${doc.name} claims the official plugin id ${manifest.id}`);
      }

      const dependencies = await installDependencies(registry, manifest.dependencies ?? {}, staging, options.headers);

      const state = readInstalled(options.stateDir);
      options.beforeInstall?.(manifest.id);
      const clash = state.plugins.find(entry => entry.id === manifest.id && entry.package !== doc.name);
      if (clash) throw new Error(`plugin id ${manifest.id} is already provided by ${clash.package}; uninstall it first`);

      const dir = path.join(manifest.id, `${doc.version}-${doc.integrity.slice(7, 19).replace(/[^A-Za-z0-9]/g, "_")}`);
      const target = path.join(root, dir);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      renameSync(staging, target);

      const record: InstalledPlugin = {
        id: manifest.id, package: doc.name, version: doc.version, integrity: doc.integrity, dir, manifest,
        ...(dependencies.length > 0 && { dependencies }),
        source: {
          kind: expectedKind, package: doc.name, version: doc.version,
          ...(repository && { repository }),
        },
        installedAt: new Date().toISOString(),
      };
      const previous = state.plugins.find(entry => entry.id === manifest.id);
      writeInstalled(options.stateDir, {
        plugins: [...state.plugins.filter(entry => entry.id !== manifest.id), record],
        removed: state.removed.filter(id => id !== manifest.id),
      });
      // The old version's files stay until the next start: a running Worker may
      // still have its modules loaded.
      if (previous && previous.dir !== dir) scheduleRemoval(options.stateDir, previous.dir);
      return { ...record, ...(heldBack && { heldBack }) };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  };

  // Case 1: explicit pinned version — fail fast without falling back.
  if (spec.version !== undefined) {
    const doc = await resolveVersion(registry, spec, options.headers);
    const compat = checkDocCompatibility(doc, currentWorker);
    if (!compat.ok) throw new PluginCompatibilityError(compat.message, compat.required);
    return await installResolvedDoc(doc);
  }

  // Case 2: one-click install / upgrade — select the newest compatible version.
  const latestDoc = await resolveVersion(registry, spec, options.headers);
  const latestCheck = checkDocCompatibility(latestDoc, currentWorker);
  let heldBack: HeldBackUpgrade;
  if (latestCheck.ok) {
    try {
      return await installResolvedDoc(latestDoc);
    } catch (err) {
      if (!(err instanceof PluginCompatibilityError)) throw err;
      heldBack = { latestVersion: latestDoc.version, ...err.required };
    }
  } else {
    heldBack = { latestVersion: latestDoc.version, ...latestCheck.required };
  }

  let candidates: VersionDoc[] = [];
  try {
    candidates = await fetchCompatibleCandidates(registry, spec.name, latestDoc, currentWorker, options.headers);
  } catch {
    throw formatHeldBackError(spec.name, heldBack, currentWorker);
  }
  if (!candidates.length) {
    throw formatHeldBackError(spec.name, heldBack, currentWorker);
  }

  // Never downgrade an already-installed compatible version that is newer than the candidate.
  const existing = readInstalled(options.stateDir).plugins.find(entry => entry.package === spec.name);
  if (existing && existsSync(path.join(root, existing.dir, "package.json"))) {
    let existingCompat = false;
    try {
      readManifest({ superagent: existing.manifest }, { workerVersion: currentWorker });
      existingCompat = true;
    } catch { /* installed version is incompatible; allow switching to candidate */ }
    if (existingCompat && compareSemver(candidates[0].version, existing.version) < 0) {
      return { ...existing, unchanged: true, heldBack };
    }
  }

  for (const candidate of candidates.slice(0, MAX_COMPAT_FALLBACK_ATTEMPTS)) {
    try {
      return await installResolvedDoc(candidate, heldBack);
    } catch (err) {
      if (!(err instanceof PluginCompatibilityError)) throw err;
    }
  }
  throw formatHeldBackError(spec.name, heldBack, currentWorker);
}

/**
 * Fetch each pinned dependency's tarball, check it against the registry's
 * sha512 and unpack it under <plugin>/node_modules. A dependency that itself
 * declares dependencies is refused: nothing is resolved transitively. Optional
 * and peer dependencies are not installed (the plugin must work without them).
 */
async function installDependencies(
  registry: string, dependencies: Record<string, string>, pluginDir: string, headers?: Record<string, string>,
): Promise<{ package: string; version: string; integrity: string }[]> {
  const installed: { package: string; version: string; integrity: string }[] = [];
  for (const [name, version] of Object.entries(dependencies)) {
    const doc = await resolveVersion(registry, { name, version }, headers);
    const tarball = await fetchBytes(doc.tarball, TARBALL_MAX_BYTES, {
      ...(headers && { headers }),
      allowHttpsRedirect: !headers,
    });
    const actual = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    if (actual !== doc.integrity) throw new Error(`${name}@${version}: downloaded tarball does not match the registry integrity`);
    const target = path.join(pluginDir, "node_modules", ...name.split("/"));
    rmSync(target, { recursive: true, force: true });
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    extractTarball(tarball, target);
    const packageJson = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as {
      name?: unknown; version?: unknown; dependencies?: Record<string, unknown>;
    };
    if (packageJson.name !== name || packageJson.version !== version) {
      throw new Error(`package.json inside ${name}@${version} does not match the registry`);
    }
    if (packageJson.dependencies && Object.keys(packageJson.dependencies).length > 0) {
      throw new Error(`${name}@${version} has its own dependencies; plugin dependencies must be self-contained`);
    }
    installed.push({ package: name, version, integrity: doc.integrity });
  }
  return installed;
}

function scheduleRemoval(stateDir: string, dir: string): void {
  const marker = path.join(pluginsDir(stateDir), ".remove");
  let pending: string[] = [];
  try { pending = JSON.parse(readFileSync(marker, "utf8")) as string[]; } catch { /* none yet */ }
  writeFileSync(marker, JSON.stringify([...new Set([...pending, dir])]), { mode: 0o600 });
}

/** Delete package directories that were replaced or uninstalled before this start. */
export function collectGarbage(stateDir: string): void {
  const root = pluginsDir(stateDir);
  const marker = path.join(root, ".remove");
  let pending: string[];
  try { pending = JSON.parse(readFileSync(marker, "utf8")) as string[]; } catch { return; }
  const live = new Set(readInstalled(stateDir).plugins.map(entry => entry.dir));
  for (const dir of pending) {
    if (typeof dir !== "string" || live.has(dir) || dir.split(/[\\/]/).includes("..")) continue;
    rmSync(path.join(root, dir), { recursive: true, force: true });
  }
  rmSync(marker, { force: true });
}

/** Forget an installed plugin. An official one stays uninstalled across restarts. */
export function uninstallPlugin(stateDir: string, pluginId: string): InstalledPlugin {
  const state = readInstalled(stateDir);
  const record = state.plugins.find(entry => entry.id === pluginId);
  if (!record) throw new Error(`plugin ${pluginId} is not installed from npm on this Worker`);
  writeInstalled(stateDir, {
    plugins: state.plugins.filter(entry => entry.id !== pluginId),
    removed: officialById(pluginId) ? [...new Set([...state.removed, pluginId])] : state.removed,
  });
  scheduleRemoval(stateDir, record.dir);
  return record;
}


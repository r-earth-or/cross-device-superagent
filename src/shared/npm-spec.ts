/**
 * Plugin package references the user can type: an npm package name, with an
 * optional exact version, or an npmjs.com package link. Both the center (to
 * reject garbage before it reaches a Worker) and the Worker (which never
 * trusts the center's parsing) use this.
 *
 *   @scope/name             latest version
 *   @scope/name@1.2.3       exact version
 *   https://www.npmjs.com/package/@scope/name
 *   https://www.npmjs.com/package/@scope/name/v/1.2.3
 */

export interface NpmSpec {
  name: string;
  /** Exact version; undefined means the registry's `latest` tag. */
  version?: string;
}

// npm's rules for new package names: lowercase, URL-safe, at most 214 chars.
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
// An exact semver version (no ranges, tags or build ranges).
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isNpmPackageName(name: string): boolean {
  return name.length <= 214 && NAME_RE.test(name);
}

export function isExactVersion(version: string): boolean {
  return version.length <= 64 && VERSION_RE.test(version);
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver {
  if (!isExactVersion(version)) throw new Error(`invalid semver version: ${version}`);
  const withoutBuild = version.split("+", 1)[0];
  const dash = withoutBuild.indexOf("-");
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const pre = dash === -1 ? "" : withoutBuild.slice(dash + 1);
  const [major, minor, patch] = core.split(".").map(Number);
  return { major, minor, patch, prerelease: pre ? pre.split(".") : [] };
}

export function isPrerelease(version: string): boolean {
  return version.split("+", 1)[0].includes("-");
}

/** SemVer 2.0.0 ordering: < 0 if a < b, 0 if equal (ignoring build metadata), > 0 if a > b. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (aPre[i] === bPre[i]) continue;
    const aNum = /^\d+$/.test(aPre[i]);
    const bNum = /^\d+$/.test(bPre[i]);
    if (aNum && bNum) return Number(aPre[i]) - Number(bPre[i]);
    if (aNum) return -1;
    if (bNum) return 1;
    return aPre[i] < bPre[i] ? -1 : 1;
  }
  return aPre.length - bPre.length;
}

/** Non-semver versions like "dev" (source checkouts) are treated as satisfying any minimum. */
export function satisfiesMinVersion(current: string, minRequired: string): boolean {
  if (!isExactVersion(current)) return true;
  return compareSemver(current, minRequired) >= 0;
}

function checked(name: string, version: string | undefined): NpmSpec {
  if (!isNpmPackageName(name)) throw new Error(`not a valid npm package name: ${name}`);
  if (version !== undefined && !isExactVersion(version)) {
    throw new Error(`version must be exact (like 1.2.3), got: ${version}`);
  }
  return version === undefined ? { name } : { name, version };
}

export function parseNpmSpec(input: string): NpmSpec {
  const raw = input.trim();
  if (!raw || raw.length > 512) throw new Error("enter an npm package name or npmjs.com link");
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("not a valid link");
    }
    if (url.protocol !== "https:" || !["www.npmjs.com", "npmjs.com"].includes(url.hostname)) {
      throw new Error("only https://www.npmjs.com/package/... links are accepted");
    }
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "package") throw new Error("only https://www.npmjs.com/package/... links are accepted");
    const scoped = parts[1]?.startsWith("@");
    const name = scoped ? `${parts[1]}/${parts[2] ?? ""}` : parts[1] ?? "";
    const rest = parts.slice(scoped ? 3 : 2);
    if (rest.length === 0) return checked(name, undefined);
    if (rest.length === 2 && rest[0] === "v") return checked(name, rest[1]);
    throw new Error("unrecognized npmjs.com package link");
  }
  // name@version: the version separator is the last @ that is not the scope's.
  const at = raw.lastIndexOf("@");
  if (at > 0) return checked(raw.slice(0, at), raw.slice(at + 1));
  return checked(raw, undefined);
}

export function formatNpmSpec(spec: NpmSpec): string {
  return spec.version ? `${spec.name}@${spec.version}` : spec.name;
}

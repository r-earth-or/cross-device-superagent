/**
 * Official plugins: the whitelist that ships with each Worker release.
 *
 * The user installs an official plugin from npm only after
 * its npm provenance proves the exact tarball was built by GitHub Actions in
 * `repository`. A stolen npm token cannot produce that proof, and a look-alike
 * package name is simply not on this list. Changing the list means shipping
 * a new Worker release.
 */

/** Plugin contract version this Worker implements (package.json `superagent.apiVersion`). */
export const PLUGIN_API_VERSION = 1;

export interface OfficialPlugin {
  /** Plugin ID; no third-party package may register under it. */
  id: string;
  package: string;
  /** GitHub repository the provenance must name, as https://github.com/<owner>/<repo>. */
  repository: string;
  /** Executable whose presence on PATH means this harness is installed (auto discovery). */
  binary?: string;
}

export const OFFICIAL_PLUGINS: readonly OfficialPlugin[] = Object.freeze([
  {
    id: "acp",
    package: "@cross-device-superagent/acp-worker-context",
    repository: "https://github.com/r-earth-or/acp-worker-context",
  },
  {
    id: "claude-code",
    package: "@cross-device-superagent/claude-code-worker-context",
    repository: "https://github.com/r-earth-or/claude-code-worker-context",
    binary: "claude",
  },
  {
    id: "codex",
    package: "@cross-device-superagent/codex-worker-context",
    repository: "https://github.com/r-earth-or/codex-worker-context",
    binary: "codex",
  },
  {
    id: "agy",
    package: "@cross-device-superagent/agy-worker-context",
    repository: "https://github.com/r-earth-or/agy-worker-context",
    binary: "agy",
  },
]);

export function officialById(id: string): OfficialPlugin | undefined {
  return OFFICIAL_PLUGINS.find(entry => entry.id === id);
}

export function officialByPackage(name: string): OfficialPlugin | undefined {
  return OFFICIAL_PLUGINS.find(entry => entry.package === name);
}

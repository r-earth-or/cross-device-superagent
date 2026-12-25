import { logError } from "../shared/diagnostics.js";
import path from "node:path";
import { realpathSync } from "node:fs";
import { loadLocalConfig } from "./config.js";
import { loadWorkerPlugin, loadWorkerPlugins } from "./plugins.js";
import { openState, loadBinding } from "./state.js";
import { buildReportCommand } from "./run.js";

/**
 * Attach a native interactive session to a persisted binding. The binding,
 * harness session ref and workspace are reused exactly as recorded. Attach
 * never serves the report socket itself: the long-running worker daemon owns
 * every binding's socket, and the report command baked into the session
 * targets it directly. Attach also never touches the center, so it loads the
 * token-free local configuration; the plugin additionally scrubs any token
 * inherited through the environment before spawning the harness.
 */
export async function attachMain(args: string[]): Promise<number> {
  const [bindingId] = args;
  if (!bindingId) {
    process.stderr.write("usage: attach <bindingId>\n");
    return 1;
  }
  const config = loadLocalConfig();
  const state = openState(config.stateDir);
  const binding = loadBinding(state, bindingId);
  if (!binding) {
    process.stderr.write("attach: unknown binding\n");
    return 1;
  }
  if (binding.providerId) {
    process.stderr.write("attach: provider sessions do not support interactive attach\n");
    return 1;
  }

  // Compare canonical workspaces with symlinks resolved on both sides: a
  // binding recorded against a directory that no longer resolves to the
  // locally configured workspace is rejected.
  let bindingReal: string;
  try {
    bindingReal = realpathSync(binding.workspace);
  } catch {
    process.stderr.write("attach: binding workspace no longer exists locally\n");
    return 1;
  }
  const authorized = new Set<string>();
  const addAuthorized = (dir: string) => {
    try {
      authorized.add(realpathSync(path.resolve(dir)));
    } catch {
      // Ignore configured/discovered directories that do not exist locally.
    }
  };
  addAuthorized(config.workspace);
  for (const extra of config.extraWorkspaces) addAuthorized(extra);
  if (config.autoPlugins) {
    // Never downloads anything: attach uses what the daemon installed.
    const plugins = await loadWorkerPlugins(config, { cleanup: false });
    for (const plugin of plugins) {
      const discovered = await plugin.discoverWorkspaces().catch(() => [] as string[]);
      for (const dir of discovered) addAuthorized(dir);
      await plugin.close?.().catch(() => {});
    }
  }
  if (authorized.size === 0) {
    process.stderr.write("attach: configured workspace does not exist locally\n");
    return 1;
  }
  if (!authorized.has(bindingReal)) {
    process.stderr.write("attach: binding workspace is not an authorized workspace\n");
    return 1;
  }

  try {
    const plugin = await loadWorkerPlugin(config, binding.pluginId);
    if (!plugin.attach) throw new Error("this harness does not support interactive attach");
    const code = await plugin.attach({
      workspace: bindingReal,
      taskId: binding.taskId,
      bindingId: binding.bindingId,
      harnessSessionRef: binding.harnessSessionRef,
      reportCommand: buildReportCommand(binding.bindingId, config.stateDir),
      goal: binding.goal,
    });
    await plugin.close?.();
    return code;
  } catch (err) {
    logError("attach", err);
    return 1;
  }
}

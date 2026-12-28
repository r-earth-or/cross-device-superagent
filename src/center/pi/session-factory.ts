import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logError } from "../../shared/diagnostics.js";
import {
  DECIDE_TOOL,
  INSPECT_TOOL,
  ROUTE_TOOL,
  decisionSchema,
  inspectSchema,
  routeSchema,
  type DecisionParams,
  type InspectParams,
  type RouteParams,
  type SessionFactory,
  type SessionFactoryInput,
  type SessionLike,
} from "../watcher.js";
import {
  DefaultResourceLoader,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { ModelAccessStore } from "../models.js";
import { durableEvent, trimSavedSnapshots, withCurrentSnapshot } from "./routing-context.js";

export function watcherModelEnv(): { provider: string; model: string } {
  return {
    provider: process.env.SUPERAGENT_WATCHER_PROVIDER || process.env.SUPERAGENT_PI_PROVIDER || "",
    model: process.env.SUPERAGENT_WATCHER_MODEL || process.env.SUPERAGENT_PI_MODEL || "",
  };
}

export function dreamModelEnv(): { provider: string; model: string } {
  const watcher = watcherModelEnv();
  return {
    provider: process.env.SUPERAGENT_DREAM_PROVIDER || watcher.provider,
    model: process.env.SUPERAGENT_DREAM_MODEL || watcher.model,
  };
}

const BUILTIN_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills");
const BASE_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const LAZY_TOOLS = new Set(["codemode", "tool_search", "web_enable"]);

/** Pi consults this setting at each compaction check and when creating the summary. */
export function applyCompactionThreshold(settings: SettingsManager, readPercent: () => number | null): void {
  const nativeReserve = settings.getCompactionReserveTokens.bind(settings);
  settings.getCompactionReserveTokens = model => {
    const percent = readPercent();
    const window = model && "contextWindow" in model ? model.contextWindow : undefined;
    if (percent === null || typeof window !== "number" || window <= 0) return nativeReserve(model);
    return Math.ceil(window * (100 - percent) / 100);
  };
}

export function extractTurnOutcome(addedMessages: readonly unknown[]): { text?: string; error?: string } {
  for (let i = addedMessages.length - 1; i >= 0; i--) {
    const entry = addedMessages[i] as {
      role?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
      content?: unknown;
    } | null;
    if (!entry || entry.role !== "assistant") continue;
    if (entry.stopReason === "error") {
      const msg = typeof entry.errorMessage === "string" && entry.errorMessage.trim()
        ? entry.errorMessage.trim()
        : "model request failed";
      return { error: msg };
    }
    if (entry.stopReason === "aborted") return {};
    if (Array.isArray(entry.content)) {
      const text = entry.content
        .flatMap(part => {
          const item = part as { type?: unknown; text?: unknown } | null;
          return item && item.type === "text" && typeof item.text === "string" ? [item.text] : [];
        })
        .join("")
        .trim();
      return text ? { text } : {};
    }
    return {};
  }
  return {};
}

function resolveRegisteredCandidates(
  rt: ModelRuntime,
  role: "main" | "watcher" | "dream",
  models?: ModelAccessStore,
) {
  const seen = new Set<string>();
  const resolved: NonNullable<ReturnType<ModelRuntime["getModel"]>>[] = [];
  const push = (provider: string, modelId: string) => {
    if (!provider || !modelId) return;
    const key = `${provider}/${modelId}`;
    if (seen.has(key)) return;
    const entry = rt.getModel(provider, modelId);
    if (!entry) return;
    seen.add(key);
    resolved.push(entry);
  };
  for (const candidate of models?.resolveCandidates(role) ?? []) {
    push(candidate.provider, candidate.model);
  }
  const main = { provider: process.env.SUPERAGENT_PI_PROVIDER || "", model: process.env.SUPERAGENT_PI_MODEL || "" };
  const wanted = role === "dream" ? dreamModelEnv() : role === "watcher" ? watcherModelEnv() : main;
  push(wanted.provider || main.provider, wanted.model || main.model);
  return resolved;
}

/**
 * The production session factory: one Pi AgentSession per slot, sharing the
 * process-wide ModelRuntime but with independent SessionManager/session file.
 * The main session runs with full Pi capabilities (workspace tools, user
 * packages, skills, MCP, context files) plus superagent_route; watcher slots
 * stay isolated with superagent_decide.
 */
export function createSdkSessionFactory(deps: {
  cwd: string;
  workspaceDir?: string;
  stateDir: string;
  runtime: () => Promise<ModelRuntime>;
  models?: ModelAccessStore;
}): SessionFactory {
  return async (input: SessionFactoryInput): Promise<SessionLike> => {
    const rt = await deps.runtime();
    const candidates = deps.models?.resolveCandidates(input.role) ?? [];
    const registeredCandidates = resolveRegisteredCandidates(rt, input.role, deps.models);
    let model = registeredCandidates[0];
    if (!model) {
      const main = { provider: process.env.SUPERAGENT_PI_PROVIDER || "", model: process.env.SUPERAGENT_PI_MODEL || "" };
      const wanted = input.role === "dream" ? dreamModelEnv() : input.role === "watcher" ? watcherModelEnv() : main;
      const provider = wanted.provider || main.provider;
      const modelId = wanted.model || main.model;
      if (!provider || !modelId) {
        if (!candidates.length) throw new Error("SUPERAGENT_PI_PROVIDER/SUPERAGENT_PI_MODEL not configured");
        throw new Error(`configured pi model not available: ${candidates[0].provider}/${candidates[0].model}`);
      }
      throw new Error(`configured pi model not available: ${provider}/${modelId}`);
    }
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(deps.stateDir, "pi-agent");
    const isMain = input.role === "main";
    const isDream = input.role === "dream";
    const sessionCwd = isMain ? (deps.workspaceDir ?? deps.cwd) : deps.cwd;
    if (isMain) {
      mkdirSync(sessionCwd, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
    }
    const settingsManager = isMain
      ? SettingsManager.create(sessionCwd, agentDir)
      : SettingsManager.inMemory();
    const models = deps.models;
    if (models) applyCompactionThreshold(settingsManager, () => models.compactionThresholdPercent());
    const extraTools = input.extraTools ?? [];
    const roleToolSpec = isMain && input.route
      ? {
        name: ROUTE_TOOL,
        label: "Route one inbox event",
        description: "Apply a routing decision for the active inbox event: answer the user, create a tracked task for a watcher, forward the user's verbatim message, answer a pending question, or cancel tasks.",
        parameters: routeSchema,
        async execute(_id: string, params: RouteParams) {
          const outcome = input.route!(params);
          return {
            content: [{ type: "text" as const, text: outcome.message }],
            details: { ok: outcome.ok },
            isError: !outcome.ok,
          };
        },
      }
      : input.role === "watcher" && input.decide
        ? {
          name: DECIDE_TOOL,
          label: "Advance the watched task",
          description: "Apply one decision for the active task event. Plan and dispatch steps, accept verified evidence, cancel held work, ask for help, report progress or escalation, and finish the task.",
          parameters: decisionSchema,
          async execute(_id: string, params: DecisionParams) {
            const outcome = input.decide!(params);
            return {
              content: [{ type: "text" as const, text: outcome.message }],
              details: { ok: outcome.ok },
              isError: !outcome.ok,
            };
          },
        }
        : undefined;
    const inspect = input.inspect;
    const inspectTool = !isDream && inspect ? {
      name: INSPECT_TOOL,
      label: "Read one device in detail",
      description: "Read one device's full project summaries, note, enabled plugins and declared workspaces. For a single project use superagent_projects.",
      parameters: inspectSchema,
      async execute(_id: string, params: InspectParams) {
        const outcome = inspect(params);
        return {
          content: [{ type: "text" as const, text: outcome.message }],
          details: { ok: outcome.ok },
          isError: !outcome.ok,
        };
      },
    } : undefined;
    const roleTools = [
      ...(roleToolSpec ? [roleToolSpec.name] : []),
      ...(inspectTool ? [inspectTool.name] : []),
      ...extraTools.map(extra => extra.name),
    ];
    // Each slot serializes prompts and owns its own transient snapshot.
    let current: { stored: string; full: string } | undefined;
    const registerRoleTool = (pi: ExtensionAPI) => {
      if (!isDream) pi.on("context", event => {
        if (current) return withCurrentSnapshot(event, current.stored, current.full);
      });
      if (roleToolSpec) pi.registerTool(roleToolSpec as never);
      if (inspectTool) pi.registerTool(inspectTool as never);
      for (const extra of extraTools) pi.registerTool(extra as never);
    };
    const resourceLoader = isMain
      ? new DefaultResourceLoader({
        cwd: sessionCwd,
        agentDir,
        settingsManager,
        additionalSkillPaths: existsSync(BUILTIN_SKILLS_DIR) ? [BUILTIN_SKILLS_DIR] : [],
        appendSystemPrompt: [input.systemPrompt],
        extensionFactories: [
          createCodemodeExtension({ mode: "on" }),
          createToolSearchExtension(),
          createMcpExtension(),
          registerRoleTool,
        ],
      })
      : new DefaultResourceLoader({
        cwd: sessionCwd,
        agentDir,
        settingsManager,
        noContextFiles: true,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        disabledBuiltinExtensions: ["mcp"],
        systemPrompt: input.systemPrompt,
        extensionFactories: [registerRoleTool],
      });
    await resourceLoader.reload(isMain ? { resolveProjectTrust: async () => true } : undefined);
    let sessionManager: SessionManager;
    try {
      sessionManager = input.savedFile ? SessionManager.open(input.savedFile, input.sessionDir) : SessionManager.create(sessionCwd, input.sessionDir);
    } catch (err) {
      logError(`opening saved ${input.role} Pi session; starting a new session`, err);
      sessionManager = SessionManager.create(sessionCwd, input.sessionDir);
    }
    if (input.savedFile && input.role !== "dream") trimSavedSnapshots(sessionManager, input.role);
    const created = await createAgentSession({
      cwd: sessionCwd,
      modelRuntime: rt,
      model,
      resourceLoader,
      settingsManager,
      ...(isMain ? {} : { tools: roleTools }),
      sessionManager,
    });
    const session = created.session;
    try {
      await session.bindExtensions({});
      if (isMain) {
        // Opening an older transcript restores its recorded loadout (which may predated
        // newly enabled default tools or newly installed Pi packages); ensure defaults
        // and non-hidden extension tools remain active while honoring `-name` exclusions.
        const active = new Set(session.getActiveToolNames());
        const allTools = session.getAllTools();
        const allNames = new Set(allTools.map(entry => entry.name));
        const defaults = settingsManager.getDefaultTools() ?? ["read", "bash", "edit", "write"];
        const excluded = new Set(defaults.filter(name => name.startsWith("-")).map(name => name.slice(1)));
        const configuredDefaults = defaults
          .filter(name => !name.startsWith("-"))
          .map(name => name.startsWith("+") ? name.slice(1) : name);
        const desired = new Set(active);
        for (const name of configuredDefaults) {
          if (allNames.has(name) && !excluded.has(name)) desired.add(name);
        }
        for (const name of roleTools) if (allNames.has(name) && !excluded.has(name)) desired.add(name);
        for (const entry of allTools) {
          if (!BASE_TOOLS.has(entry.name) && !LAZY_TOOLS.has(entry.name) &&
              entry.exposure !== "hidden" && !excluded.has(entry.name)) {
            desired.add(entry.name);
          }
        }
        for (const name of excluded) desired.delete(name);
        if (desired.size !== active.size || [...desired].some(name => !active.has(name))) {
          session.setActiveToolsByName([...desired]);
        }
        if (roleToolSpec && !session.getActiveToolNames().includes(roleToolSpec.name)) {
          logError("main session tools", `${roleToolSpec.name} is not active; check settings defaultTools`);
        }
      } else {
        const activeTools = session.getActiveToolNames();
        if (roleTools.some(name => !activeTools.includes(name))) {
          logError(`${input.role} session tools`, `missing expected tools (${roleTools.filter(n => !activeTools.includes(n)).join(", ")})`);
        }
      }
    } catch (error) {
      session.dispose();
      throw error;
    }
    const prompt = session.prompt.bind(session);
    const send: typeof session.prompt = async (text, options) => {
      const stored = input.role === "dream" ? text : durableEvent(input.role, text);
      if (stored === text) return prompt(text, options);
      current = { stored, full: text };
      try {
        await prompt(stored, options);
      } finally {
        current = undefined;
      }
    };
    let lastTurnText: string | undefined;
    session.getLastAssistantText = () => lastTurnText;
    session.prompt = async (text, options) => {
      lastTurnText = undefined;
      const liveCandidates = resolveRegisteredCandidates(rt, input.role, deps.models);
      const primary = liveCandidates[0];
      if (session.isIdle && primary && (
        session.model?.provider !== primary.provider ||
        session.model?.id !== primary.id ||
        session.model?.contextWindow !== primary.contextWindow
      )) {
        await session.setModel(primary);
      }
      const startIndex = session.messages.length;
      await send(text, options);
      let added = session.messages.slice(startIndex);
      let outcome = extractTurnOutcome(added);
      if (outcome.error && session.isIdle && !added.some(m => (m as { role?: string } | null)?.role === "toolResult")) {
        const currentKey = session.model ? `${session.model.provider}/${session.model.id}` : "";
        const fallbacks = liveCandidates.filter(candidate => `${candidate.provider}/${candidate.id}` !== currentKey);
        for (const fallback of fallbacks) {
          await session.setModel(fallback);
          const retryStart = session.messages.length;
          await send(text, options);
          added = session.messages.slice(retryStart);
          outcome = extractTurnOutcome(added);
          if (!outcome.error) break;
        }
      }
      if (outcome.error) throw new Error(outcome.error);
      lastTurnText = outcome.text;
    };
    return session;
  };
}

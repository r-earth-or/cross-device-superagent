import { randomBytes } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { errorMessage, sanitizeSecrets } from "../shared/diagnostics.js";
import type { CenterStore } from "./store.js";

export type ModelProtocol = "chat_completions" | "responses" | "messages";

export const MODEL_PROTOCOLS: readonly ModelProtocol[] = ["chat_completions", "responses", "messages"];
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export const PROTOCOL_TO_PI_API = {
  chat_completions: "openai-completions",
  responses: "openai-responses",
  messages: "anthropic-messages",
} as const satisfies Record<ModelProtocol, "openai-completions" | "openai-responses" | "anthropic-messages">;

export interface ModelProviderRecord {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string;
  models: string[];
  defaultModel: string;
  detectedContextWindows?: ModelContextWindow[];
  contextWindowOverrides?: ModelContextWindow[];
  createdAt: string;
  updatedAt: string;
}

export interface PublicModelProvider {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  models: string[];
  defaultModel: string;
  detectedContextWindows: ModelContextWindow[];
  contextWindowOverrides: ModelContextWindow[];
  createdAt: string;
  updatedAt: string;
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export interface ModelRoutingConfig {
  primary: ModelRef | null;
  fallback: ModelRef | null;
}

export interface ModelContextWindow {
  modelId: string;
  tokens: number;
}

function mergeContextWindows(models: readonly string[], ...lists: ModelContextWindow[][]): ModelContextWindow[] {
  const tokensByModel = new Map(lists.flatMap(list => list.map(({ modelId, tokens }) => [modelId, tokens] as const)));
  return models.flatMap(modelId => {
    const tokens = tokensByModel.get(modelId);
    return isTokenCount(tokens) ? [{ modelId, tokens }] : [];
  });
}

export interface ModelProbeResult {
  ok: boolean;
  models: string[];
  contextWindows: ModelContextWindow[];
  endpoint: string;
  error?: string;
}

export interface ModelTestResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  reply?: string;
  endpoint: string;
  model: string;
  protocol: ModelProtocol;
  error?: string;
}

const PROVIDERS_KEY = "models.providers";
const ROUTING_KEY = "models.routing";
const COMPACTION_THRESHOLD_KEY = "models.compactionThresholdPercent";
const REQUEST_TIMEOUT_MS = 15_000;

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("baseUrl must be a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("baseUrl must use http:// or https://");
  }
  return trimmed;
}

export function maskApiKey(apiKey: string): string | null {
  const key = apiKey.trim();
  if (!key) return null;
  if (key.length <= 8) return `${key.slice(0, 2)}••••`;
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function redactError(text: string, apiKey?: string): string {
  let cleaned = sanitizeSecrets(text);
  const key = apiKey?.trim();
  if (key && key.length >= 6) {
    cleaned = cleaned.split(key).join("[REDACTED]");
  }
  return cleaned;
}

function toPublicProvider(record: ModelProviderRecord): PublicModelProvider {
  return {
    id: record.id,
    name: record.name,
    protocol: record.protocol,
    baseUrl: record.baseUrl,
    hasApiKey: Boolean(record.apiKey),
    apiKeyMask: maskApiKey(record.apiKey),
    models: [...record.models],
    defaultModel: record.defaultModel,
    detectedContextWindows: record.detectedContextWindows ?? [],
    contextWindowOverrides: record.contextWindowOverrides ?? [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function normalizeModelList(models: string[] | undefined, defaultModel: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const clean = value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (defaultModel) add(defaultModel);
  for (const m of models ?? []) add(m);
  return out;
}

function isBareOrigin(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.pathname === "" || url.pathname === "/";
  } catch {
    return false;
  }
}

function buildProtocolHeaders(protocol: ModelProtocol, apiKey: string, useBearerFallback = false): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const key = apiKey.trim();
  if (protocol === "messages") {
    headers["anthropic-version"] = "2023-06-01";
    if (key) {
      if (useBearerFallback) headers.authorization = `Bearer ${key}`;
      else headers["x-api-key"] = key;
    }
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseModelsPayload(payload: unknown): Pick<ModelProbeResult, "models" | "contextWindows"> {
  const ids = new Set<string>();
  const windows = new Map<string, number>();
  const extractArray = (arr: unknown[]) => {
    for (const item of arr) {
      const model = item && typeof item === "object" ? item as Record<string, unknown> : undefined;
      const rawId = model ? model.id ?? model.name : item;
      if (typeof rawId !== "string" || !rawId.trim()) continue;
      const modelId = rawId.trim();
      ids.add(modelId);
      if (!model || windows.has(modelId)) continue;
      // OpenRouter and compatible gateways advertise a window. Anthropic
      // uses max_input_tokens when it only advertises the input limit.
      const tokens = [model.context_window, model.context_length, model.contextWindow, model.contextLength,
        model.max_input_tokens, model.maxInputTokens, model.input_token_limit, model.inputTokenLimit]
        .find(isTokenCount);
      if (tokens !== undefined) windows.set(modelId, tokens);
    }
  };
  if (Array.isArray(payload)) {
    extractArray(payload);
  } else if (payload && typeof payload === "object") {
    const obj = payload as { data?: unknown; models?: unknown };
    if (Array.isArray(obj.data)) extractArray(obj.data);
    if (Array.isArray(obj.models)) extractArray(obj.models);
  }
  const models = [...ids].sort((a, b) => a.localeCompare(b));
  const contextWindows = [...windows].map(([modelId, tokens]) => ({ modelId, tokens }));
  return { models, contextWindows };
}

function extractReplyText(protocol: ModelProtocol, payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const obj = payload as Record<string, unknown>;
  if (protocol === "chat_completions") {
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const first = choices[0] as { message?: { content?: unknown; reasoning_content?: unknown }; text?: unknown } | undefined;
    if (!first) return "";
    if (typeof first.message?.content === "string") return first.message.content.trim();
    if (Array.isArray(first.message?.content)) {
      return first.message.content
        .map(part => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
        .join("").trim();
    }
    if (typeof first.message?.reasoning_content === "string") return first.message.reasoning_content.trim();
    if (typeof first.text === "string") return first.text.trim();
    return "";
  }
  if (protocol === "responses") {
    if (typeof obj.output_text === "string" && obj.output_text.trim()) return obj.output_text.trim();
    const outputs = Array.isArray(obj.output) ? obj.output : [];
    const chunks: string[] = [];
    for (const item of outputs) {
      if (!item || typeof item !== "object") continue;
      const content = (item as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
            chunks.push(String((part as { text: string }).text));
          }
        }
      }
    }
    return chunks.join("").trim();
  }
  // messages
  const content = Array.isArray(obj.content) ? obj.content : [];
  return content
    .map(part => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? String((part as { text: string }).text) : ""))
    .join("").trim();
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRemoteModels(
  input: { protocol: ModelProtocol; baseUrl: string; apiKey?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ModelProbeResult> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const apiKey = input.apiKey?.trim() ?? "";
  const endpoints = isBareOrigin(baseUrl)
    ? [`${baseUrl}/models`, `${baseUrl}/v1/models`]
    : [`${baseUrl}/models`];

  let lastEndpoint = endpoints[0];
  let lastError = "failed to fetch models";

  for (const endpoint of endpoints) {
    lastEndpoint = endpoint;
    try {
      let res = await fetchWithTimeout(fetchImpl, endpoint, {
        method: "GET",
        headers: buildProtocolHeaders(input.protocol, apiKey, false),
      });
      if (res.status === 401 && input.protocol === "messages" && apiKey) {
        res = await fetchWithTimeout(fetchImpl, endpoint, {
          method: "GET",
          headers: buildProtocolHeaders(input.protocol, apiKey, true),
        });
      }
      if (res.status === 404 && endpoint !== endpoints[endpoints.length - 1]) {
        continue;
      }
      const rawText = await res.text();
      if (!res.ok) {
        lastError = `HTTP ${res.status}: ${redactError(rawText.slice(0, 300), apiKey)}`;
        return { ok: false, models: [], contextWindows: [], endpoint, error: lastError };
      }
      const parsed = parseJson<unknown>(rawText);
      return { ok: true, ...parseModelsPayload(parsed), endpoint };
    } catch (err) {
      lastError = redactError(errorMessage(err), apiKey);
    }
  }
  return { ok: false, models: [], contextWindows: [], endpoint: lastEndpoint, error: lastError };
}

export async function testRemoteModel(
  input: { protocol: ModelProtocol; baseUrl: string; apiKey?: string; modelId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ModelTestResult> {
  const start = Date.now();
  const modelId = input.modelId.trim();
  if (!modelId) {
    return {
      ok: false,
      latencyMs: 0,
      endpoint: "",
      model: "",
      protocol: input.protocol,
      error: "modelId is required to test connection",
    };
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const apiKey = input.apiKey?.trim() ?? "";
  const suffix = input.protocol === "chat_completions"
    ? "/chat/completions"
    : input.protocol === "responses"
      ? "/responses"
      : "/messages";
  const endpoints = isBareOrigin(baseUrl)
    ? [`${baseUrl}${suffix}`, `${baseUrl}/v1${suffix}`]
    : [`${baseUrl}${suffix}`];

  const body = input.protocol === "chat_completions"
    ? { model: modelId, messages: [{ role: "user", content: "Reply with OK" }], max_tokens: 64 }
    : input.protocol === "responses"
      ? { model: modelId, input: "Reply with OK", max_output_tokens: 64 }
      : { model: modelId, max_tokens: 64, messages: [{ role: "user", content: "Reply with OK" }] };

  let lastEndpoint = endpoints[0];
  let lastError = "model test failed";
  let lastStatus: number | undefined;

  for (const endpoint of endpoints) {
    lastEndpoint = endpoint;
    try {
      let res = await fetchWithTimeout(fetchImpl, endpoint, {
        method: "POST",
        headers: buildProtocolHeaders(input.protocol, apiKey, false),
        body: JSON.stringify(body),
      });
      if (res.status === 401 && input.protocol === "messages" && apiKey) {
        res = await fetchWithTimeout(fetchImpl, endpoint, {
          method: "POST",
          headers: buildProtocolHeaders(input.protocol, apiKey, true),
          body: JSON.stringify(body),
        });
      }
      if (res.status === 404 && endpoint !== endpoints[endpoints.length - 1]) {
        continue;
      }
      lastStatus = res.status;
      const rawText = await res.text();
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          ok: false,
          latencyMs,
          status: res.status,
          endpoint,
          model: modelId,
          protocol: input.protocol,
          error: `HTTP ${res.status}: ${redactError(rawText.slice(0, 300), apiKey)}`,
        };
      }
      const parsed = parseJson<unknown>(rawText);
      const reply = extractReplyText(input.protocol, parsed);
      return {
        ok: true,
        latencyMs,
        status: res.status,
        reply: reply || "(ok)",
        endpoint,
        model: modelId,
        protocol: input.protocol,
      };
    } catch (err) {
      lastError = redactError(errorMessage(err), apiKey);
    }
  }

  return {
    ok: false,
    latencyMs: Date.now() - start,
    ...(lastStatus !== undefined && { status: lastStatus }),
    endpoint: lastEndpoint,
    model: modelId,
    protocol: input.protocol,
    error: lastError,
  };
}

export class ModelAccessStore {
  private readonly syncedIds = new Set<string>();

  constructor(private readonly store: CenterStore) {}

  private readProviders(): ModelProviderRecord[] {
    const parsed = parseJson<ModelProviderRecord[]>(this.store.getMeta(PROVIDERS_KEY));
    return Array.isArray(parsed) ? parsed : [];
  }

  private writeProviders(records: ModelProviderRecord[]): void {
    this.store.setMeta(PROVIDERS_KEY, JSON.stringify(records));
  }

  listProviders(): PublicModelProvider[] {
    return this.readProviders().map(toPublicProvider);
  }

  getProviderRaw(id: string): ModelProviderRecord | null {
    return this.readProviders().find(p => p.id === id) ?? null;
  }

  upsertProvider(input: {
    id?: string;
    name: string;
    protocol: ModelProtocol;
    baseUrl: string;
    apiKey?: string;
    models?: string[];
    defaultModel?: string;
    detectedContextWindows?: ModelContextWindow[];
    contextWindowOverrides?: ModelContextWindow[];
  }): PublicModelProvider {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new Error("provider name is required");
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const now = new Date().toISOString();

    return this.store.transaction(() => {
      const records = this.readProviders();
      const idx = input.id ? records.findIndex(r => r.id === input.id) : -1;
      const existing = idx >= 0 ? records[idx] : null;
      const id = existing ? existing.id : (input.id?.trim() || `mp-${randomBytes(4).toString("hex")}`);
      const apiKey = input.apiKey !== undefined && input.apiKey.trim() !== ""
        ? input.apiKey.trim()
        : (existing?.apiKey ?? "");
      const defaultModel = (input.defaultModel ?? existing?.defaultModel ?? "").trim();
      const models = normalizeModelList(input.models ?? existing?.models, defaultModel);
      const sameEndpoint = existing?.baseUrl === baseUrl && existing.protocol === input.protocol;
      const previousDetected = sameEndpoint && existing.apiKey === apiKey ? existing.detectedContextWindows ?? [] : [];
      const next: ModelProviderRecord = {
        id,
        name,
        protocol: input.protocol,
        baseUrl,
        apiKey,
        models,
        defaultModel: defaultModel || models[0] || "",
        detectedContextWindows: mergeContextWindows(models, previousDetected, input.detectedContextWindows ?? []),
        contextWindowOverrides: mergeContextWindows(models, input.contextWindowOverrides ??
          (sameEndpoint ? existing.contextWindowOverrides ?? [] : [])),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      if (idx >= 0) records[idx] = next;
      else records.push(next);
      this.writeProviders(records);
      return toPublicProvider(next);
    });
  }

  deleteProvider(id: string): boolean {
    return this.store.transaction(() => {
      const records = this.readProviders();
      const next = records.filter(r => r.id !== id);
      if (next.length === records.length) return false;
      this.writeProviders(next);
      const routing = this.routing();
      const cleaned: ModelRoutingConfig = {
        primary: routing.primary?.providerId === id ? null : routing.primary,
        fallback: routing.fallback?.providerId === id ? null : routing.fallback,
      };
      if (cleaned.primary !== routing.primary || cleaned.fallback !== routing.fallback) {
        this.store.setMeta(ROUTING_KEY, JSON.stringify(cleaned));
      }
      return true;
    });
  }

  routing(): ModelRoutingConfig {
    const parsed = parseJson<Partial<ModelRoutingConfig>>(this.store.getMeta(ROUTING_KEY));
    return {
      primary: parsed?.primary ?? null,
      fallback: parsed?.fallback ?? null,
    };
  }

  setRouting(next: ModelRoutingConfig): ModelRoutingConfig {
    const providers = new Set(this.readProviders().map(p => p.id));
    const check = (ref: ModelRef | null, label: string): ModelRef | null => {
      if (!ref) return null;
      if (!providers.has(ref.providerId)) throw new Error(`${label} references unknown provider ${ref.providerId}`);
      const modelId = ref.modelId.trim();
      if (!modelId) throw new Error(`${label} modelId is required`);
      return { providerId: ref.providerId, modelId };
    };
    const validated: ModelRoutingConfig = {
      primary: check(next.primary, "primary"),
      fallback: check(next.fallback, "fallback"),
    };
    this.store.setMeta(ROUTING_KEY, JSON.stringify(validated));
    return validated;
  }

  compactionThresholdPercent(): number | null {
    const value = parseJson<number>(this.store.getMeta(COMPACTION_THRESHOLD_KEY));
    return value !== null && Number.isInteger(value) && value >= 1 && value <= 99 ? value : null;
  }

  setCompactionThresholdPercent(value: number | null): void {
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 99)) {
      throw new Error("compactionThresholdPercent must be an integer between 1 and 99, or null");
    }
    this.store.setMeta(COMPACTION_THRESHOLD_KEY, JSON.stringify(value));
  }

  /**
   * Synchronize all configured providers into Pi's ModelRuntime.
   * Removed providers are unregistered; existing ones are re-registered.
   */
  syncToRuntime(rt: ModelRuntime): void {
    const records = this.readProviders();
    const currentIds = new Set(records.map(r => r.id));
    for (const prevId of this.syncedIds) {
      if (!currentIds.has(prevId)) {
        rt.unregisterProvider(prevId);
        this.syncedIds.delete(prevId);
      }
    }
    for (const record of records) {
      const modelIds = normalizeModelList(record.models, record.defaultModel);
      if (!modelIds.length) {
        if (this.syncedIds.has(record.id)) {
          rt.unregisterProvider(record.id);
          this.syncedIds.delete(record.id);
        }
        continue;
      }
      const api = PROTOCOL_TO_PI_API[record.protocol];
      const windows = new Map([...(record.detectedContextWindows ?? []), ...(record.contextWindowOverrides ?? [])]
        .map(({ modelId, tokens }) => [modelId, tokens]));
      rt.registerProvider(record.id, {
        name: record.name,
        baseUrl: record.baseUrl,
        ...(record.apiKey && { apiKey: record.apiKey }),
        api,
        authHeader: record.protocol !== "messages",
        models: modelIds.map(id => {
          const tokens = windows.get(id);
          const contextWindow = isTokenCount(tokens) ? tokens : DEFAULT_CONTEXT_WINDOW;
          return {
            id,
            name: id,
            api,
            baseUrl: record.baseUrl,
            reasoning: false,
            input: ["text", "image"] as ("text" | "image")[],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens: Math.min(16384, contextWindow),
          };
        }),
      });
      this.syncedIds.add(record.id);
    }
  }

  /**
   * Resolve candidate (provider, model) pairs for a given role:
   * primary -> fallback -> env fallback.
   */
  resolveCandidates(role: "main" | "watcher" | "dream"): Array<{ provider: string; model: string }> {
    const out: Array<{ provider: string; model: string }> = [];
    const seen = new Set<string>();
    const push = (provider: string, model: string) => {
      const p = provider.trim();
      const m = model.trim();
      if (!p || !m) return;
      const key = `${p}::${m}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ provider: p, model: m });
    };

    const routing = this.routing();
    const providers = new Map(this.readProviders().map(p => [p.id, p]));
    if (routing.primary && providers.has(routing.primary.providerId)) {
      push(routing.primary.providerId, routing.primary.modelId);
    }
    if (routing.fallback && providers.has(routing.fallback.providerId)) {
      push(routing.fallback.providerId, routing.fallback.modelId);
    }

    const mainEnv = {
      provider: process.env.SUPERAGENT_PI_PROVIDER || "",
      model: process.env.SUPERAGENT_PI_MODEL || "",
    };
    const watcherEnv = {
      provider: process.env.SUPERAGENT_WATCHER_PROVIDER || mainEnv.provider,
      model: process.env.SUPERAGENT_WATCHER_MODEL || mainEnv.model,
    };
    if (role === "dream") {
      push(
        process.env.SUPERAGENT_DREAM_PROVIDER || watcherEnv.provider,
        process.env.SUPERAGENT_DREAM_MODEL || watcherEnv.model,
      );
    } else if (role === "watcher") {
      push(watcherEnv.provider, watcherEnv.model);
    } else {
      push(mainEnv.provider, mainEnv.model);
    }
    push(mainEnv.provider, mainEnv.model);
    return out;
  }
}

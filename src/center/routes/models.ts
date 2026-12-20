import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { json, readBody } from "../http-helpers.js";
import type { PiBridge } from "../pi.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  fetchRemoteModels,
  MODEL_PROTOCOLS,
  ModelAccessStore,
  normalizeBaseUrl,
  testRemoteModel,
  type ModelProtocol,
} from "../models.js";

const protocolSchema = z.enum(MODEL_PROTOCOLS);
const contextWindowsSchema = z.array(z.strictObject({
  modelId: z.string().trim().min(1).max(256),
  tokens: z.number().int().positive(),
})).max(5000);

const providerUpsertSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  protocol: protocolSchema,
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().max(4096).optional(),
  models: z.array(z.string().trim().min(1).max(256)).max(5000).optional(),
  defaultModel: z.string().trim().max(256).optional(),
  detectedContextWindows: contextWindowsSchema.optional(),
  contextWindowOverrides: contextWindowsSchema.optional(),
  detectContextWindows: z.boolean().optional(),
});

const modelRefSchema = z.strictObject({
  providerId: z.string().trim().min(1).max(64),
  modelId: z.string().trim().min(1).max(256),
});

const routingSchema = z.strictObject({
  primary: modelRefSchema.nullable(),
  fallback: modelRefSchema.nullable(),
});

const compactionSchema = z.strictObject({
  thresholdPercent: z.number().int().min(1).max(99).nullable(),
});

const fetchModelsBodySchema = z.strictObject({
  providerId: z.string().trim().min(1).max(64).optional(),
  protocol: protocolSchema.optional(),
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  apiKey: z.string().max(4096).optional(),
  save: z.boolean().optional(),
});

const testModelBodySchema = z.strictObject({
  providerId: z.string().trim().min(1).max(64).optional(),
  protocol: protocolSchema.optional(),
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  apiKey: z.string().max(4096).optional(),
  modelId: z.string().trim().max(256).optional(),
});

export interface ModelsRouteContext {
  models: ModelAccessStore;
  pi: PiBridge;
  refreshConsole(): void;
  fetchImpl?: typeof fetch;
}

export async function handleModelsRoute(
  ctx: ModelsRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (segments[0] !== "console" || segments[1] !== "models") return false;
  const { models, pi } = ctx;

  if (method === "GET" && segments.length === 2) {
    json(res, 200, {
      providers: models.listProviders(),
      routing: models.routing(),
      protocols: MODEL_PROTOCOLS,
      compactionThresholdPercent: models.compactionThresholdPercent(),
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
    });
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "compaction") {
    const parsed = compactionSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "自动压缩阈值须为 1 到 99 的整数，或留空以使用默认值。" });
      return true;
    }
    models.setCompactionThresholdPercent(parsed.data.thresholdPercent);
    json(res, 200, parsed.data);
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "providers") {
    const parsed = providerUpsertSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid model provider", issues: parsed.error.issues });
      return true;
    }
    try {
      const { detectContextWindows, ...input } = parsed.data;
      if (detectContextWindows) {
        const baseUrl = normalizeBaseUrl(input.baseUrl);
        const saved = input.id ? models.getProviderRaw(input.id) : null;
        const apiKey = input.apiKey?.trim() || (saved?.baseUrl === baseUrl ? saved.apiKey : undefined);
        const result = await fetchRemoteModels({ protocol: input.protocol, baseUrl, apiKey }, ctx.fetchImpl);
        if (result.ok) input.detectedContextWindows = [...input.detectedContextWindows ?? [], ...result.contextWindows];
      }
      const provider = models.upsertProvider(input);
      await pi.syncModels();
      ctx.refreshConsole();
      json(res, 200, {
        provider,
        providers: models.listProviders(),
        routing: models.routing(),
      });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const isDeleteProvider =
    method === "POST" && segments.length === 5 && segments[2] === "providers" && segments[4] === "delete";
  if (isDeleteProvider) {
    const id = segments[3];
    const deleted = models.deleteProvider(id);
    if (!deleted) {
      json(res, 404, { error: `unknown model provider ${id}` });
      return true;
    }
    await pi.syncModels();
    ctx.refreshConsole();
    json(res, 200, {
      deleted: true,
      providers: models.listProviders(),
      routing: models.routing(),
    });
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "routing") {
    const parsed = routingSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid model routing", issues: parsed.error.issues });
      return true;
    }
    try {
      const routing = models.setRouting(parsed.data);
      await pi.syncModels();
      ctx.refreshConsole();
      json(res, 200, { routing });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "fetch-models") {
    const parsed = fetchModelsBodySchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid fetch-models payload", issues: parsed.error.issues });
      return true;
    }
    const body = parsed.data;
    const saved = body.providerId ? models.getProviderRaw(body.providerId) : null;
    if (body.providerId && !saved && (!body.protocol || !body.baseUrl)) {
      json(res, 404, { error: `unknown model provider ${body.providerId}` });
      return true;
    }
    const protocol: ModelProtocol | undefined = body.protocol ?? saved?.protocol;
    const baseUrl = body.baseUrl ?? saved?.baseUrl;
    if (!protocol || !baseUrl) {
      json(res, 400, { error: "protocol and baseUrl are required" });
      return true;
    }
    try {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      const apiKey = body.apiKey?.trim() || (saved?.baseUrl === normalizedUrl ? saved.apiKey : "");
      const result = await fetchRemoteModels({ protocol, baseUrl, apiKey }, ctx.fetchImpl);
      const current = saved ? models.getProviderRaw(saved.id) : null;
      if (result.ok && current && body.save !== false && current.baseUrl === normalizedUrl &&
          current.protocol === protocol && current.apiKey === apiKey) {
        models.upsertProvider({
          id: current.id,
          name: current.name,
          protocol: current.protocol,
          baseUrl: current.baseUrl,
          models: [...result.models, ...(current.contextWindowOverrides ?? []).map(item => item.modelId)],
          defaultModel: current.defaultModel || result.models[0] || "",
          detectedContextWindows: result.contextWindows,
        });
        await pi.syncModels();
        ctx.refreshConsole();
      }
      json(res, 200, result);
    } catch (err) {
      json(res, 400, { ok: false, models: [], contextWindows: [], endpoint: "", error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "test") {
    const parsed = testModelBodySchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid test payload", issues: parsed.error.issues });
      return true;
    }
    const body = parsed.data;
    const saved = body.providerId ? models.getProviderRaw(body.providerId) : null;
    if (body.providerId && !saved && (!body.protocol || !body.baseUrl)) {
      json(res, 404, { error: `unknown model provider ${body.providerId}` });
      return true;
    }
    const protocol: ModelProtocol | undefined = body.protocol ?? saved?.protocol;
    const baseUrl = body.baseUrl ?? saved?.baseUrl;
    const modelId = (body.modelId?.trim() || saved?.defaultModel || saved?.models[0] || "").trim();
    if (!protocol || !baseUrl) {
      json(res, 400, { error: "protocol and baseUrl are required" });
      return true;
    }
    try {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      const apiKey = body.apiKey !== undefined && body.apiKey.trim() !== ""
        ? body.apiKey.trim()
        : (saved?.baseUrl === normalizedUrl ? saved.apiKey : "");
      const result = await testRemoteModel({ protocol, baseUrl: normalizedUrl, apiKey, modelId }, ctx.fetchImpl);
      json(res, 200, result);
    } catch (err) {
      json(res, 400, {
        ok: false,
        latencyMs: 0,
        endpoint: "",
        model: modelId,
        protocol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  return false;
}

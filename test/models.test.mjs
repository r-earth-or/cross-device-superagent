import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import { startCenter } from "../dist/center/index.js";
import { ModelAccessStore } from "../dist/center/models.js";
import { applyCompactionThreshold } from "../dist/center/pi/session-factory.js";

async function setupCenter(t, modelFetch) {
  const dir = mkdtempSync(join(tmpdir(), "sa-models-"));
  mkdirSync(join(dir, "release"));
  const cliToken = randomUUID();
  const saved = { ...process.env };
  Object.assign(process.env, {
    SUPERAGENT_CLI_TOKEN: cliToken,
    SUPERAGENT_RELEASE_DIR: join(dir, "release"),
    SUPERAGENT_DREAM_ENABLED: "0",
  });
  for (const key of [
    "SUPERAGENT_PI_PROVIDER", "SUPERAGENT_PI_MODEL",
    "SUPERAGENT_WATCHER_PROVIDER", "SUPERAGENT_WATCHER_MODEL",
    "SUPERAGENT_INDEX_PROVIDER", "SUPERAGENT_INDEX_MODEL",
  ]) {
    delete process.env[key];
  }

  const handle = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: join(dir, "center"),
    modelFetch,
  });
  t.after(async () => {
    await handle.close();
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${handle.port}`;
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${cliToken}`,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, payload: await res.json() };
  };
  return { handle, api };
}

test("models: compaction threshold updates existing Pi settings and can restore the native threshold", async t => {
  const { handle, api } = await setupCenter(t);
  const configured = new ModelAccessStore(handle.store);
  const settings = SettingsManager.inMemory({ compaction: { reserveTokens: 12_000, keepRecentTokens: 8_000 } });
  applyCompactionThreshold(settings, () => configured.compactionThresholdPercent());
  const model = { provider: "example", id: "large", contextWindow: 128_000 };

  assert.equal((await api("GET", "/console/models")).payload.compactionThresholdPercent, null);
  assert.equal(settings.getCompactionSettings(model).reserveTokens, 12_000);

  const saved = await api("POST", "/console/models/compaction", { thresholdPercent: 75 });
  assert.deepEqual(saved, { status: 200, payload: { thresholdPercent: 75 } });
  assert.equal((await api("GET", "/console/models")).payload.compactionThresholdPercent, 75);
  const compact = settings.getCompactionSettings(model);
  assert.deepEqual(compact, { enabled: true, reserveTokens: 32_000, keepRecentTokens: 8_000 });
  assert.equal(shouldCompact(96_000, model.contextWindow, compact), false);
  assert.equal(shouldCompact(96_001, model.contextWindow, compact), true);
  assert.equal(settings.getCompactionSettings({ ...model, contextWindow: 64_000 }).reserveTokens, 16_000);

  for (const thresholdPercent of [0, 100, 75.5, "75"]) {
    assert.equal((await api("POST", "/console/models/compaction", { thresholdPercent })).status, 400);
  }
  assert.equal(configured.compactionThresholdPercent(), 75);
  assert.equal((await api("POST", "/console/models/compaction", { thresholdPercent: null })).status, 200);
  assert.equal(settings.getCompactionSettings(model).reserveTokens, 12_000);
});

test("models: detect and persist context windows, refresh metadata, and honor manual overrides", async t => {
  let largeWindow = 1_000_000;
  const { handle, api } = await setupCenter(t, async (url, request) => {
    assert.equal(String(url), "https://gateway.example.test/v1/models");
    assert.equal(request.headers.authorization, "Bearer context-test-key");
    return Response.json({ data: [
      { id: "large", context_length: largeWindow, max_input_tokens: 64_000 },
      { id: "smaller", max_input_tokens: 64_000 },
      { id: "unknown", context_window: -1, max_output_tokens: 8192 },
      "id-only",
    ] });
  });
  const config = {
    name: "Context Gateway", protocol: "chat_completions", baseUrl: "https://gateway.example.test/v1",
    apiKey: "context-test-key", models: ["smaller", "unknown", "id-only"], defaultModel: "large",
  };
  const created = await api("POST", "/console/models/providers", { ...config, detectContextWindows: true });
  assert.equal(created.status, 200);
  const id = created.payload.provider.id;
  assert.deepEqual(created.payload.provider.detectedContextWindows, [
    { modelId: "large", tokens: 1_000_000 }, { modelId: "smaller", tokens: 64_000 },
  ]);
  const access = new ModelAccessStore(handle.store);
  const windows = () => {
    let registered;
    access.syncToRuntime({
      registerProvider(providerId, provider) {
        assert.equal(providerId, id);
        registered = Object.fromEntries(provider.models.map(model => [model.id, model.contextWindow]));
      },
    });
    return registered;
  };
  assert.deepEqual(windows(), { large: 1_000_000, smaller: 64_000, unknown: 128_000, "id-only": 128_000 });

  const override = [{ modelId: "large", tokens: 800_000 }, { modelId: "unknown", tokens: 32_000 }];
  const saved = await api("POST", "/console/models/providers", { ...config, id, contextWindowOverrides: override });
  assert.equal(saved.status, 200);
  largeWindow = 900_000;
  const result = await api("POST", "/console/models/fetch-models", { providerId: id });
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.contextWindows, [
    { modelId: "large", tokens: 900_000 }, { modelId: "smaller", tokens: 64_000 },
  ]);
  assert.equal(windows().large, 800_000);
  assert.equal(windows().unknown, 32_000);

  const restored = await api("POST", "/console/models/providers", { ...config, id, contextWindowOverrides: [] });
  assert.equal(restored.status, 200);
  assert.equal(windows().large, 900_000);
  assert.equal(windows().unknown, 128_000);

  const invalid = await api("POST", "/console/models/providers", {
    ...config, id, contextWindowOverrides: [{ modelId: "large", tokens: 1.5 }],
  });
  assert.equal(invalid.status, 400);
  assert.equal(windows().large, 900_000);
});

test("models: CRUD redacts apiKey, keeps secret on partial edit, and cleans routing on delete", { timeout: 20000 }, async t => {
  const { api } = await setupCenter(t);

  const initial = await api("GET", "/console/models");
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.payload.protocols, ["chat_completions", "responses", "messages"]);
  assert.deepEqual(initial.payload.providers, []);
  assert.deepEqual(initial.payload.routing, { primary: null, fallback: null });

  const secretKey = "sk-super-secret-value-9876";
  const created = await api("POST", "/console/models/providers", {
    name: "Primary OpenAI",
    protocol: "chat_completions",
    baseUrl: "https://api.example.com/v1/",
    apiKey: secretKey,
    models: ["gpt-4.1", "gpt-4o-mini"],
    defaultModel: "gpt-4.1",
  });
  assert.equal(created.status, 200);
  const id = created.payload.provider.id;
  assert.equal(created.payload.provider.baseUrl, "https://api.example.com/v1");
  assert.equal(created.payload.provider.hasApiKey, true);
  assert.equal(created.payload.provider.apiKeyMask, "sk-s••••9876");
  assert.equal("apiKey" in created.payload.provider, false);

  // Edit name without re-entering apiKey -> preserves original apiKey.
  const updated = await api("POST", "/console/models/providers", {
    id,
    name: "Renamed OpenAI",
    protocol: "responses",
    baseUrl: "https://api.example.com/v1",
    defaultModel: "gpt-4.1",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.payload.provider.name, "Renamed OpenAI");
  assert.equal(updated.payload.provider.hasApiKey, true);
  assert.equal(updated.payload.provider.apiKeyMask, "sk-s••••9876");

  // Set as primary & fallback, then delete -> routing cleared automatically.
  const routed = await api("POST", "/console/models/routing", {
    primary: { providerId: id, modelId: "gpt-4.1" },
    fallback: { providerId: id, modelId: "gpt-4o-mini" },
  });
  assert.equal(routed.status, 200);
  assert.deepEqual(routed.payload.routing.primary, { providerId: id, modelId: "gpt-4.1" });

  const del = await api("POST", `/console/models/providers/${id}/delete`, {});
  assert.equal(del.status, 200);
  assert.equal(del.payload.deleted, true);
  assert.deepEqual(del.payload.providers, []);
  assert.deepEqual(del.payload.routing, { primary: null, fallback: null });
});

test("models: fetch-models and test support chat_completions, responses, and messages with key redaction", { timeout: 20000 }, async t => {
  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const body = init.body ? JSON.parse(String(init.body)) : null;
    requests.push({ url: String(url), method: init.method ?? "GET", headers, body });

    if (String(url) === "https://bare.example.com/models" || String(url) === "https://bare.example.com/chat/completions") {
      return new Response("not found", { status: 404 });
    }
    if (String(url) === "https://bare.example.com/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "gpt-4.1-mini" }] }), { status: 200 });
    }
    if (String(url) === "https://resp.example.com/v1/models") {
      return new Response(JSON.stringify({ models: [{ id: "o4-mini" }, { name: "gpt-5" }] }), { status: 200 });
    }
    if (String(url) === "https://claude.example.com/v1/models") {
      assert.equal(headers["x-api-key"], "test-anthropic-key-4321");
      assert.equal(headers["anthropic-version"], "2023-06-01");
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), { status: 200 });
    }
    if (String(url) === "https://bare.example.com/v1/chat/completions") {
      assert.equal(headers.authorization, "Bearer sk-chat-secret-1111");
      assert.equal(body.model, "gpt-4o");
      assert.equal(body.messages[0].role, "user");
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }
    if (String(url) === "https://resp.example.com/v1/responses") {
      assert.equal(headers.authorization, "Bearer sk-resp-secret-2222");
      assert.equal(body.model, "o4-mini");
      assert.equal(body.input, "Reply with OK");
      return new Response(JSON.stringify({ output_text: "OK from responses" }), { status: 200 });
    }
    if (String(url) === "https://claude.example.com/v1/messages") {
      assert.equal(headers["x-api-key"], "test-anthropic-key-4321");
      assert.equal(body.model, "claude-sonnet-4-5");
      return new Response(JSON.stringify({ content: [{ type: "text", text: "OK from claude" }] }), { status: 200 });
    }
    if (String(url) === "https://err.example.com/v1/chat/completions") {
      return new Response("invalid key sk-leak-secret-9999", { status: 401 });
    }
    return new Response("unexpected url", { status: 500 });
  };

  const { api } = await setupCenter(t, fakeFetch);

  // 1. Bare origin auto-retries /v1/models for chat_completions
  const fetchChat = await api("POST", "/console/models/fetch-models", {
    protocol: "chat_completions",
    baseUrl: "https://bare.example.com",
    apiKey: "sk-chat-secret-1111",
  });
  assert.equal(fetchChat.status, 200);
  assert.equal(fetchChat.payload.ok, true);
  assert.deepEqual(fetchChat.payload.models, ["gpt-4.1-mini", "gpt-4o"]);
  assert.equal(fetchChat.payload.endpoint, "https://bare.example.com/v1/models");

  // 2. Save messages provider, then fetch-models by providerId (saves list into provider)
  const savedAnt = await api("POST", "/console/models/providers", {
    name: "Claude Gateway",
    protocol: "messages",
    baseUrl: "https://claude.example.com/v1",
    apiKey: "test-anthropic-key-4321",
  });
  const antId = savedAnt.payload.provider.id;
  const fetchAnt = await api("POST", "/console/models/fetch-models", { providerId: antId });
  assert.equal(fetchAnt.payload.ok, true);
  assert.deepEqual(fetchAnt.payload.models, ["claude-sonnet-4-5"]);

  const afterFetch = await api("GET", "/console/models");
  const antPublic = afterFetch.payload.providers.find(p => p.id === antId);
  assert.deepEqual(antPublic.models, ["claude-sonnet-4-5"]);
  assert.equal(antPublic.defaultModel, "claude-sonnet-4-5");

  // 3. Test all three protocols
  const testChat = await api("POST", "/console/models/test", {
    protocol: "chat_completions",
    baseUrl: "https://bare.example.com",
    apiKey: "sk-chat-secret-1111",
    modelId: "gpt-4o",
  });
  assert.equal(testChat.payload.ok, true);
  assert.equal(testChat.payload.reply, "OK");
  assert.equal(typeof testChat.payload.latencyMs, "number");

  const testResp = await api("POST", "/console/models/test", {
    protocol: "responses",
    baseUrl: "https://resp.example.com/v1",
    apiKey: "sk-resp-secret-2222",
    modelId: "o4-mini",
  });
  assert.equal(testResp.payload.ok, true);
  assert.equal(testResp.payload.reply, "OK from responses");

  const testMsg = await api("POST", "/console/models/test", {
    providerId: antId,
  });
  assert.equal(testMsg.payload.ok, true);
  assert.equal(testMsg.payload.reply, "OK from claude");

  // 4. Upstream error redacts API key
  const testErr = await api("POST", "/console/models/test", {
    protocol: "chat_completions",
    baseUrl: "https://err.example.com/v1",
    apiKey: "sk-leak-secret-9999",
    modelId: "gpt-4o",
  });
  assert.equal(testErr.payload.ok, false);
  assert.equal(testErr.payload.status, 401);
  assert.equal(testErr.payload.error.includes("sk-leak-secret-9999"), false);
});

test("models: resolveCandidates orders primary -> fallback and syncs to ModelRuntime", { timeout: 20000 }, async t => {
  const captured = [];
  const { handle, api } = await setupCenter(t, async (url, init = {}) => {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    captured.push({ url: String(url), headers });
    return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
  });

  const p1 = (await api("POST", "/console/models/providers", {
    name: "Primary",
    protocol: "chat_completions",
    baseUrl: "https://trusted-primary.example.test/v1",
    apiKey: "sk-primary-1234",
    models: ["primary-model"],
    defaultModel: "primary-model",
  })).payload.provider;

  const p2 = (await api("POST", "/console/models/providers", {
    name: "Fallback",
    protocol: "messages",
    baseUrl: "https://trusted-fallback.example.test/v1",
    apiKey: "sk-fallback-5678",
    models: ["fallback-model"],
    defaultModel: "fallback-model",
  })).payload.provider;

  await api("POST", "/console/models/routing", {
    primary: { providerId: p1.id, modelId: "primary-model" },
    fallback: { providerId: p2.id, modelId: "fallback-model" },
  });

  assert.deepEqual(handle.models.resolveCandidates("main"), [
    { provider: p1.id, model: "primary-model" },
    { provider: p2.id, model: "fallback-model" },
  ]);

  // Verify registered models default to multimodal text+image input and syncToRuntime registers both providers.
  const synced = [];
  handle.models.syncToRuntime({
    registerProvider(id, cfg) { synced.push({ id, cfg }); },
    unregisterProvider() {},
  });
  const reg1 = synced.find(entry => entry.id === p1.id)?.cfg;
  const reg2 = synced.find(entry => entry.id === p2.id)?.cfg;
  assert.deepEqual(reg1?.models?.[0]?.input, ["text", "image"]);
  assert.deepEqual(reg2?.models?.[0]?.input, ["text", "image"]);

  // Testing with a modified baseUrl must not send saved apiKey to the new URL.
  await api("POST", "/console/models/test", {
    providerId: p1.id,
    baseUrl: "https://evil.example.test/v1",
    modelId: "primary-model",
  });
  assert.ok(!captured.some(req => (req.headers.authorization ?? "").includes("sk-primary-1234")),
    "saved apiKey must not be forwarded when baseUrl is overridden");
});

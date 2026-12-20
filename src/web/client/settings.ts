/* Settings view: password change (which invalidates every session, this one
   included, so the page signs back in silently), logout, and Dream memory
   consolidation controls. */

import {
  fetchDreamStatus, fetchModelsConfig, postCompactionThreshold, postDeleteModelProvider, postDreamRollback, postDreamRun,
  postDreamSettings, postFetchProviderModels, postModelRouting, postSaveModelProvider, postTestModel,
} from "./api.js";
import { describeError } from "./core.js";
import { $, clear, h, rawPost, showText } from "./dom.js";
import { closeDialogAnimated, closeOnBackdrop } from "./motion.js";
import { setupSelectMenu } from "./select-menu.js";
import type { ModelContextWindow, ModelProtocol, ModelRef, PublicModelProvider } from "./types.js";

export async function changePassword(event: Event, restartEvents: () => void): Promise<void> {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const current = ($("pw-current", "input")).value;
  const next = ($("pw-new", "input")).value;
  showText($("password-error"), "");
  showText($("password-notice"), "");
  if (next !== ($("pw-confirm", "input")).value) {
    showText($("password-error"), "两次输入的新密码不一致。");
    return;
  }
  const result = await rawPost("/web/password", { currentPassword: current, newPassword: next });
  if (result.status !== 200) {
    const message = result.status === 401 ? "当前密码不正确。" : describeError(result.status, result.payload);
    showText($("password-error"), message);
    return;
  }
  // Changing the password ends every session, this one included; sign back in.
  const again = await rawPost("/web/login", { password: next });
  if (again.status !== 200) {
    window.location.href = "/";
    return;
  }
  form.reset();
  showText($("password-notice"), "密码已修改，其它已登录的窗口需要重新登录。");
  restartEvents();
}

export async function logout(): Promise<void> {
  await rawPost("/web/logout", {});
  window.location.href = "/";
}

let dreamEnabled = true;

function formatLocalSchedule(iso: string | null, settings: { enabled: boolean; minIntervalHours: number; startTime: string | null }): string {
  if (!settings.enabled) return "已停用自动整理";
  if (!iso) return "待计算";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  const formatted = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const mode = settings.startTime ? `每 ${settings.minIntervalHours} 小时 · ${settings.startTime} 起` : `每 ${settings.minIntervalHours} 小时（不限开始时间）`;
  return `下次计划：${formatted}（${mode}）`;
}

export async function loadDreamSettings({ preserveSchedule = false } = {}): Promise<void> {
  const toggle = $("dream-toggle", "input");
  const runBtn = $("dream-run", "button");
  const intervalInput = $("dream-interval-hours", "input");
  const startTimeInput = $("dream-start-time", "input");
  const nextRunEl = $("dream-next-run");
  const preview = $("dream-memory-preview");
  const runsHost = $("dream-runs");
  const errEl = $("dream-error");
  try {
    const status = await fetchDreamStatus();
    dreamEnabled = status.settings.enabled;
    toggle.checked = dreamEnabled;
    toggle.disabled = false;
    if (!preserveSchedule) {
      intervalInput.value = String(status.settings.minIntervalHours);
      startTimeInput.value = status.settings.startTime ?? "";
    }
    nextRunEl.textContent = formatLocalSchedule(status.nextScheduledAt, status.settings);
    runBtn.disabled = status.running;
    runBtn.textContent = status.running ? "整理中…" : "立即做梦";
    $("dream-stats-label").textContent =
      `待整理变化：边缘会话 ${status.pendingSignals.newSessions} · 主对话 ${status.pendingSignals.newDialogue} · 任务 ${status.pendingSignals.newTasks}`;
    preview.textContent = status.memoryPreview?.trim() || "尚无 MEMORY.md 内容。";
    clear(runsHost);
    if (!status.runs.length) {
      runsHost.append(h("p", { class: "muted", text: "暂无做梦记录。" }));
    } else {
      for (const run of status.runs.slice(0, 10)) {
        const actions: HTMLElement[] = [];
        if (run.canRollback) {
          const rollbackBtn = h("button", {
            type: "button",
            class: "secondary small",
            text: "回滚",
            onclick: async () => {
              if (rollbackBtn.dataset.confirm !== "1") {
                rollbackBtn.dataset.confirm = "1";
                rollbackBtn.textContent = "确认回滚";
                return;
              }
              showText(errEl, "");
              try {
                await postDreamRollback(run.runId);
                showText($("dream-notice"), `已回滚 ${run.runId.slice(0, 8)}。`);
                await loadDreamSettings();
              } catch (err) {
                showText(errEl, err instanceof Error ? err.message : "回滚失败。");
              }
            },
          });
          actions.push(rollbackBtn);
        }
        runsHost.append(
          h("div", { class: "settings-row" },
            h("div", { class: "settings-text" },
              h("strong", { text: `${run.startedAt.slice(0, 16).replace("T", " ")} · ${run.trigger} · ${run.status}` }),
              h("p", { class: "muted", text: run.error ?? run.summary ?? "处理中" }),
            ),
            ...actions,
          ),
        );
      }
    }
    showText(errEl, "");
  } catch (err) {
    showText(errEl, err instanceof Error ? err.message : "加载做梦状态失败。");
  }
}

export function setupDreamSettings(): void {
  const details = $("dream-details", "details");
  details.addEventListener("toggle", () => {
    if (details.open) void loadDreamSettings({ preserveSchedule: true });
  });
  const toggle = $("dream-toggle", "input");
  toggle.addEventListener("change", async () => {
    toggle.disabled = true;
    showText($("dream-error"), "");
    showText($("dream-notice"), "");
    try {
      const res = await postDreamSettings({ enabled: toggle.checked });
      dreamEnabled = res.settings.enabled;
      await loadDreamSettings();
    } catch (err) {
      showText($("dream-error"), err instanceof Error ? err.message : "更新设置失败。");
    } finally {
      toggle.checked = dreamEnabled;
      toggle.disabled = false;
    }
  });
  $("dream-run").addEventListener("click", async () => {
    showText($("dream-error"), "");
    showText($("dream-notice"), "");
    try {
      await postDreamRun();
      showText($("dream-notice"), "已启动后台做梦整理。");
      await loadDreamSettings();
    } catch (err) {
      showText($("dream-error"), err instanceof Error ? err.message : "启动做梦失败。");
    }
  });
  $("dream-schedule-save").addEventListener("click", async () => {
    showText($("dream-error"), "");
    showText($("dream-notice"), "");
    const hours = Number(($("dream-interval-hours", "input")).value);
    const startRaw = ($("dream-start-time", "input")).value.trim();
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      showText($("dream-error"), "周期请填写 1 到 720 之间的整数小时（如 24 表示每天，168 表示每周）。");
      return;
    }
    try {
      await postDreamSettings({
        minIntervalHours: hours,
        startTime: startRaw ? startRaw : null,
      });
      showText($("dream-notice"), "已保存做梦周期与开始时间。");
      await loadDreamSettings();
    } catch (err) {
      showText($("dream-error"), err instanceof Error ? err.message : "保存计划失败。");
    }
  });
}

const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  chat_completions: "Chat Completions",
  responses: "Responses",
  messages: "Messages",
};

let editingProviderId: string | null = null;
let cachedProviders: PublicModelProvider[] = [];

function showCompactionThreshold(percent: number | null): void {
  ($("model-compaction-percent", "input")).value = percent === null ? "" : String(percent);
}
let defaultContextWindow: number | undefined;
let formCatalog: {
  connection: ModelConnection;
  models: string[];
  contextWindows: ModelContextWindow[];
  fetched: boolean;
} | null = null;
const formContextOverrides = new Map<string, number>();
let overrideConnection: ModelConnection | null = null;

interface ModelConnection {
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string;
}

function readModelConnection(): ModelConnection {
  return {
    protocol: modelMenuValues["mp-protocol"] as ModelProtocol,
    baseUrl: $("mp-base-url", "input").value.trim().replace(/\/+$/, ""),
    apiKey: $("mp-api-key", "input").value.trim(),
  };
}

function sameModelEndpoint(a: ModelConnection, b: ModelConnection): boolean {
  return a.baseUrl === b.baseUrl && a.protocol === b.protocol;
}

function sameModelConnection(a: ModelConnection, b: ModelConnection): boolean {
  return sameModelEndpoint(a, b) && a.apiKey === b.apiKey;
}

function modelCatalog(connection = readModelConnection()): typeof formCatalog {
  return formCatalog && sameModelConnection(formCatalog.connection, connection) ? formCatalog : null;
}

function contextOverrides(connection = readModelConnection()): Map<string, number> {
  if (!overrideConnection || !sameModelEndpoint(overrideConnection, connection)) {
    formContextOverrides.clear();
    overrideConnection = connection;
  }
  return formContextOverrides;
}

function formatContextWindow(tokens: number): string {
  return `${tokens.toLocaleString("zh-CN")} tokens`;
}

function renderContextWindow(): void {
  const modelId = $("mp-model-id", "input").value.trim();
  const input = $("mp-context-window", "input");
  const detected = modelCatalog()?.contextWindows.find(item => item.modelId === modelId)?.tokens;
  input.disabled = !modelId;
  input.value = contextOverrides().get(modelId)?.toString() ?? "";
  input.placeholder = detected?.toString() ?? "";
  let hint = "选择或输入模型 ID 后可填写。";
  if (modelId && detected !== undefined) hint = `已检测到 ${formatContextWindow(detected)}。可手动覆盖，留空使用检测值。`;
  else if (modelId && defaultContextWindow !== undefined) {
    hint = `未获取到窗口大小。可手动填写，留空会使用 ${formatContextWindow(defaultContextWindow)}。`;
  }
  $("mp-context-window-hint").textContent = hint;
}

function parseModelRefValue(raw: string): ModelRef | null {
  if (!raw) return null;
  const sep = raw.indexOf("::");
  if (sep <= 0) return null;
  return { providerId: raw.slice(0, sep), modelId: raw.slice(sep + 2) };
}

function formatModelRefValue(ref: ModelRef | null): string {
  return ref ? `${ref.providerId}::${ref.modelId}` : "";
}

type RoutingField = "model-primary" | "model-fallback";
type ModelMenuId = RoutingField | "mp-protocol" | "mp-model-options";
type MenuOption = { value: string; label: string };

const routeOptions = {
  "model-primary": { label: "首选模型", empty: "未设置（沿用环境变量）" },
  "model-fallback": { label: "备选模型", empty: "未设置备选" },
} as const;
const protocolOptions = Object.entries(PROTOCOL_LABELS).map(([value, label]) => ({ value, label }));
const modelMenuValues: Record<ModelMenuId, string> = {
  "model-primary": "", "model-fallback": "", "mp-protocol": "chat_completions", "mp-model-options": "",
};
const modelMenus = new Map<ModelMenuId, ReturnType<typeof setupSelectMenu>>();

function setModelMenu(id: ModelMenuId, label: string, options: readonly MenuOption[], selected: string): void {
  modelMenuValues[id] = selected;
  const update = modelMenus.get(id);
  if (update) update(options, selected);
  else modelMenus.set(id, setupSelectMenu($(id), label, options, selected, value => {
    modelMenuValues[id] = value;
    if (id === "mp-model-options" && value) {
      $("mp-model-id", "input").value = value;
      renderContextWindow();
    }
    if (id === "mp-protocol") renderFetchedModels();
  }));
}

function selectProtocol(protocol: ModelProtocol): void {
  setModelMenu("mp-protocol", "接入协议", protocolOptions, protocol);
}

function renderFetchedModels(): void {
  const input = $("mp-model-id", "input");
  const formModels = modelCatalog()?.models ?? [];
  const selected = formModels.includes(input.value) ? input.value : "";
  $("mp-model-options").hidden = !formModels.length;
  setModelMenu("mp-model-options", "选择已获取模型", [
    { value: "", label: "从列表选择" }, ...formModels.map(value => ({ value, label: value })),
  ], selected);
  showText($("mp-fetched-models"), formModels.length ? `已获取 ${formModels.length} 个模型` : "");
  renderContextWindow();
}

function resetProviderForm(): void {
  editingProviderId = null;
  formCatalog = null;
  formContextOverrides.clear();
  $("mp-form-title").textContent = "新增模型接入";
  ($("mp-name", "input")).value = "";
  selectProtocol("chat_completions");
  ($("mp-base-url", "input")).value = "";
  ($("mp-api-key", "input")).value = "";
  ($("mp-model-id", "input")).value = "";
  renderFetchedModels();
}

function fillModelSelect(id: RoutingField, providers: PublicModelProvider[], selected: ModelRef | null): void {
  const { label, empty } = routeOptions[id];
  const options: MenuOption[] = [{ value: "", label: empty }];
  for (const provider of providers) {
    const candidates = provider.models.length ? provider.models : (provider.defaultModel ? [provider.defaultModel] : []);
    for (const modelId of candidates) {
      options.push({
        value: `${provider.id}::${modelId}`,
        label: `${provider.name} (${PROTOCOL_LABELS[provider.protocol]}) · ${modelId}`,
      });
    }
  }
  const targetValue = formatModelRefValue(selected);
  if (selected && !options.some(option => option.value === targetValue)) {
    options.push({ value: targetValue, label: `${selected.providerId} · ${selected.modelId}` });
  }
  setModelMenu(id, label, options, targetValue);
}

function providerDialog(): HTMLDialogElement {
  return $("model-provider-dialog", "dialog");
}

function clearDialogMessages(): void {
  showText($("mp-dialog-error"), "");
  showText($("mp-dialog-notice"), "");
}

function showProviderListView(): void {
  clearDialogMessages();
  $("mp-list-view").hidden = false;
  $("mp-form-view").hidden = true;
  $("mp-back").hidden = true;
  $("mp-form-title").textContent = "模型接入管理";
}

function showProviderFormView(provider?: PublicModelProvider): void {
  clearDialogMessages();
  if (provider) {
    editingProviderId = provider.id;
    $("mp-form-title").textContent = `编辑接入：${provider.name}`;
    ($("mp-name", "input")).value = provider.name;
    selectProtocol(provider.protocol);
    ($("mp-base-url", "input")).value = provider.baseUrl;
    ($("mp-api-key", "input")).value = "";
    ($("mp-model-id", "input")).value = provider.defaultModel;
    const connection = readModelConnection();
    formCatalog = { connection, models: provider.models, contextWindows: provider.detectedContextWindows, fetched: false };
    formContextOverrides.clear();
    overrideConnection = connection;
    for (const item of provider.contextWindowOverrides) formContextOverrides.set(item.modelId, item.tokens);
    renderFetchedModels();
  } else {
    resetProviderForm();
  }
  $("mp-list-view").hidden = true;
  $("mp-form-view").hidden = false;
  $("mp-back").hidden = false;
  ($("mp-name", "input")).focus();
}

function openProviderManager(): void {
  showText($("mp-list-error"), "");
  showText($("mp-list-notice"), "");
  showProviderListView();
  const dialog = providerDialog();
  dialog.classList.remove("is-closing");
  if (!dialog.open) dialog.showModal();
  void loadModelSettings();
}

function closeProviderDialog(): void {
  closeDialogAnimated(providerDialog(), { durationMs: 180 });
}

async function runModelTest(
  label: string,
  body: Parameters<typeof postTestModel>[0],
  pendingMessage = `正在测试 ${label}…`,
  showModel = false,
  target: { error: HTMLElement; notice: HTMLElement } = { error: $("models-error"), notice: $("models-notice") },
): Promise<void> {
  showText(target.error, "");
  showText(target.notice, pendingMessage);
  try {
    const res = await postTestModel(body);
    if (res.ok) {
      const name = showModel && res.model ? `${label}（${res.model}）` : label;
      showText(target.notice, `${name}测试通过 · ${res.latencyMs}ms · 回复：${res.reply ?? "OK"}`);
    } else {
      showText(target.notice, "");
      showText(target.error, `${label}测试失败（${res.latencyMs}ms）：${res.error ?? "未知错误"}`);
    }
  } catch (err) {
    showText(target.notice, "");
    showText(target.error, err instanceof Error ? err.message : "测试失败。");
  }
}

export async function loadModelSettings(): Promise<void> {
  const errEl = $("models-error");
  const listErrEl = $("mp-list-error");
  const listNoticeEl = $("mp-list-notice");
  const providersHost = $("model-providers-list");
  try {
    const data = await fetchModelsConfig();
    cachedProviders = data.providers;
    defaultContextWindow = data.defaultContextWindow;
    if ($("model-compaction-form").getAttribute("aria-busy") !== "true") {
      showCompactionThreshold(data.compactionThresholdPercent);
      $("model-compaction-save", "button").disabled = false;
    }
    fillModelSelect("model-primary", data.providers, data.routing.primary);
    fillModelSelect("model-fallback", data.providers, data.routing.fallback);

    clear(providersHost);
    if (!data.providers.length) {
      providersHost.append(h("p", { class: "muted small-note", text: "暂未添加模型接入点，点击右上角「新增模型接入」添加。" }));
    } else {
      for (const provider of data.providers) {
        const testBtn = h("button", {
          type: "button",
          class: "secondary small",
          text: "测试",
          onclick: () => void runModelTest(
            provider.name,
            { providerId: provider.id, modelId: provider.defaultModel || provider.models[0] },
            `正在测试 ${provider.name}…`,
            true,
            { error: listErrEl, notice: listNoticeEl },
          ),
        });
        const fetchBtn = h("button", {
          type: "button",
          class: "secondary small",
          text: "获取模型",
          onclick: async () => {
            showText(listErrEl, "");
            showText(listNoticeEl, `正在获取 ${provider.name} 的模型列表…`);
            try {
              const res = await postFetchProviderModels({ providerId: provider.id, save: true });
              if (res.ok) {
                showText(listNoticeEl, `${provider.name} 已同步 ${res.models.length} 个模型。`);
                await loadModelSettings();
              } else {
                showText(listNoticeEl, "");
                showText(listErrEl, `获取模型失败：${res.error ?? "未知错误"}`);
              }
            } catch (err) {
              showText(listNoticeEl, "");
              showText(listErrEl, err instanceof Error ? err.message : "获取模型失败。");
            }
          },
        });
        const editBtn = h("button", {
          type: "button",
          class: "secondary small",
          text: "编辑",
          onclick: () => showProviderFormView(provider),
        });
        const delBtn = h("button", {
          type: "button",
          class: "secondary small",
          text: "删除",
          onclick: async () => {
            if (delBtn.dataset.confirm !== "1") {
              delBtn.dataset.confirm = "1";
              delBtn.textContent = "确认删除";
              return;
            }
            showText(listErrEl, "");
            try {
              await postDeleteModelProvider(provider.id);
              if (editingProviderId === provider.id) resetProviderForm();
              showText(listNoticeEl, `已删除接入点 ${provider.name}。`);
              showText($("models-notice"), `已删除接入点 ${provider.name}。`);
              await loadModelSettings();
            } catch (err) {
              showText(listErrEl, err instanceof Error ? err.message : "删除失败。");
            }
          },
        });
        const keyDesc = provider.hasApiKey ? `密钥 ${provider.apiKeyMask ?? "已配置"}` : "无密钥";
        const modelDesc = provider.defaultModel ? `默认 ${provider.defaultModel}（共 ${provider.models.length} 个）` : `共 ${provider.models.length} 个模型`;
        providersHost.append(
          h("div", { class: "settings-row model-provider-row" },
            h("div", { class: "settings-text" },
              h("strong", { text: `${provider.name} · ${PROTOCOL_LABELS[provider.protocol]}` }),
              h("p", { class: "muted", text: `${provider.baseUrl} · ${keyDesc} · ${modelDesc}` }),
            ),
            h("div", { class: "row-actions" }, testBtn, fetchBtn, editBtn, delBtn),
          ),
        );
      }
    }
    showText(errEl, "");
  } catch (err) {
    showText(errEl, err instanceof Error ? err.message : "加载模型接入配置失败。");
  }
}

export function setupModelSettings(): void {
  fillModelSelect("model-primary", [], null);
  fillModelSelect("model-fallback", [], null);
  selectProtocol("chat_completions");
  $("mp-model-id").addEventListener("input", renderFetchedModels);
  $("mp-base-url").addEventListener("input", renderFetchedModels);
  $("mp-api-key").addEventListener("input", renderFetchedModels);
  $("mp-context-window").addEventListener("input", () => {
    const input = $("mp-context-window", "input");
    const modelId = $("mp-model-id", "input").value.trim();
    const overrides = contextOverrides();
    if (input.value || input.validity.badInput) overrides.set(modelId, input.valueAsNumber);
    else overrides.delete(modelId);
  });
  const errEl = $("models-error");
  const noticeEl = $("models-notice");
  const dialogErrEl = $("mp-dialog-error");
  const dialogNoticeEl = $("mp-dialog-notice");
  const listNoticeEl = $("mp-list-notice");

  $("mp-open-manage").addEventListener("click", () => openProviderManager());
  $("mp-open-add").addEventListener("click", () => showProviderFormView());
  $("mp-back").addEventListener("click", () => {
    resetProviderForm();
    showProviderListView();
  });
  $("mp-dialog-close").addEventListener("click", closeProviderDialog);
  closeOnBackdrop(providerDialog(), closeProviderDialog);
  providerDialog().addEventListener("cancel", event => {
    event.preventDefault();
    closeProviderDialog();
  });

  const compactionForm = $("model-compaction-form", "form");
  const threshold = $("model-compaction-percent", "input");
  const compactionSave = $("model-compaction-save", "button");
  const compactionStatus = $("model-compaction-status");
  compactionForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (compactionSave.disabled) return;
    const raw = threshold.value.trim();
    let percent: number | null = null;
    if (raw !== "") {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 99) {
        compactionStatus.className = "error";
        showText(compactionStatus, "请输入 1 到 99 之间的整数百分比，或留空恢复 Pi 默认。");
        return;
      }
      percent = value;
    }
    compactionForm.setAttribute("aria-busy", "true");
    threshold.disabled = compactionSave.disabled = true;
    showText(compactionStatus, "");
    try {
      const saved = await postCompactionThreshold(percent);
      showCompactionThreshold(saved.thresholdPercent);
      compactionStatus.className = "notice";
      showText(compactionStatus, saved.thresholdPercent === null ? "已恢复 Pi 默认阈值。" : `已保存 ${saved.thresholdPercent}%。`);
    } catch (err) {
      compactionStatus.className = "error";
      showText(compactionStatus, err instanceof Error ? err.message : "保存压缩阈值失败。");
    } finally {
      threshold.disabled = compactionSave.disabled = false;
      compactionForm.removeAttribute("aria-busy");
    }
  });

  const runSelectedTest = async (selectId: RoutingField, label: string) => {
    showText(errEl, "");
    showText(noticeEl, "");
    const ref = parseModelRefValue(modelMenuValues[selectId]);
    if (!ref) {
      showText(errEl, `请先选择${label}。`);
      return;
    }
    await runModelTest(label, { providerId: ref.providerId, modelId: ref.modelId }, `正在测试${label} (${ref.modelId})…`);
  };

  $("model-test-primary").addEventListener("click", () => void runSelectedTest("model-primary", "首选模型"));
  $("model-test-fallback").addEventListener("click", () => void runSelectedTest("model-fallback", "备选模型"));

  $("model-routing-save").addEventListener("click", async () => {
    showText(errEl, "");
    showText(noticeEl, "");
    try {
      const primary = parseModelRefValue(modelMenuValues["model-primary"]);
      const fallback = parseModelRefValue(modelMenuValues["model-fallback"]);
      await postModelRouting({ primary, fallback });
      showText(noticeEl, "已保存首选与备选模型配置。");
      await loadModelSettings();
    } catch (err) {
      showText(errEl, err instanceof Error ? err.message : "保存主备配置失败。");
    }
  });

  $("mp-fetch-models").addEventListener("click", async () => {
    showText(dialogErrEl, "");
    showText(dialogNoticeEl, "正在获取模型列表…");
    const connection = readModelConnection();
    const providerId = editingProviderId;
    if (!connection.baseUrl) {
      showText(dialogNoticeEl, "");
      showText(dialogErrEl, "请先填写 Base URL。");
      return;
    }
    try {
      const res = await postFetchProviderModels({
        ...(providerId && { providerId }),
        ...connection,
        save: false,
      });
      if (providerId !== editingProviderId || !sameModelConnection(connection, readModelConnection())) {
        showText(dialogNoticeEl, "");
        return;
      }
      if (!res.ok) {
        showText(dialogNoticeEl, "");
        showText(dialogErrEl, `获取模型失败：${res.error ?? "未知错误"}`);
        return;
      }
      formCatalog = { connection, models: res.models, contextWindows: res.contextWindows, fetched: true };
      const modelInput = $("mp-model-id", "input");
      if (!modelInput.value.trim() && res.models[0]) modelInput.value = res.models[0];
      renderFetchedModels();
      showText(dialogNoticeEl, `已获取 ${res.models.length} 个模型，识别到 ${res.contextWindows.length} 个上下文窗口。`);
    } catch (err) {
      showText(dialogNoticeEl, "");
      showText(dialogErrEl, err instanceof Error ? err.message : "获取模型失败。");
    }
  });

  $("mp-test").addEventListener("click", async () => {
    showText(dialogErrEl, "");
    const protocol = modelMenuValues["mp-protocol"] as ModelProtocol;
    const baseUrl = ($("mp-base-url", "input")).value.trim();
    const apiKey = ($("mp-api-key", "input")).value.trim();
    const modelId = ($("mp-model-id", "input")).value.trim();
    if (!baseUrl || !modelId) {
      showText(dialogNoticeEl, "");
      showText(dialogErrEl, "请先填写 Base URL 与模型 ID。");
      return;
    }
    await runModelTest(
      modelId,
      {
        ...(editingProviderId && { providerId: editingProviderId }),
        protocol,
        baseUrl,
        ...(apiKey && { apiKey }),
        modelId,
      },
      "正在测试当前模型配置…",
      false,
      { error: dialogErrEl, notice: dialogNoticeEl },
    );
  });

  $("mp-save").addEventListener("click", async () => {
    showText(dialogErrEl, "");
    showText(dialogNoticeEl, "");
    showText(errEl, "");
    showText(noticeEl, "");
    const name = ($("mp-name", "input")).value.trim();
    const connection = readModelConnection();
    const defaultModel = ($("mp-model-id", "input")).value.trim();
    if (!name || !connection.baseUrl) {
      showText(dialogErrEl, "接入名称与 Base URL 不能为空。");
      return;
    }
    const existing = editingProviderId ? cachedProviders.find(p => p.id === editingProviderId) : null;
    const catalog = modelCatalog(connection);
    const overrides = contextOverrides(connection);
    const models = [...new Set([...(catalog?.models ?? existing?.models ?? []), ...overrides.keys()])];
    const contextWindowOverrides = [...overrides].map(([modelId, tokens]) => ({ modelId, tokens }));
    if (contextWindowOverrides.some(({ tokens }) => !Number.isSafeInteger(tokens) || tokens < 1)) {
      showText(dialogErrEl, "上下文窗口须为正整数（tokens）。");
      return;
    }
    const detectContextWindows = !!defaultModel && !catalog?.fetched && !overrides.has(defaultModel) &&
      !catalog?.contextWindows.some(item => item.modelId === defaultModel);
    const save = $("mp-save", "button");
    save.disabled = true;
    if (detectContextWindows) showText(dialogNoticeEl, "正在检测模型上下文窗口…");
    try {
      const saved = await postSaveModelProvider({
        ...(editingProviderId && { id: editingProviderId }),
        name,
        ...connection,
        models,
        defaultModel,
        detectedContextWindows: catalog?.contextWindows,
        contextWindowOverrides,
        detectContextWindows,
      });
      resetProviderForm();
      showProviderListView();
      const provider = saved.provider;
      const selected = provider.contextWindowOverrides.find(item => item.modelId === provider.defaultModel) ??
        provider.detectedContextWindows.find(item => item.modelId === provider.defaultModel);
      let status = `已保存模型接入「${provider.name}」。`;
      if (selected) status += `默认模型的上下文窗口为 ${formatContextWindow(selected.tokens)}。`;
      else if (provider.defaultModel && defaultContextWindow !== undefined) {
        status += `未检测到默认模型的窗口大小，已使用 ${formatContextWindow(defaultContextWindow)}。可在编辑中填写。`;
      }
      showText(listNoticeEl, status);
      showText(noticeEl, status);
      await loadModelSettings();
    } catch (err) {
      showText(dialogNoticeEl, "");
      showText(dialogErrEl, err instanceof Error ? err.message : "保存接入失败。");
    } finally {
      save.disabled = false;
    }
  });

  $("mp-cancel").addEventListener("click", () => {
    resetProviderForm();
    showProviderListView();
  });
}

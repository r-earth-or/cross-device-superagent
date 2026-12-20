/* Codex-style Summary popover anchored to the conversation pane's right edge
   (so it tracks the split divider seamlessly as you resize the split pane).
   Contains:
     1. 输出内容 (Outputs) — auto-aggregated documents & web ports
     2. 概览 (Overview) — connected devices & two-step task digest */

import { formatTime, friendlyPluginName, isPinned, sessionChip, shortId, statusLabel, statusTone } from "./core.js";
import { $, ApiError, h } from "./dom.js";
import { chip } from "./feedback.js";
import { fetchOutputs } from "./api.js";
import { hideSurface, showSurface } from "./motion.js";
import { followChanges } from "./refresh.js";
import { state } from "./state.js";
import { openPreview, openTaskDetail } from "./ui.js";
import type { OutputItem, OverviewTask } from "./types.js";

const TASKS_OPEN_KEY = "superagent.homeTasksOpen";
const SUMMARY_OPEN_KEY = "superagent.summaryOpen";
const SUMMARY_TAB_KEY = "superagent.summaryTab";
const TASK_LIMIT = 8;

type SummaryTab = "outputs" | "overview";
type OutputFilter = "all" | "web" | "doc";

let summaryOpen = false;
let activeSummaryTab: SummaryTab = "outputs";
let outputFilter: OutputFilter = "all";
let cachedOutputs: OutputItem[] = [];
const expandedDigest = new Set<string>();

function applySummaryState(instant = false): void {
  const popover = $("summary-popover");
  if (summaryOpen) showSurface(popover, { instant });
  else hideSurface(popover, { durationMs: 160, instant });
  const toggle = $("summary-toggle", "button");
  toggle.setAttribute("aria-expanded", String(summaryOpen));
  // The entry sits where the card opens; it hides while the card is shown.
  toggle.hidden = summaryOpen;
  if (!summaryOpen && !instant) toggle.classList.add("is-returning");
}

function applySummaryTab(): void {
  const isOutputs = activeSummaryTab === "outputs";
  $("summary-tab-outputs").setAttribute("aria-selected", String(isOutputs));
  $("summary-tab-overview").setAttribute("aria-selected", String(!isOutputs));
  $("summary-outputs-panel").hidden = !isOutputs;
  $("summary-overview-panel").hidden = isOutputs;
}

export function isSummaryOpen(): boolean {
  return summaryOpen;
}

export function closeSummary(): void {
  if (!summaryOpen) return;
  summaryOpen = false;
  applySummaryState();
  try {
    sessionStorage.setItem(SUMMARY_OPEN_KEY, "0");
  } catch {
    // ignore
  }
}

function setSummaryOpen(next: boolean): void {
  summaryOpen = next;
  applySummaryState();
  try {
    sessionStorage.setItem(SUMMARY_OPEN_KEY, next ? "1" : "0");
  } catch {
    // ignore
  }
  if (next) void loadOutputs();
}

function matchesFilter(item: OutputItem, filter: OutputFilter): boolean {
  if (filter === "all") return true;
  if (filter === "web") return item.kind === "web";
  if (filter === "doc") return item.kind === "file";
  return true;
}

function outputBadgeText(item: OutputItem): string {
  if (item.kind === "web") return "网页";
  switch (item.fileKind) {
    case "image": return "图片";
    case "pdf": return "PDF";
    case "docx": return "Word";
    case "markdown": return "MD";
    case "text": return "文本";
    default: return "文件";
  }
}

function openOutputItem(item: OutputItem): void {
  if (item.kind === "web" && item.workerId && item.port) {
    openPreview({ kind: "web", workerId: item.workerId, port: item.port, path: item.path || "/", title: item.title });
  } else if (item.kind === "file" && item.workerId && item.path) {
    openPreview({
      kind: "file",
      workerId: item.workerId,
      path: item.path,
      fileKind: item.fileKind ?? "binary",
      title: item.title,
    });
  }
}

function renderOutputs(): void {
  const list = $("summary-outputs-list");
  const filtered = cachedOutputs.filter(item => matchesFilter(item, outputFilter));
  const nodes = filtered.map(item => {
    const content = [
      h("span", { class: `md-res-badge${item.kind === "web" ? " tone-active" : ""}`, text: outputBadgeText(item) }),
      h("span", { class: "summary-output-main" },
        h("strong", { class: "summary-output-title", text: item.title }),
        h("span", { class: "muted summary-output-sub", text: item.subtitle })),
      h("span", { class: "muted summary-output-time", text: formatTime(item.createdAt) }),
    ];
    const row = item.url && /^https?:\/\//i.test(item.url)
      ? h("a", { class: "summary-output-row", href: item.url, target: "_blank", rel: "noopener noreferrer" }, ...content)
      : h("button", { type: "button", class: "summary-output-row", onClick: () => openOutputItem(item) }, ...content);
    return h("li", {}, row);
  });
  list.replaceChildren(...nodes);
  $("summary-outputs-empty").hidden = filtered.length > 0;
}

export async function loadOutputs(): Promise<void> {
  try {
    const res = await fetchOutputs();
    cachedOutputs = res.outputs;
    renderOutputs();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
  }
}

export function setupHome(onShowAll: () => void): void {
  try {
    summaryOpen = sessionStorage.getItem(SUMMARY_OPEN_KEY) === "1";
    const savedTab = sessionStorage.getItem(SUMMARY_TAB_KEY);
    if (savedTab === "outputs" || savedTab === "overview") activeSummaryTab = savedTab;
  } catch {
    summaryOpen = false;
  }
  applySummaryState(true);
  applySummaryTab();

  $("summary-toggle").addEventListener("click", () => setSummaryOpen(!summaryOpen));
  $("summary-close").addEventListener("click", closeSummary);
  $("summary-toggle").addEventListener("animationend", () => $("summary-toggle").classList.remove("is-returning"));
  // No refresh button: outputs follow live changes while the card is open
  // (the overview tab re-renders with every overview refresh already).
  followChanges(async () => {
    if (summaryOpen) await loadOutputs();
  });

  $("summary-tab-outputs").addEventListener("click", () => {
    activeSummaryTab = "outputs";
    applySummaryTab();
    try { sessionStorage.setItem(SUMMARY_TAB_KEY, "outputs"); } catch { /* ignore */ }
    void loadOutputs();
  });
  $("summary-tab-overview").addEventListener("click", () => {
    activeSummaryTab = "overview";
    applySummaryTab();
    try { sessionStorage.setItem(SUMMARY_TAB_KEY, "overview"); } catch { /* ignore */ }
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>("#summary-filters .filter-chip")) {
    btn.addEventListener("click", () => {
      outputFilter = (btn.dataset.kind as OutputFilter | undefined) ?? "all";
      for (const peer of document.querySelectorAll<HTMLButtonElement>("#summary-filters .filter-chip")) {
        peer.classList.toggle("is-active", peer === btn);
      }
      renderOutputs();
    });
  }

  const toggle = $("home-tasks-toggle", "button");
  let tasksOpen = false;
  try {
    tasksOpen = sessionStorage.getItem(TASKS_OPEN_KEY) === "1";
  } catch {
    // ignore
  }
  const applyTasks = (): void => {
    toggle.setAttribute("aria-expanded", String(tasksOpen));
    $("home-tasks-body").hidden = !tasksOpen;
    $("home-tasks").classList.toggle("open", tasksOpen);
  };
  toggle.addEventListener("click", () => {
    tasksOpen = !tasksOpen;
    applyTasks();
    try {
      sessionStorage.setItem(TASKS_OPEN_KEY, tasksOpen ? "1" : "0");
    } catch {
      // ignore
    }
  });
  $("home-tasks-all").addEventListener("click", () => {
    closeSummary();
    onShowAll();
  });
  applyTasks();
}

export function renderHome(): void {
  renderDevices();
  renderTaskDigest();
  renderWelcome();
}

/** The empty-conversation greeting, with an "add a device" nudge when none is connected. */
export function renderWelcome(): void {
  // Center-posted system notes (e.g. a device profile build) don't count as a conversation.
  const empty = state.historyLoaded && state.messages.every(message => message.role === "user" && message.source === "system");
  $("welcome").hidden = !empty;
  const hour = new Date().getHours();
  $("welcome-title").textContent = hour < 5 ? "夜深了，还有什么要做的？"
    : hour < 11 ? "早上好，今天想做点什么？"
      : hour < 18 ? "下午好，今天想做点什么？" : "晚上好，今天想做点什么？";
  $("welcome-devices").hidden = !state.overview || state.overview.workers.length > 0;
}

function renderDevices(): void {
  const workers = state.overview?.workers ?? [];
  const online = workers.filter(worker => worker.online).length;
  $("home-devices-meta").textContent = workers.length ? `${online} / ${workers.length} 在线` : "";
  const sorted = [...workers].sort((left, right) =>
    Number(right.online) - Number(left.online) ||
    (left.displayName || left.hostname).localeCompare(right.displayName || right.hostname));
  const rows = sorted.map(worker => h("li", { class: `device-row${worker.online ? " is-online" : ""}` },
    h("span", { class: "presence", "aria-hidden": "true" }),
    h("div", { class: "device-main" },
      h("span", { class: "device-name", text: worker.displayName || worker.hostname }),
      h("span", { class: "device-sub", text: worker.online
        ? "已连接"
        : `上次在线 ${formatTime(worker.lastSeenAt)}` })),
    h("span", { class: `presence-label${worker.online ? " tone-ok" : " tone-muted"}`, text: worker.online ? "在线" : "离线" })));
  const list = $("home-devices");
  list.replaceChildren(...rows);
  if (!rows.length) list.append(h("li", { class: "rail-empty", text: "还没有设备" }));
}

function digestRow(task: OverviewTask): HTMLElement {
  const tone = statusTone(task.status);
  const isOpen = expandedDigest.has(task.taskId);
  const sessions = task.sessions ?? [];
  const expandNode = isOpen
    ? h("div", { class: "digest-expand" },
      sessions.length
        ? h("ul", { class: "digest-sessions" }, sessions.map(session => {
          const chipInfo = sessionChip(session.status);
          return h("li", { class: "digest-session" },
            h("span", { class: "digest-session-target", text: `${session.hostname} · ${friendlyPluginName(session.pluginId)}` }),
            h("code", { class: "path", title: session.harnessSessionRef, text: shortId(session.harnessSessionRef) }),
            chip(chipInfo.label, chipInfo.tone));
        }))
        : h("p", { class: "muted digest-empty", text: "尚未派发到设备会话" }),
      h("div", { class: "digest-actions" },
        h("button", {
          type: "button", class: "small secondary", text: "查看详情 →",
          onClick: () => {
            closeSummary();
            openTaskDetail(task.taskId);
          },
        })))
    : null;

  return h("li", { class: isOpen ? "digest-item is-expanded" : "digest-item" },
    h("button", {
      type: "button", class: "digest-row", "aria-expanded": String(isOpen),
      onClick: () => {
        if (expandedDigest.has(task.taskId)) expandedDigest.delete(task.taskId);
        else expandedDigest.add(task.taskId);
        renderTaskDigest();
      },
    },
      h("span", { class: "digest-caret", "aria-hidden": "true", text: isOpen ? "▾" : "▸" }),
      h("span", { class: `status-dot tone-${tone}`, "aria-hidden": "true" }),
      h("span", { class: "digest-text", text: task.text.replace(/\s+/g, " ") }),
      task.pendingQuestionCount > 0
        ? h("span", { class: "digest-q", text: String(task.pendingQuestionCount), title: "待答问题" })
        : h("span", { class: `digest-status tone-${tone}`, text: statusLabel(task.status) })),
    expandNode);
}

function renderTaskDigest(): void {
  const tasks = (state.overview?.tasks ?? []).filter(task => !task.archived);
  const active = tasks.filter(task => isPinned(task));
  const badge = $("summary-badge");
  if (active.length > 0) {
    badge.textContent = String(active.length);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  const sorted = [...tasks].sort((left, right) =>
    Number(isPinned(right)) - Number(isPinned(left)) || String(right.updatedAt).localeCompare(String(left.updatedAt)));
  $("home-tasks-count").textContent = active.length ? `${active.length} 进行中` : `${tasks.length}`;
  $("home-tasks-count").classList.toggle("is-active", active.length > 0);
  const list = $("home-task-list");
  list.replaceChildren(...sorted.slice(0, TASK_LIMIT).map(digestRow));
  if (!sorted.length) list.append(h("li", { class: "rail-empty", text: "暂无任务" }));
  $("home-tasks-all").hidden = sorted.length === 0;
}

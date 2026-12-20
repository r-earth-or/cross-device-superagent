/* The task list: filterable rows, pinned while in flight, each expanding
   into the device → harness → running session tree of the task. The row
   itself opens the task detail drawer. */

import { arrangeTasks, formatTime, isPinned, sessionChip, STATUS_FILTERS, taskListQuery, watcherLabel } from "./core.js";
import type { ArrangedTask } from "./core.js";
import { $, ApiError, clear, h, showText } from "./dom.js";
import { chip, errorText, statusBadge } from "./feedback.js";
import { fetchTasks } from "./api.js";
import { invalidate } from "./refresh.js";
import { setupSelectMenu } from "./select-menu.js";
import { state } from "./state.js";
import { openTaskDetail } from "./ui.js";
import type { OverviewSession } from "./types.js";

/** Tasks whose session tree is currently expanded in the list. */
const expanded = new Set<string>();
const ARCHIVE_FILTERS = [
  { value: "false", label: "未归档" },
  { value: "true", label: "已归档" },
  { value: "", label: "全部" },
];

export function setupTaskFilters(): void {
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  $("task-search").addEventListener("input", event => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.q = (event.target as HTMLInputElement).value;
      invalidate("tasks");
    }, 250);
  });
  const update = (filter: "status" | "archived", value: string) => {
    state.filters[filter] = value;
    invalidate("tasks");
  };
  setupSelectMenu($("task-status"), "状态筛选", STATUS_FILTERS, state.filters.status, value => update("status", value));
  setupSelectMenu($("task-archived"), "归档筛选", ARCHIVE_FILTERS, state.filters.archived, value => update("archived", value));
  $("task-filters").addEventListener("submit", event => event.preventDefault());
}

/** Monotonic token so a stale response from an earlier filter round never
    overwrites the rows a newer fetch already placed. */
let loadSequence = 0;

export async function loadTasks(): Promise<void> {
  const sequence = ++loadSequence;
  let result;
  try {
    result = await fetchTasks(taskListQuery(state.filters));
  } catch (error) {
    if (sequence !== loadSequence) return;
    if (error instanceof ApiError && error.status === 401) return;
    showText($("tasks-error"), `任务加载失败：${errorText(error)}`);
    return;
  }
  if (sequence !== loadSequence) return;
  state.tasks = result.tasks;
  showText($("tasks-error"), "");
  renderTasks();
}

/* ---------- device → harness → session tree ---------- */

function sessionLeaf(session: OverviewSession): HTMLElement {
  const state = sessionChip(session.status);
  return h("li", { class: "tree-session" },
    h("code", { class: "path", title: session.harnessSessionRef, text: session.harnessSessionRef }),
    chip(state.label, state.tone),
    session.bindingIds && session.bindingIds.length > 1 ? chip(`${session.bindingIds.length} 次绑定`, "tone-muted") : null);
}

function sessionTree(sessions: OverviewSession[]): HTMLElement {
  const byDevice = new Map<string, Map<string, OverviewSession[]>>();
  for (const session of sessions) {
    const deviceKey = `${session.hostname} · ${session.workerId}`;
    let plugins = byDevice.get(deviceKey);
    if (!plugins) byDevice.set(deviceKey, plugins = new Map());
    const list = plugins.get(session.pluginId);
    if (list) list.push(session);
    else plugins.set(session.pluginId, [session]);
  }
  const deviceNodes = [...byDevice.entries()].map(([device, plugins]) => {
    const pluginNodes = [...plugins.entries()].map(([pluginId, rows]) =>
      h("li", { class: "tree-plugin" },
        h("span", { class: "tree-label", text: pluginId }),
        h("ul", {}, rows.map(sessionLeaf))));
    return h("li", { class: "tree-device" },
      h("span", { class: "tree-label", text: device }),
      h("ul", {}, pluginNodes));
  });
  return h("ul", { class: "session-tree" }, deviceNodes);
}

function taskExpandPanel(task: ArrangedTask): HTMLElement {
  const body = task.sessions.length
    ? sessionTree(task.sessions)
    : h("p", { class: "muted task-no-session", text: "尚未派发到设备会话" });
  return h("div", { class: "task-expand" },
    body,
    h("div", { class: "task-expand-actions" },
      h("button", {
        type: "button", class: "small", text: "查看任务详情与时间线 →",
        onClick: (event: Event) => {
          event.stopPropagation();
          openTaskDetail(task.taskId);
        },
      })));
}

/* ---------- rows ---------- */

function taskRow(task: ArrangedTask): HTMLElement {
  const pinned = isPinned(task);
  const chips = [];
  if (task.pendingQuestionCount > 0) chips.push(chip(`${task.pendingQuestionCount} 个待答问题`, "tone-warn"));
  const watcher = watcherLabel(task.watcher);
  if (watcher) {
    const badge = chip(watcher, task.watcher?.state === "failed" ? "tone-bad" : "");
    if (task.watcher?.lastReport) badge.title = task.watcher.lastReport.text;
    chips.push(badge);
  }
  if (task.archived) chips.push(chip("已归档", "tone-muted"));
  if ("root" in task && task.root === false) chips.push(chip("子任务", "tone-muted"));
  if (task.sessions.length) chips.push(chip(`${task.sessions.length} 个会话`));

  const isOpen = expanded.has(task.taskId);
  const toggleExpand = () => {
    if (expanded.has(task.taskId)) expanded.delete(task.taskId);
    else expanded.add(task.taskId);
    renderTasks();
  };
  const head = h("div", { class: "task-head" },
    h("button", {
      type: "button", class: "task-open", "aria-expanded": String(isOpen), onClick: toggleExpand,
    },
      h("div", { class: "task-row" },
        h("span", { class: "tree-caret", "aria-hidden": "true", text: isOpen ? "▾" : "▸" }),
        statusBadge(task.status),
        h("span", { class: "task-text", text: task.text }),
        h("time", { class: "muted", datetime: task.updatedAt, text: formatTime(task.updatedAt) })),
      task.summary ? h("p", { class: "task-summary", text: task.summary }) : null,
      chips.length ? h("div", { class: "chips" }, chips) : null));
  return h("li", { class: `task-item${pinned ? " pinned" : ""}${isOpen ? " is-expanded" : ""}` },
    head,
    isOpen ? taskExpandPanel(task) : null);
}

export function renderTasks(): void {
  const list = $("task-list");
  const tasks = arrangeTasks(state.tasks, state.overview?.tasks ?? []);
  clear(list);
  let pinnedSection = false;
  for (const task of tasks) {
    if (isPinned(task)) pinnedSection = true;
    list.append(taskRow(task));
  }
  list.classList.toggle("has-pinned", pinnedSection);
  $("tasks-empty").hidden = tasks.length > 0;
}

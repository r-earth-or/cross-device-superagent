/* The task detail drawer: status, watcher state and the task flow — the
   timeline of dispatches, bindings, reports and the task-scoped conversation —
   plus inline two-step cancel/archive actions (zero browser dialogs). */

import { buildTimeline, formatTime, shortId, watcherLabel } from "./core.js";
import { $, ApiError, clear, h, showText } from "./dom.js";
import { chip, errorText, statusBadge, toast } from "./feedback.js";
import { fetchTaskDetail, postTaskAction } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { hideSurface, showSurface } from "./motion.js";
import { invalidate } from "./refresh.js";
import { knownTask } from "./stream.js";
import { state } from "./state.js";

const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "planning_failed"]);

let cancelConfirmTaskId: string | null = null;
let cancelConfirmTimer: ReturnType<typeof setTimeout> | undefined;

function resetCancelConfirm(): void {
  clearTimeout(cancelConfirmTimer);
  cancelConfirmTimer = undefined;
  cancelConfirmTaskId = null;
  const btn = $("task-cancel");
  btn.textContent = "取消任务";
  btn.classList.remove("is-confirming");
}

export function openDrawer(taskId: string): void {
  resetCancelConfirm();
  state.drawer = { taskId, task: knownTask(taskId), detail: null };
  showSurface($("scrim"));
  showSurface($("drawer"));
  document.body.classList.add("drawer-open");
  showText($("drawer-error"), "");
  $("drawer-title").textContent = `任务 ${shortId(taskId)}`;
  $("drawer-text").textContent = state.drawer.task?.text ?? "";
  clear($("timeline"));
  invalidate("drawer");
}

export function closeDrawer(): void {
  resetCancelConfirm();
  state.drawer = null;
  hideSurface($("scrim"), { durationMs: 180 });
  hideSurface($("drawer"), {
    durationMs: 200,
    onDone: () => {
      if (!state.drawer) document.body.classList.remove("drawer-open");
    },
  });
}

export async function loadDrawer(): Promise<void> {
  const drawer = state.drawer;
  if (!drawer) return;
  const taskId = drawer.taskId;
  drawer.task = knownTask(taskId) ?? drawer.task;
  try {
    const detail = await fetchTaskDetail(taskId);
    if (state.drawer !== drawer) return;
    showText($("drawer-error"), "");
    drawer.detail = detail;
    renderDrawer();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    if (state.drawer?.taskId !== taskId) return;
    showText($("drawer-error"), `详情加载失败：${errorText(error)}`);
  }
}

function renderDrawer(): void {
  const drawer = state.drawer;
  if (!drawer) return;
  const { taskId, task, detail } = drawer;
  const status = detail?.status ?? task?.status;
  const text = detail?.text ?? task?.text ?? "";
  const summary = detail?.summary ?? task?.summary ?? "";
  $("drawer-text").textContent = text;
  const summaryNode = $("drawer-summary");
  if (summary) {
    summaryNode.replaceChildren(renderMarkdown(summary));
    summaryNode.hidden = false;
  } else {
    summaryNode.replaceChildren();
    summaryNode.hidden = true;
  }
  const chips: (HTMLElement | null)[] = [status ? statusBadge(status) : null, h("span", { class: "muted", text: taskId })];
  const taskWatcher = task && "watcher" in task ? task.watcher : undefined;
  const watcherInfo = detail?.watcher ?? taskWatcher;
  const watcher = watcherLabel(watcherInfo);
  if (watcher) {
    const badge = chip(watcher, watcherInfo?.state === "failed" ? "tone-bad" : "");
    if (watcherInfo?.lastReport) badge.title = watcherInfo.lastReport.text;
    chips.push(badge);
  }
  if (task?.archived) chips.push(chip("已归档", "tone-muted"));
  if (task && "root" in task && task.root === false) chips.push(chip("子任务", "tone-muted"));
  const updatedAt = detail?.updatedAt ?? task?.updatedAt;
  if (updatedAt) chips.push(chip(`更新于 ${formatTime(updatedAt)}`));
  $("drawer-chips").replaceChildren(...chips.filter((node): node is HTMLElement => node !== null));

  const hideCancel = !!status && FINISHED.has(status);
  $("task-cancel").hidden = hideCancel;
  if (hideCancel || cancelConfirmTaskId !== taskId) resetCancelConfirm();
  $("task-archive").hidden = task?.archived === true;
  $("task-unarchive").hidden = task?.archived !== true;

  const questions = (detail?.questions ?? []).filter(question => !question.replyPending);
  const events = buildTimeline(detail);
  const timeline = $("timeline");
  timeline.replaceChildren(...events.map(event => h("li", { class: `event kind-${event.kind}` },
    h("div", { class: "message-meta" },
      h("span", { class: "who", text: event.title }),
      event.taskId && event.taskId !== taskId ? chip(`子任务 ${shortId(event.taskId)}`, "tone-muted") : null,
      h("time", { class: "muted", datetime: event.at, text: formatTime(event.at) })),
    event.body ? h("div", { class: "message-text md-content" }, renderMarkdown(event.body)) : null)));
  if (questions.length) {
    timeline.append(...questions.map(question => {
      const optionsPreview = question.options?.length
        ? h("div", { class: "question-options-preview" },
          ...question.options.map(option => {
            const c = chip(option.label, "tone-muted");
            if (option.description) c.title = option.description;
            return c;
          }))
        : null;
      return h("li", { class: "event kind-question" },
        h("div", { class: "message-meta" },
          chip("待答问题", "tone-warn"),
          question.multiSelect ? chip("可多选", "tone-muted") : null),
        h("div", { class: "message-text", text: question.text }),
        optionsPreview);
    }));
  }
  showText($("timeline-note"), events.length || questions.length ? "" : "暂无记录。");
}

export async function taskAction(action: "cancel" | "archive" | "unarchive"): Promise<void> {
  const drawer = state.drawer;
  if (!drawer) return;
  if (action === "cancel") {
    if (cancelConfirmTaskId !== drawer.taskId) {
      cancelConfirmTaskId = drawer.taskId;
      const btn = $("task-cancel");
      btn.textContent = "再次点击确认取消";
      btn.classList.add("is-confirming");
      clearTimeout(cancelConfirmTimer);
      cancelConfirmTimer = setTimeout(() => resetCancelConfirm(), 4000);
      return;
    }
    resetCancelConfirm();
  }
  showText($("drawer-error"), "");
  try {
    await postTaskAction(drawer.taskId, action);
    toast({ cancel: "已请求取消", archive: "已归档", unarchive: "已取消归档" }[action]);
    if (drawer.task && action !== "cancel") drawer.task = { ...drawer.task, archived: action === "archive" };
    invalidate();
  } catch (error) {
    showText($("drawer-error"), errorText(error));
  }
}

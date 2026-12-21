/* The main view: the single global main conversation plus every pending
   question card. Free text always goes to the main router (a taskId selection
   is only a target hint); a reply on a question card goes straight to the
   task's watcher via POST /console/messages with a questionId. */

import {
  formatQuestionAnswer, formatTime, isSendShortcut, lastSequence, mergeHistory, messageBody, senderLabel, shortId,
  visibleQuestions,
} from "./core.js";
import { $, ApiError, h, showText } from "./dom.js";
import { chip, errorText, toast } from "./feedback.js";
import { fetchHistory, fetchOverview, postInterruptAgent, postMessage } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { clearAttachments, readyAttachmentIds, renderMessageAttachments, uploadsInFlight } from "./attachments.js";
import { syncPreviewDevices } from "./preview.js";
import { invalidate } from "./refresh.js";
import { renderTasks } from "./tasks.js";
import { renderHome, renderWelcome } from "./home.js";
import { openTaskDetail } from "./ui.js";
import { state } from "./state.js";
import type { ConsoleAssistantDraft, HistoryMessage, Question } from "./types.js";

const messageNodes = new Map<number, HTMLElement>();
let thinkingTaskId: string | null = null;
let assistantDraft: ConsoleAssistantDraft | null = null;
let draftNode: HTMLElement | undefined;

interface ActiveActivity {
  label: string;
  detail: string;
  taskId: string | null;
}

function activeActivity(): ActiveActivity | null {
  if (state.sendingMessage || state.overview?.agent.busy) {
    if (draftNode?.isConnected) return null;
    return { label: "思考中", detail: "正在思考…", taskId: null };
  }
  const tasks = (state.overview?.tasks ?? []).filter(task => !task.archived);
  const byUpdated = [...tasks].sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  const busyWatcher = byUpdated.find(task => task.watcher?.busy);
  if (busyWatcher) {
    return {
      label: "协调中",
      detail: `正在处理任务：${taskTitle(busyWatcher.taskId)}`,
      taskId: busyWatcher.taskId,
    };
  }
  for (const task of byUpdated) {
    const activeSession = task.sessions.find(session => session.status === "claimed" || session.status === "started");
    if (activeSession) {
      return {
        label: "执行中",
        detail: `${activeSession.hostname} 正在执行：${taskTitle(task.taskId)}`,
        taskId: task.taskId,
      };
    }
  }
  const pendingReply = (state.overview?.questions ?? []).find(
    question => question.replyPending || answeredQuestionIds.has(question.id),
  );
  if (pendingReply) {
    return {
      label: "处理中",
      detail: `答复处理中：${taskTitle(pendingReply.taskId)}`,
      taskId: pendingReply.taskId,
    };
  }
  return null;
}

export function setupThinking(): void {
  $("thinking-link").addEventListener("click", () => {
    if (thinkingTaskId) openTaskDetail(thinkingTaskId);
  });
  const stopBtn = $("composer-stop", "button");
  stopBtn.addEventListener("click", () => {
    void (async () => {
      stopBtn.disabled = true;
      try {
        const res = await postInterruptAgent();
        if (res.interrupted) {
          toast("已打断当前思考");
        }
        invalidate("overview", "history");
      } catch (error) {
        toast(`打断失败：${errorText(error)}`);
      } finally {
        stopBtn.disabled = false;
      }
    })();
  });
}

export function renderThinking(): void {
  const activity = activeActivity();
  const agent = state.overview?.agent;
  const badge = $("agent-state");
  if (agent && (!agent.ready || agent.unavailableReason)) {
    badge.textContent = agent.ready ? "模型调用失败" : "Agent 暂不可用";
    badge.title = agent.unavailableReason ?? "";
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  $("composer-stop").hidden = !Boolean(state.overview?.agent.busy);

  const indicator = $("thinking-indicator");
  const wasHidden = indicator.hidden;
  thinkingTaskId = activity?.taskId ?? null;
  if (!activity) {
    indicator.hidden = true;
    $("thinking-text").textContent = "";
    $("thinking-link").hidden = true;
    return;
  }
  const history = $("history");
  const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  $("thinking-text").textContent = activity.detail;
  $("thinking-link").hidden = !activity.taskId;
  indicator.hidden = false;
  if (wasHidden && nearBottom) history.scrollTop = history.scrollHeight;
}

/* ---------- overview (agent state, questions, composer targets) ---------- */

export async function loadOverview(): Promise<void> {
  try {
    state.overview = await fetchOverview();
    const activeIds = new Set(state.overview.questions.map(question => question.id));
    for (const id of answeredQuestionIds) {
      if (!activeIds.has(id)) answeredQuestionIds.delete(id);
    }
    state.sendingMessage = false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    showText($("composer-error"), `概览加载失败：${errorText(error)}`);
    return;
  }
  renderAgentState();
  renderQuestions();
  syncPreviewDevices();
  // Overview rows join into the task list (watcher state, sessions, pending
  // question counts), so a fresh overview re-renders the list too.
  renderTasks();
  renderHome();
  if (state.historyLoaded) renderMessages();
}

function renderAgentState(): void {
  renderThinking();
  if (!state.overview?.agent) return;
  const questions = visibleQuestions(state.overview.questions, answeredQuestionIds).length;
  const count = $("question-count");
  count.textContent = String(questions);
  count.hidden = questions === 0;
}

/* ---------- main conversation ---------- */

export async function loadHistory(): Promise<void> {
  try {
    if (!state.historyLoaded) {
      const page = await fetchHistory("");
      state.messages = mergeHistory(state.messages, page.messages);
      state.hasOlder = page.hasMore;
      state.historyLoaded = true;
    } else {
      // after= returns the oldest missing page first; drain until caught up.
      let cursor = lastSequence(state.messages);
      for (;;) {
        const page = await fetchHistory(`&after=${cursor}`);
        state.messages = mergeHistory(state.messages, page.messages);
        const next = lastSequence(page.messages);
        if (!page.hasMore || next <= cursor) break;
        cursor = next;
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    showText($("composer-error"), `历史加载失败：${errorText(error)}`);
    return;
  }
  renderMessages();
}

export async function loadOlder(): Promise<void> {
  const oldest = state.messages[0];
  if (!oldest || state.loadingOlder) return;
  state.loadingOlder = true;
  const history = $("history");
  const previousHeight = history.scrollHeight;
  try {
    const page = await fetchHistory(`&before=${oldest.sequence}`);
    state.messages = mergeHistory(state.messages, page.messages);
    state.hasOlder = page.hasMore;
    renderMessages({ keepBottom: false });
    history.scrollTop += history.scrollHeight - previousHeight;
  } catch (error) {
    showText($("composer-error"), `加载更早消息失败：${errorText(error)}`);
  } finally {
    state.loadingOlder = false;
  }
}

/** A request the center posted on its own (e.g. a device profile build): a quiet, collapsible notice. */
function systemNode(message: HistoryMessage): HTMLElement {
  const [first = "", ...rest] = message.text.split("\n");
  const headline = first.replace(/^【系统】/, "").trim();
  return h("li", { class: "message role-system", "data-sequence": message.sequence },
    h("details", { class: "system-note" },
      h("summary", {},
        h("span", { class: "system-dot", "aria-hidden": "true" }),
        h("span", { class: "system-text", text: headline }),
        h("time", { class: "muted", datetime: message.createdAt, text: formatTime(message.createdAt) })),
      rest.length ? h("div", { class: "message-text system-body", text: rest.join("\n") }) : null));
}

function messageNode(message: HistoryMessage): HTMLElement {
  if (message.role === "user" && message.source === "system") return systemNode(message);
  const who = senderLabel(message.role, message.source);
  const kind = message.kind === "question" ? "提问" : message.kind === "answer" ? "答复" : null;
  const bodyNode = message.role === "assistant"
    ? h("div", { class: "message-text md-content" }, renderMarkdown(message.text))
    : message.text.trim() ? h("div", { class: "message-text", text: message.text }) : null;
  return h("li", { class: `message role-${message.role} kind-${message.kind}`, "data-sequence": message.sequence },
    h("div", { class: "message-meta" },
      h("span", { class: "who", text: who }),
      kind ? chip(kind, message.kind === "question" ? "tone-warn" : "") : null,
      // Main-stream entries normally have taskId null; older databases can
      // still carry task-scoped rows, which keep their jump link.
      message.taskId ? h("button", { type: "button", class: "link task-link", text: taskTitle(message.taskId),
        onClick: () => openTaskDetail(message.taskId as string) }) : null,
      h("time", { class: "muted", datetime: message.createdAt, text: formatTime(message.createdAt) })),
    // Codex-style: the attachment preview block sits above the text message.
    renderMessageAttachments(message.attachments),
    bodyNode);
}

export function renderMessages({ keepBottom = true }: { keepBottom?: boolean } = {}): void {
  const history = $("history");
  const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  const nodes = state.messages.map(message => {
    let node = messageNodes.get(message.sequence);
    const title = message.taskId ? taskTitle(message.taskId) : "";
    // Rebuild only when the entry changed or its task label became known.
    if (!node || node.dataset.id !== message.id || node.dataset.title !== title) {
      node = messageNode(message);
      node.dataset.id = message.id;
      node.dataset.title = title;
      messageNodes.set(message.sequence, node);
    }
    return node;
  });
  $("messages").replaceChildren(...nodes);
  renderAssistantDraft();
  $("load-older").hidden = !state.hasOlder;
  renderWelcome();
  if (keepBottom && (atBottom || !history.dataset.scrolled)) {
    history.scrollTop = history.scrollHeight;
    if (nodes.length) history.dataset.scrolled = "1";
  }
}

function renderAssistantDraft(): void {
  if (!assistantDraft || state.messages.some(message => message.id === assistantDraft?.id)) {
    draftNode?.remove();
    draftNode = undefined;
    return;
  }
  draftNode ??= h("li", { class: "message role-assistant", "aria-busy": "true", "data-assistant-draft": "" },
    h("div", { class: "message-meta" }, h("span", { class: "who", text: "助手" })),
    h("div", { class: "message-text" }));
  draftNode.lastElementChild!.textContent = assistantDraft.text;
  if (!draftNode.isConnected) $("messages").append(draftNode);
}

export function setAssistantDraft(draft: ConsoleAssistantDraft | null): void {
  const history = $("history");
  const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  assistantDraft = draft;
  renderAssistantDraft();
  renderThinking();
  if (atBottom) history.scrollTop = history.scrollHeight;
}

/* ---------- composer ---------- */

/** Short human label for a task a message or question belongs to. */
export function taskTitle(taskId: string | null | undefined): string {
  if (!taskId) return "";
  const task = state.overview?.tasks.find(item => item.taskId === taskId) ??
    state.tasks.find(item => item.taskId === taskId);
  if (!task) return `任务 ${shortId(taskId)}`;
  const text = task.text.replace(/\s+/g, " ");
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/** The task row the drawer falls back on while its detail loads. */
export function knownTask(taskId: string) {
  return state.tasks.find(item => item.taskId === taskId) ??
    state.overview?.tasks.find(item => item.taskId === taskId) ?? null;
}

export async function sendMessage(event: Event): Promise<void> {
  event.preventDefault();
  const textarea = $("composer-text", "textarea");
  const text = textarea.value;
  if (uploadsInFlight()) {
    showText($("composer-error"), "附件还在上传，请稍候再发送");
    return;
  }
  const attachments = readyAttachmentIds();
  if (!text.trim() && !attachments.length) return;
  const pending = state.pendingSend;
  const reuse = pending !== null && pending.text === text && pending.attachments.join() === attachments.join();
  const requestId = reuse && pending ? pending.requestId : crypto.randomUUID();
  state.pendingSend = { requestId, text, attachments };
  const button = $("composer-send", "button");
  button.disabled = true;
  state.sendingMessage = true;
  renderThinking();
  showText($("composer-error"), "");
  try {
    await postMessage(messageBody({ requestId, text, attachments }));
    state.pendingSend = null;
    clearAttachments();
    textarea.value = "";
    textarea.style.height = "";
    invalidate("history", "overview", "tasks");
  } catch (error) {
    state.sendingMessage = false;
    renderThinking();
    // Network failure keeps the requestId so a retry is deduplicated server-side.
    if (!(error instanceof ApiError) || error.status !== 0) state.pendingSend = null;
    showText($("composer-error"), `未发送，草稿已保留：${errorText(error)}`);
  } finally {
    button.disabled = false;
  }
}

/* ---------- pending question cards ---------- */

interface Card {
  node: HTMLElement;
  status: HTMLElement;
  button: HTMLButtonElement;
  textarea: HTMLTextAreaElement;
  optionButtons: HTMLButtonElement[];
  optionsKey: string;
}

const questionCards = new Map<string, Card>();
/** Question IDs already answered in this tab, hidden immediately until overview catches up. */
const answeredQuestionIds = new Set<string>();

function questionOptionsKey(question: Question): string {
  return JSON.stringify({ o: question.options ?? null, m: Boolean(question.multiSelect) });
}

function questionCard(question: Question): Card {
  const options = question.options ?? [];
  const hasOptions = options.length > 0;
  const multi = hasOptions && question.multiSelect === true;
  const detailed = hasOptions && options.some(option => Boolean(option.description) || option.label.length > 24);
  const placeholder = multi
    ? "补充说明，或直接输入自定义答复…"
    : hasOptions
      ? "或输入其他答复 / 补充说明…"
      : "输入答复…";
  const textarea = h("textarea", { rows: 2, placeholder, "aria-label": "答复" });
  const error = h("p", { class: "error", hidden: true });
  const button = h("button", { type: "submit", text: "答复" });
  const status = h("span", { class: "muted" });
  const form = h("form", { class: "composer compact" }, textarea, button);
  const optionButtons: HTMLButtonElement[] = [];
  const selectedLabels = new Set<string>();
  let currentReplyPending = question.replyPending;
  let sending = false;
  let requestId: string | null = null;
  let lastText = "";

  const setControlsDisabled = (disabled: boolean): void => {
    textarea.disabled = disabled;
    button.disabled = disabled;
    for (const optionBtn of optionButtons) optionBtn.disabled = disabled;
  };

  const syncMultiSelectUi = (): void => {
    if (!multi) return;
    button.textContent = selectedLabels.size ? `答复 (${selectedLabels.size})` : "答复";
  };

  const submitAnswer = async (text: string): Promise<void> => {
    if (sending || !text.trim()) return;
    // The requestId survives a network failure so the retried answer is
    // deduplicated server-side; a server answer or a text change resets it.
    if (!requestId || text !== lastText) requestId = crypto.randomUUID();
    lastText = text;
    sending = true;
    setControlsDisabled(true);
    showText(error, "");
    let submitted = false;
    try {
      await postMessage(messageBody({ requestId, text, target: question.taskId, questionId: question.id }));
      submitted = true;
      answeredQuestionIds.add(question.id);
      textarea.value = "";
      selectedLabels.clear();
      syncMultiSelectUi();
      requestId = null;
      renderQuestions();
      renderAgentState();
      renderThinking();
      toast("答复已发送");
      invalidate("overview", "history", "tasks", "drawer");
    } catch (failure) {
      if (!(failure instanceof ApiError) || failure.status !== 0) requestId = null;
      showText(error, errorText(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        invalidate("overview", "history", "tasks", "drawer");
      }
    } finally {
      sending = false;
      if (!submitted) setControlsDisabled(currentReplyPending);
    }
  };

  let optionsNode: HTMLElement | null = null;
  if (hasOptions) {
    const cls = `question-options${detailed ? " is-detailed" : ""}${multi ? " is-multi" : ""}`;
    optionsNode = h("div", { class: cls, role: "group", "aria-label": "可选答复" });
    options.forEach((option, index) => {
      const mark = h("span", { class: "question-option-mark", "aria-hidden": "true", text: multi ? "" : String(index + 1) });
      const label = h("span", { class: "question-option-label", text: option.label });
      const body = h("span", { class: "question-option-body" }, label,
        option.description ? h("span", { class: "question-option-desc", text: option.description }) : null);
      const optionBtn = h("button", {
        type: "button",
        class: "question-option",
        ...(multi ? { "aria-pressed": "false" } : {}),
      }, mark, body);
      optionBtn.addEventListener("click", () => {
        if (multi) {
          if (selectedLabels.has(option.label)) {
            selectedLabels.delete(option.label);
            optionBtn.classList.remove("is-selected");
            optionBtn.setAttribute("aria-pressed", "false");
          } else {
            selectedLabels.add(option.label);
            optionBtn.classList.add("is-selected");
            optionBtn.setAttribute("aria-pressed", "true");
          }
          syncMultiSelectUi();
          return;
        }
        void submitAnswer(formatQuestionAnswer([option.label], textarea.value));
      });
      optionButtons.push(optionBtn);
      optionsNode!.append(optionBtn);
    });
  }

  textarea.addEventListener("keydown", event => {
    let shortcut: "enter" | "ctrl-enter" = "ctrl-enter";
    try {
      if (localStorage.getItem("superagent.sendShortcut") === "enter") shortcut = "enter";
    } catch { /* Storage is optional. */ }
    if (isSendShortcut(event, shortcut)) {
      event.preventDefault();
      if (!event.repeat) form.requestSubmit();
    }
  });

  form.addEventListener("submit", event => {
    event.preventDefault();
    const text = multi
      ? formatQuestionAnswer(options.filter(option => selectedLabels.has(option.label)).map(option => option.label), textarea.value)
      : textarea.value;
    void submitAnswer(text);
  });

  const node = h("article", { class: "question-card" },
    h("header", { class: "message-meta" },
      chip("待答问题", "tone-warn"),
      multi ? chip("可多选", "tone-muted") : null,
      h("button", { type: "button", class: "link task-link", text: taskTitle(question.taskId),
        onClick: () => openTaskDetail(question.taskId) }),
      status),
    h("p", { class: "message-text", text: question.text }),
    optionsNode,
    form, error);
  const card: Card = {
    node, status, button, textarea, optionButtons,
    optionsKey: questionOptionsKey(question),
  };
  Object.defineProperty(card, "_syncPending", {
    value: (replyPending: boolean) => {
      currentReplyPending = replyPending;
      if (!sending) setControlsDisabled(replyPending);
    },
  });
  return card;
}

export function renderQuestions(): void {
  const container = $("question-cards");
  const questions = visibleQuestions(state.overview?.questions ?? [], answeredQuestionIds);
  const live = new Set(questions.map(question => question.id));
  for (const id of questionCards.keys()) if (!live.has(id)) questionCards.delete(id);
  const nodes = questions.map(question => {
    const key = questionOptionsKey(question);
    let card = questionCards.get(question.id);
    if (!card || card.optionsKey !== key) {
      card = questionCard(question);
      questionCards.set(question.id, card);
    }
    card.status.textContent = question.replyPending ? "答复处理中…" : "";
    const syncPending = (card as Card & { _syncPending?: (replyPending: boolean) => void })._syncPending;
    if (syncPending) {
      syncPending(question.replyPending);
    } else {
      card.textarea.disabled = question.replyPending;
      card.button.disabled = question.replyPending;
      for (const optionBtn of card.optionButtons) optionBtn.disabled = question.replyPending;
    }
    return card.node;
  });
  container.replaceChildren(...nodes);
  container.hidden = nodes.length === 0;
}

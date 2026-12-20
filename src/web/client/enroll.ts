/* "新建设备" dialog: device name + three consent switches, then a one-time
   install command shown in place, with an expiry countdown and a live
   "waiting for the device" status that flips once the new worker registers. */

import { countdown } from "./core.js";
import { $, ApiError, showText } from "./dom.js";
import { errorText, toast } from "./feedback.js";
import { fetchCatalog, postEnrollDevice } from "./api.js";
import { closeDialogAnimated, closeOnBackdrop } from "./motion.js";
import { invalidate } from "./refresh.js";
import type { EnrollResponse } from "./types.js";

let current: EnrollResponse | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;
let poller: ReturnType<typeof setInterval> | undefined;

function dialog(): HTMLDialogElement {
  return $("enroll-dialog", "dialog");
}

function stopTimers(): void {
  clearInterval(ticker);
  clearInterval(poller);
  ticker = undefined;
  poller = undefined;
}

function showForm(): void {
  stopTimers();
  current = null;
  $("enroll-form").hidden = false;
  $("enroll-result").hidden = true;
  showText($("enroll-error"), "");
  $("enroll-submit", "button").disabled = false;
  setTimeout(() => $("enroll-name", "input").focus(), 0);
}

function setStatus(text: string, tone: "wait" | "ok" | "bad"): void {
  const status = $("enroll-status");
  status.dataset.tone = tone;
  $("enroll-status-text").textContent = text;
}

function releaseNote(release: EnrollResponse["release"]): string {
  return release ? `Worker ${release.version}，设备需安装 Node.js 24+。` : "中心尚未构建 Worker 安装包，请先在中心运行 npm run build:worker。";
}

function showResult(result: EnrollResponse): void {
  current = result;
  $("enroll-form").hidden = true;
  $("enroll-result").hidden = false;
  $("enroll-device-label").textContent = result.deviceName;
  $("enroll-command").textContent = result.command;
  $("enroll-win-command").textContent = result.windowsCommand ?? "";
  $("enroll-release").textContent = releaseNote(result.release);
  $("enroll-prompt").textContent = result.agentPrompt;
  $("enroll-copy").textContent = "复制";
  $("enroll-copy-win").textContent = "复制";
  $("enroll-copy-prompt").textContent = "复制";
  setMode("command");
  setStatus("等待设备连接…", "wait");
  const tick = () => {
    const left = countdown(result.expiresAt);
    $("enroll-expiry").textContent = left;
    if (Date.parse(result.expiresAt) <= Date.now() && $("enroll-status").dataset.tone === "wait") {
      setStatus("安装命令已过期，请重新生成。", "bad");
      clearInterval(ticker);
    }
  };
  tick();
  ticker = setInterval(tick, 1000);
  poller = setInterval(() => void checkOnline(result), 3000);
}

async function checkOnline(result: EnrollResponse): Promise<void> {
  if (current !== result) return;
  try {
    const catalog = await fetchCatalog();
    const device = catalog.devices.find(entry => entry.workerId === result.workerId);
    if (current !== result || !device?.online) return;
    clearInterval(poller);
    clearInterval(ticker);
    const profileNote = result.options.allowProfile ? "，正在为它生成项目摘要" : "";
    setStatus(`「${result.deviceName}」已上线${profileNote}。`, "ok");
    invalidate("catalog", "overview");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) stopTimers();
  }
}

async function submit(event: Event): Promise<void> {
  event.preventDefault();
  const name = $("enroll-name", "input").value.trim();
  if (!name) {
    showText($("enroll-error"), "请填写设备名称。");
    return;
  }
  const button = $("enroll-submit", "button");
  button.disabled = true;
  showText($("enroll-error"), "");
  try {
    const result = await postEnrollDevice({
      deviceName: name,
      autoPlugins: $("enroll-auto", "input").checked,
      allowProfile: $("enroll-profile", "input").checked,
      allowBrief: $("enroll-brief", "input").checked,
    });
    showResult(result);
  } catch (error) {
    showText($("enroll-error"), `生成失败：${errorText(error)}`);
  } finally {
    button.disabled = false;
  }
}

function setMode(mode: "command" | "agent"): void {
  $("enroll-mode-command").setAttribute("aria-selected", String(mode === "command"));
  $("enroll-mode-agent").setAttribute("aria-selected", String(mode === "agent"));
  $("enroll-command-panel").hidden = mode !== "command";
  $("enroll-agent-panel").hidden = mode !== "agent";
}

async function copyText(kind: "command" | "win-command" | "prompt"): Promise<void> {
  if (!current) return;
  const button = $(kind === "command" ? "enroll-copy" : kind === "win-command" ? "enroll-copy-win" : "enroll-copy-prompt");
  const source = $(kind === "command" ? "enroll-command" : kind === "win-command" ? "enroll-win-command" : "enroll-prompt");
  const text = kind === "command" ? current.command : kind === "win-command" ? (current.windowsCommand ?? "") : current.agentPrompt;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
  } catch {
    // Clipboard API needs a secure context; fall back to selecting the text.
    const range = document.createRange();
    range.selectNodeContents(source);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    toast("请按 Ctrl/⌘ + C 复制");
  }
}

export function openEnrollDialog(): void {
  const node = dialog();
  node.classList.remove("is-closing");
  $("enroll-form", "form").reset();
  $("enroll-auto-warn").hidden = true;
  showForm();
  if (!node.open) node.showModal();
}

function closeDialog(): void {
  stopTimers();
  current = null;
  closeDialogAnimated(dialog(), { durationMs: 180 });
}

export function setupEnroll(): void {
  $("enroll-form").addEventListener("submit", event => void submit(event));
  $("enroll-auto").addEventListener("change", () => {
    $("enroll-auto-warn").hidden = $("enroll-auto", "input").checked;
  });
  $("enroll-copy").addEventListener("click", () => void copyText("command"));
  $("enroll-copy-win").addEventListener("click", () => void copyText("win-command"));
  $("enroll-copy-prompt").addEventListener("click", () => void copyText("prompt"));
  $("enroll-mode-command").addEventListener("click", () => setMode("command"));
  $("enroll-mode-agent").addEventListener("click", () => setMode("agent"));
  $("enroll-again").addEventListener("click", showForm);
  $("enroll-done").addEventListener("click", closeDialog);
  $("enroll-cancel").addEventListener("click", closeDialog);
  $("enroll-close").addEventListener("click", closeDialog);
  // Esc closes the native dialog; intercept cancel to animate smoothly.
  dialog().addEventListener("cancel", event => {
    event.preventDefault();
    closeDialog();
  });
  dialog().addEventListener("close", () => {
    stopTimers();
    current = null;
  });
  // Once the one-time install command is shown, a stray click must not lose it.
  closeOnBackdrop(dialog(), closeDialog, () => $("enroll-result").hidden === true);
}

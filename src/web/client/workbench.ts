/* Web workbench entry point. Data flows from /console/* JSON endpoints;
   the /console/events WebSocket carries updates and the current reply draft.
   Assistant messages & docs are rendered via safe DOM
   Markdown/Mermaid builders without innerHTML. */

import { $ } from "./dom.js";
import { createEvents } from "./events.js";
import { invalidate, registerLoader } from "./refresh.js";
import { loadCatalog, setupDeviceSettings, setupSessionTools } from "./catalog.js";
import { closeDrawer, loadDrawer, openDrawer, taskAction } from "./drawer.js";
import { openPreview, setupPreview } from "./preview.js";
import { changePassword, loadDreamSettings, loadModelSettings, logout, setupDreamSettings, setupModelSettings } from "./settings.js";
import { state, type View } from "./state.js";
import { loadHistory, loadOlder, loadOverview, sendMessage, setAssistantDraft, setupThinking } from "./stream.js";
import { hasAttachments, setupAttachments } from "./attachments.js";
import { loadTasks, setupTaskFilters } from "./tasks.js";
import { registerPreviewOpener, registerTaskOpener } from "./ui.js";
import { closeSummary, isSummaryOpen, setupHome } from "./home.js";
import { openEnrollDialog, setupEnroll } from "./enroll.js";
import { isSendShortcut, PRODUCT_NAME, type SendShortcut } from "./core.js";

let lastSettingsView: "settings" | "devices" = "settings";

function showView(view: View): void {
  state.view = view;
  // Devices live inside Settings: the 设置 tab stays selected on both sub-pages.
  const tabView = view === "devices" ? "settings" : view;
  for (const tab of document.querySelectorAll<HTMLElement>(".tab")) {
    tab.setAttribute("aria-selected", String(tab.dataset.view === tabView));
  }
  for (const item of document.querySelectorAll<HTMLElement>(".settings-nav-item")) {
    const current = item.dataset.subview === view;
    item.classList.toggle("is-active", current);
    if (current) item.setAttribute("aria-current", "page"); else item.removeAttribute("aria-current");
  }
  if (view === "settings" || view === "devices") lastSettingsView = view;
  for (const section of document.querySelectorAll<HTMLElement>(".view")) section.hidden = section.id !== `view-${view}`;
  if (view === "devices" && !state.catalog) invalidate("catalog");
  if (view === "settings") {
    void loadDreamSettings();
    void loadModelSettings();
  }
  if (view === "dialogue") {
    const history = $("history");
    history.scrollTop = history.scrollHeight;
  }
  try {
    sessionStorage.setItem("superagent.view", view);
  } catch {
    // Storage may be unavailable (private mode).
  }
}

const THEME_KEY = "superagent.theme";
const SEND_SHORTCUT_KEY = "superagent.sendShortcut";

type ThemeChoice = "system" | "light" | "dark";

/** Manual light/dark override on top of the system preference (Settings → 外观). */
function setupTheme(): void {
  const root = document.documentElement;
  let choice: ThemeChoice = "system";
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") choice = stored;
  } catch {
    // Storage may be unavailable (private mode).
  }
  const apply = (): void => {
    if (choice === "system") delete root.dataset.theme;
    else root.dataset.theme = choice;
    for (const button of document.querySelectorAll<HTMLElement>("#theme-options [data-theme-choice]")) {
      button.setAttribute("aria-checked", String(button.dataset.themeChoice === choice));
    }
  };
  for (const button of document.querySelectorAll<HTMLElement>("#theme-options [data-theme-choice]")) {
    button.addEventListener("click", () => {
      choice = (button.dataset.themeChoice as ThemeChoice | undefined) ?? "system";
      apply();
      try {
        if (choice === "system") localStorage.removeItem(THEME_KEY);
        else localStorage.setItem(THEME_KEY, choice);
      } catch {
        // ignore
      }
    });
  }
  apply();
}

function setupSendShortcut(...composers: HTMLTextAreaElement[]): void {
  let shortcut: SendShortcut = "ctrl-enter";
  try {
    if (localStorage.getItem(SEND_SHORTCUT_KEY) === "enter") shortcut = "enter";
  } catch { /* Storage is optional. */ }
  const buttons = document.querySelectorAll<HTMLButtonElement>("#send-options [data-send-shortcut]");
  const render = (): void => {
    $("composer-shortcut-hint").textContent = shortcut === "enter" ? "Enter 发送 · Shift + Enter 换行" : "Ctrl + Enter 发送";
    for (const button of buttons) button.setAttribute("aria-checked", String(button.dataset.sendShortcut === shortcut));
  };
  for (const button of buttons) {
    button.addEventListener("click", () => {
      shortcut = button.dataset.sendShortcut === "enter" ? "enter" : "ctrl-enter";
      try { localStorage.setItem(SEND_SHORTCUT_KEY, shortcut); } catch { /* Storage is optional. */ }
      render();
    });
  }
  for (const composer of composers) {
    composer.addEventListener("keydown", event => {
      if (!isSendShortcut(event, shortcut)) return;
      event.preventDefault();
      if (!event.repeat) composer.form?.requestSubmit();
    });
  }
  render();
}

function hasUnsentInput(): boolean {
  if ($("composer-text", "textarea").value.trim().length > 0 || hasAttachments()) return true;
  for (const field of document.querySelectorAll<HTMLTextAreaElement>("#question-cards textarea")) {
    if (field.value.trim().length > 0) return true;
  }
  return false;
}

const VIEWS: readonly View[] = ["dialogue", "tasks", "devices", "settings"];

function init(): void {
  registerLoader("overview", loadOverview);
  registerLoader("tasks", loadTasks);
  registerLoader("history", loadHistory);
  registerLoader("catalog", loadCatalog);
  registerLoader("drawer", loadDrawer);
  registerTaskOpener(openDrawer);
  registerPreviewOpener(openPreview);

  const events = createEvents(setAssistantDraft);

  for (const tab of document.querySelectorAll<HTMLElement>(".tab")) {
    tab.addEventListener("click", () => {
      const target = tab.dataset.view as View;
      // Re-entering Settings returns to the sub-page the user last had open.
      showView(target === "settings" && state.view !== "settings" && state.view !== "devices" ? lastSettingsView : target);
    });
  }
  for (const item of document.querySelectorAll<HTMLElement>(".settings-nav-item")) {
    item.addEventListener("click", () => showView(item.dataset.subview as View));
  }
  setupTaskFilters();
  setupHome(() => showView("tasks"));
  setupPreview(() => showView("dialogue"));
  setupTheme();
  setupThinking();
  setupEnroll();
  setupSessionTools();
  setupDreamSettings();
  setupModelSettings();
  setupDeviceSettings();
  for (const node of document.querySelectorAll<HTMLElement>("[data-product-name]")) node.textContent = PRODUCT_NAME;
  const addDevice = (): void => openEnrollDialog();
  $("device-add").addEventListener("click", addDevice);
  $("welcome-add-device").addEventListener("click", addDevice);
  for (const button of document.querySelectorAll<HTMLButtonElement>("#welcome-suggestions [data-prompt]")) {
    button.addEventListener("click", () => {
      const field = $("composer-text", "textarea");
      field.value = button.dataset.prompt ?? "";
      field.dispatchEvent(new Event("input"));
      field.focus();
    });
  }
  const composerText = $("composer-text", "textarea");
  const grow = (): void => {
    composerText.style.height = "auto";
    composerText.style.height = `${Math.min(composerText.scrollHeight, 200)}px`;
  };
  composerText.addEventListener("input", grow);
  $("composer").addEventListener("submit", event => void sendMessage(event));
  setupSendShortcut(composerText, $("excerpt-append-text", "textarea"));
  setupAttachments();
  $("load-older").addEventListener("click", () => void loadOlder());
  $("drawer-close").addEventListener("click", closeDrawer);
  $("scrim").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    // Dialogs handle their own Esc.
    if (document.querySelector("dialog[open]")) return;
    if (isSummaryOpen()) closeSummary();
    else if (state.drawer) closeDrawer();
  });
  $("task-cancel").addEventListener("click", () => void taskAction("cancel"));
  $("task-archive").addEventListener("click", () => void taskAction("archive"));
  $("task-unarchive").addEventListener("click", () => void taskAction("unarchive"));
  $("password-form").addEventListener("submit", event => void changePassword(event, () => events.restart()));
  $("logout").addEventListener("click", () => void logout());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") invalidate();
  });
  // Only guard page unload when the user has unsent drafted text.
  window.addEventListener("beforeunload", event => {
    if (!hasUnsentInput()) return;
    event.preventDefault();
    event.returnValue = "";
  });

  // The main view is the conversation; a returning tab lands where it left.
  let initial: View = "dialogue";
  try {
    const stored = sessionStorage.getItem("superagent.view") as View | null;
    if (stored && VIEWS.includes(stored)) initial = stored;
  } catch {
    // ignore
  }
  showView(initial);
  invalidate();
  events.start();
}

init();

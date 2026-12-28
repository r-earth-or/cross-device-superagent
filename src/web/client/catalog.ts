/* Devices & Projects view: plain-language cards that tag the harnesses a
   device has and list its projects once (whichever harnesses work in them),
   project lists that grow as you scroll, low-frequency actions tucked into
   three-dot menus, inline renaming, and a session browser in a modal that
   follows the device live (no refresh buttons). */

import {
  cleanSessionTitle, excerptProgress, folderBaseName, formatBytes, formatTime,
  friendlyPluginName, parseSessionTurns, showProjectHarness,
} from "./core.js";
import { $, ApiError, clear, h, showText } from "./dom.js";
import { chip, errorText, toast } from "./feedback.js";
import {
  fetchCatalog, fetchSessionExcerpt, fetchSessionGoal, fetchSessions, postDeleteDevice, postInstallPlugin, postProviderAgent, postPluginAction, postPluginRegistry, postUninstallPlugin, postUpdatePlugin,
  type PluginHeldBack,
  postDeviceNote, postRefreshSummaries, postRenameDevice, postRenameProject,
  postSessionAppend, postSessionSync, postSyncSettings, postWorkerCheck, postWorkerUpdate, postWorkerUpdateSettings,
} from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { closeDialogAnimated, closeOnBackdrop, prefersReducedMotion } from "./motion.js";
import { invalidate } from "./refresh.js";
import { state, type ExcerptState } from "./state.js";
import { openTaskDetail } from "./ui.js";
import { setupSelectMenu } from "./select-menu.js";
import type { CatalogDevice, CatalogPlugin, PluginContext, PluginRegistryChoice, PluginRegistrySource, SessionEntry, SessionReadResult } from "./types.js";

let openMenuId: string | null = null;
let editingDeviceId: string | null = null;
let editingNoteId: string | null = null;
const NOTE_MAX = 500;
let editingProjectKey: string | null = null; // `${workerId}\n${path}`
const syncingIds = new Set<string>();
const updatingIds = new Set<string>();
/** The session browser's sessions of every harness, and the active tab's. */
let allSessions: SessionEntry[] | undefined;
let listed: SessionEntry[] = [];
/** The harness tab last chosen in the session browser, per device. */
const lastTab = new Map<string, string>();
/** How many rows a progressively loaded list shows, by list key. */
const shown = new Map<string, number>();
/** Projects a folded device card shows: the ones with the latest sessions. */
const PROJECT_PREVIEW = 3;
const PROJECT_PAGE = 20;
/** Device cards whose full project list is unfolded. */
const unfolded = new Set<string>();
const SESSION_PAGE = 30;
const sessionTimeDetails = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", timeZoneName: "short", hourCycle: "h23",
});
/** How often an open session browser re-reads the device. */
const LIVE_MS = 5000;
let liveTimer: ReturnType<typeof setInterval> | null = null;
const expandedMessages = new Set<number>();

/** Loads the next page of a list once its end scrolls into view. */
const pager = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const node = entry.target as HTMLElement;
    pager?.unobserve(node);
    node.click();
  }
}, { rootMargin: "120px" });

/** Rows beyond the visible page collapse into a "show more" row that also
    triggers itself when scrolled into view, appending new pages incrementally. */
function renderPaged<T>(
  container: HTMLElement,
  key: string,
  items: T[],
  page: number,
  render: (item: T) => HTMLElement,
  append = false,
): void {
  const limit = shown.get(key) ?? page;
  const start = append ? Math.max(0, limit - page) : 0;
  const nodes = items.slice(start, limit).map(render);
  const rest = items.length - limit;
  if (append) container.querySelector(".list-more")?.remove();
  else container.replaceChildren();
  container.append(...nodes);
  if (rest > 0) {
    const more = h("li", { class: "list-more" }, h("button", {
      type: "button", class: "link", text: `显示更多（还有 ${rest} 个）`,
      onClick: () => {
        shown.set(key, limit + page);
        renderPaged(container, key, items, page, render, true);
      },
    }));
    container.append(more);
    // Observe after layout so a list that ends on screen doesn't cascade at once.
    requestAnimationFrame(() => {
      const button = more.querySelector("button");
      if (button && more.isConnected) pager?.observe(button);
    });
  }
}

function closeMenus(): void {
  if (!openMenuId) return;
  openMenuId = null;
  for (const menu of document.querySelectorAll<HTMLElement>(".more-menu[role=menu]")) {
    menu.hidden = true;
  }
}

document.addEventListener("click", () => closeMenus());
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeMenus();
});

function moreMenu(
  menuId: string,
  items: Array<{ label: string; danger?: boolean; hidden?: boolean; onSelect: () => void }>,
): HTMLElement {
  const visibleItems = items.filter(item => !item.hidden);
  const menu = h("div", { class: "more-menu", role: "menu", hidden: openMenuId !== menuId },
    visibleItems.map(item => h("button", {
      type: "button",
      role: "menuitem",
      class: `more-item${item.danger ? " is-danger" : ""}`,
      text: item.label,
      onClick: (event: Event) => {
        event.stopPropagation();
        openMenuId = null;
        menu.hidden = true;
        item.onSelect();
      },
    })));
  const trigger = h("button", {
    type: "button",
    class: "icon-btn more-btn",
    "aria-label": "更多操作",
    title: "更多操作",
    text: "⋯",
    onClick: (event: Event) => {
      event.stopPropagation();
      const willOpen = openMenuId !== menuId;
      closeMenus();
      if (willOpen) {
        openMenuId = menuId;
        menu.hidden = false;
      }
    },
  });
  return h("div", { class: "more-wrap" }, trigger, menu);
}

function inlineRenameForm(initial: string, placeholder: string, onSave: (next: string) => Promise<void>, onCancel: () => void): HTMLElement {
  const input = h("input", { type: "text", value: initial, maxlength: "80", placeholder, "aria-label": placeholder });
  const saveBtn = h("button", { type: "submit", class: "small", text: "保存" });
  const cancelBtn = h("button", {
    type: "button", class: "secondary small", text: "取消",
    onClick: () => onCancel(),
  });
  const form = h("form", { class: "rename-form", method: "post", action: "#" }, input, saveBtn, cancelBtn);
  form.addEventListener("submit", event => {
    event.preventDefault();
    void (async () => {
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      await onSave(input.value);
    })();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onCancel();
    }
  });
  setTimeout(() => input.focus(), 0);
  return form;
}

export async function loadCatalog(): Promise<void> {
  try {
    state.catalog = await fetchCatalog();
    showText($("catalog-error"), "");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    showText($("catalog-error"), `设备列表加载失败：${errorText(error)}`);
    return;
  }
  renderCatalog();
}

/** One project of a device: the harnesses that work in it share one entry. */
interface Project {
  path: string;
  context: PluginContext;
  plugins: CatalogPlugin[];
}

/** The device's projects across its enabled harnesses, in first-seen order. */
function deviceProjects(device: CatalogDevice): Project[] {
  const byPath = new Map<string, Project>();
  for (const plugin of device.plugins) {
    if (plugin.disabled) continue;
    for (const context of plugin.contexts ?? []) {
      const known = byPath.get(context.path);
      if (!known) {
        byPath.set(context.path, { path: context.path, context: { ...context }, plugins: [plugin] });
        continue;
      }
      known.plugins.push(plugin);
      known.context.readable ||= context.readable;
      known.context.writable ||= context.writable;
      known.context.displayName ||= context.displayName;
      known.context.summary ??= context.summary;
      if ((context.lastSessionAt ?? "") > (known.context.lastSessionAt ?? "")) known.context.lastSessionAt = context.lastSessionAt;
    }
  }
  // Most recently active first; projects without synced sessions keep their order at the end.
  return [...byPath.values()].sort((a, b) => (b.context.lastSessionAt ?? "").localeCompare(a.context.lastSessionAt ?? ""));
}

/** Harnesses whose sessions of this project can be browsed. */
function browsablePlugins(project: Project): CatalogPlugin[] {
  return project.plugins.filter(plugin => (plugin.capabilities ?? []).includes("context")
    && plugin.contexts?.some(context => context.path === project.path && context.readable));
}

function projectNode(device: CatalogDevice, project: Project): HTMLElement {
  const context = project.context;
  const key = `${device.workerId}\n${context.path}`;
  const defaultName = /[/\\]Documents[/\\]Codex$/i.test(context.path)
    ? "Codex（非项目会话）"
    : folderBaseName(context.path);
  const projectName = context.displayName || defaultName;
  const editing = editingProjectKey === key;

  const actions = moreMenu(`project:${key}`, [
    {
      label: "重命名项目",
      onSelect: () => {
        editingDeviceId = null;
        editingProjectKey = key;
        renderCatalog();
      },
    },
    {
      label: "恢复文件夹名",
      hidden: !context.displayName,
      onSelect: () => {
        void renameProject(device.workerId, context.path, "");
      },
    },
  ]);

  if (editing) {
    return h("li", { class: "context is-editing" },
      inlineRenameForm(
        projectName,
        "输入项目名称（留空恢复默认）",
        async next => {
          await renameProject(device.workerId, context.path, next);
        },
        () => {
          editingProjectKey = null;
          renderCatalog();
        },
      ),
      h("span", { class: "muted path", text: context.path }));
  }

  const open = browsablePlugins(project).length > 0;
  const visible = project.plugins.filter(plugin => showProjectHarness(plugin, project.path));
  const marks = visible.length ? h("span", { class: "context-harnesses" },
    visible.map(plugin => h("span", { class: "context-harness", title: friendlyPluginName(plugin.id, plugin.harness?.label), ...accentStyle(plugin) }, pluginMark(plugin)))) : null;
  const card = h("li", { class: `context${open ? " is-openable" : ""}` },
    h("div", { class: "context-row" },
      open
        ? h("button", {
          type: "button", class: "context-main context-open", title: "查看这个项目的会话",
          onClick: () => openSessions(device, project, projectName),
        },
        h("span", { class: "project-title", text: projectName }),
        context.path !== projectName ? h("span", { class: "muted path context-path", text: context.path }) : null)
        : h("div", { class: "context-main" },
          h("span", { class: "project-title", text: projectName }),
          context.path !== projectName ? h("span", { class: "muted path context-path", text: context.path }) : null),
      h("div", { class: "context-actions" },
        marks,
        !context.writable ? chip("只读", "tone-muted") : null,
        !context.readable ? chip("会话不可读", "tone-muted") : null,
        actions)));
  // The padding around the title opens it too; the menu keeps its own clicks.
  if (open) {
    card.addEventListener("click", event => {
      if ((event.target as HTMLElement).closest(".context-actions, .context-open")) return;
      openSessions(device, project, projectName);
    });
  }
  return card;
}

async function renameDevice(workerId: string, name: string): Promise<void> {
  try {
    await postRenameDevice(workerId, name.trim());
    editingDeviceId = null;
    toast(name.trim() ? "设备名称已更新" : "已恢复默认设备名");
    invalidate("catalog", "overview");
  } catch (error) {
    showText($("catalog-error"), errorText(error));
  }
}

async function renameProject(workerId: string, path: string, name: string): Promise<void> {
  try {
    await postRenameProject(workerId, path, name.trim());
    editingProjectKey = null;
    toast(name.trim() ? "项目名称已更新" : "已恢复默认项目名");
    invalidate("catalog", "overview");
  } catch (error) {
    showText($("catalog-error"), errorText(error));
  }
}

async function togglePlugin(device: CatalogDevice, plugin: CatalogPlugin, toggle: HTMLInputElement): Promise<void> {
  toggle.disabled = true;
  const friendlyName = friendlyPluginName(plugin.id, plugin.harness?.label);
  try {
    await postPluginAction(device.workerId, plugin.id, plugin.disabled ? "enable" : "disable");
    toast(plugin.disabled ? `已启用 ${friendlyName}` : `已停用 ${friendlyName}`);
    invalidate("catalog", "overview");
  } catch (error) {
    toggle.checked = !plugin.disabled;
    toast(errorText(error));
  } finally {
    toggle.disabled = false;
  }
}

/** The worker-declared accent color, as a CSS variable the tab and modal use. */
function accentStyle(plugin: Pick<CatalogPlugin, "appearance">): { style?: string } {
  const color = plugin.appearance?.color;
  return color && /^#[0-9a-fA-F]{6}$/.test(color) ? { style: `--harness-accent:${color}` } : {};
}

/** The harness icon the worker declared (rendered as an image, so SVG scripts never run), else a color dot. */
export function pluginMark(plugin: Pick<CatalogPlugin, "appearance">): HTMLElement {
  const icon = plugin.appearance?.icon;
  if (icon && /^data:image\/(?:svg\+xml|png|webp);base64,/.test(icon)) {
    return h("img", { class: "harness-icon", src: icon, alt: "", "aria-hidden": "true", draggable: "false" });
  }
  return h("span", { class: "harness-dot", "aria-hidden": "true" });
}

/** Small tags for the harnesses this device has connected. */
function harnessTags(device: CatalogDevice): HTMLElement | null {
  if (!device.plugins.length) return null;
  return h("div", { class: "harness-tags", "aria-label": "接入的执行端" },
    device.plugins.map(plugin => h("span", {
      class: `harness-tag${plugin.disabled ? " is-disabled" : ""}`,
      title: plugin.disabled ? "已停用（在设置中启用）" : plugin.harness?.version ? `版本 ${plugin.harness.version}` : "",
      ...accentStyle(plugin),
    }, pluginMark(plugin), h("span", { text: friendlyPluginName(plugin.id, plugin.harness?.label) }))));
}

function projectList(device: CatalogDevice): HTMLElement {
  if (!device.plugins.length) return h("p", { class: "muted", text: "这台设备还没有可用的执行端" });
  if (device.plugins.every(plugin => plugin.disabled)) return h("p", { class: "muted", text: "执行端都已停用：助手不会把任务派到这台设备。可在设置中启用。" });
  const projects = deviceProjects(device);
  if (!projects.length) return h("p", { class: "muted", text: "暂无关联项目目录" });
  const render = (project: Project) => projectNode(device, project);
  const preview = h("ul", { class: "contexts" }, projects.slice(0, PROJECT_PREVIEW).map(render));
  const remaining = projects.slice(PROJECT_PREVIEW);
  if (!remaining.length) return preview;

  const workerId = device.workerId;
  const listKey = `projects:${workerId}`;
  const panelId = `device-projects-${workerId}`;
  const extraList = h("ul", { class: "contexts" });
  const extra = h("div", { class: "project-list-extra", id: panelId }, extraList);
  const toggle = h("button", { type: "button", class: "link", "aria-controls": panelId });
  let animation: Animation | undefined;
  const drawExtra = (): void => {
    renderPaged(extraList, listKey, remaining, PROJECT_PAGE, render);
  };
  const syncToggle = (open: boolean): void => {
    toggle.textContent = open ? "收起" : `展开其余 ${remaining.length} 个项目`;
    toggle.setAttribute("aria-expanded", String(open));
    extra.inert = !open;
  };
  const open = unfolded.has(workerId);
  syncToggle(open);
  extra.hidden = !open;
  if (open) drawExtra();
  toggle.addEventListener("click", () => {
    const next = !unfolded.has(workerId);
    const from = extra.getBoundingClientRect().height;
    animation?.cancel();
    shown.delete(listKey);
    if (next) {
      unfolded.add(workerId);
      drawExtra();
      extra.hidden = false;
    } else {
      unfolded.delete(workerId);
    }
    syncToggle(next);
    const to = next ? extra.scrollHeight : 0;
    const finish = (): void => {
      animation = undefined;
      extra.classList.remove("is-animating");
      extra.hidden = !next;
      if (!next) extraList.replaceChildren();
    };
    if (from === to || prefersReducedMotion()) {
      finish();
      return;
    }
    extra.classList.add("is-animating");
    animation = extra.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    animation.onfinish = finish;
  });
  return h("div", {}, preview, extra, h("div", { class: "list-more" }, toggle));
}

async function refreshSummaries(workerId: string, workspace?: string): Promise<void> {
  try {
    const { queued } = await postRefreshSummaries(workerId, workspace);
    toast(workspace ? "项目摘要已加入生成队列" : queued.length ? `已将 ${queued.length} 个项目加入摘要生成队列` : "这些项目的摘要已在生成中");
    invalidate("catalog", "overview", "history");
  } catch (error) {
    showText($("catalog-error"), errorText(error));
  }
}

function summaryPending(hasPrevious: boolean): HTMLElement {
  return h("p", { class: "device-profile is-pending" },
    h("span", { class: "thinking-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")),
    h("span", { class: "muted", text: hasPrevious ? "正在更新，下面是上次生成的摘要…" : "正在生成项目摘要，Pi 会只读查看项目文件和会话…" }));
}

/**
 * One project's summary: what the assistant reads about this project before
 * it looks at sessions, so it sits right above them in the session browser.
 */
function summaryNode(device: CatalogDevice, context: PluginContext): HTMLElement {
  const summary = context.summary;
  const pending = summary?.state === "pending";
  const eligible = device.plugins.some(p => !p.providerId && !p.disabled && p.capabilities.includes("context") &&
    p.contexts?.some(c => c.path === context.path && c.readable));
  const action = eligible && device.online && !pending
    ? h("button", {
      type: "button", class: "link", text: summary?.text ? "重新生成" : summary?.state === "failed" ? "重试" : "生成",
      onClick: () => void refreshSummaries(device.workerId, context.path),
    })
    : null;
  const body: HTMLElement[] = [];
  if (pending) body.push(summaryPending(!!summary.text));
  if (summary?.text) body.push(h("p", { class: "project-summary-text", text: summary.text }));
  if (summary?.state === "failed") {
    body.push(h("p", { class: "muted small-note", text: summary.text
      ? `上次更新失败${summary.error ? `（${summary.error}）` : ""}，以上是更新前的摘要。`
      : `项目摘要生成失败${summary.error ? `：${summary.error}` : "。"}` }));
  } else if (!pending && !summary?.text) {
    body.push(h("p", { class: "muted", text: eligible
      ? "还没有项目摘要。生成后，助手可以在分派任务时按需查询。"
      : "需要启用可读取这个目录的专属插件，才能生成项目摘要。" }));
  }
  return h("div", { class: "device-index" },
    h("div", { class: "device-index-head" }, h("span", { class: "insight-label", text: "项目摘要" }), action),
    ...body);
}

function renderSessionIndex(): void {
  const target = state.sessions;
  const device = target && state.catalog?.devices.find(entry => entry.workerId === target.workerId);
  const project = device && deviceProjects(device).find(entry => entry.path === target?.workspace);
  const slot = $("sessions-index");
  slot.hidden = !device || !project;
  if (device && project) slot.replaceChildren(summaryNode(device, project.context));
  renderSessionTabs();
}

async function saveNote(workerId: string, note: string): Promise<void> {
  try {
    await postDeviceNote(workerId, note.trim());
    editingNoteId = null;
    toast(note.trim() ? "备注已保存，助手分派任务时会参考" : "备注已清除");
    invalidate("catalog", "overview");
  } catch (error) {
    showText($("catalog-error"), errorText(error));
  }
}

function noteForm(device: CatalogDevice): HTMLElement {
  const input = h("textarea", {
    rows: "3", maxlength: String(NOTE_MAX), placeholder: "例如：公司电脑，只做 A 项目；晚上关机；不要在这台机器上跑大型构建。",
    "aria-label": "设备备注",
  });
  input.value = device.note ?? "";
  const save = h("button", { type: "submit", class: "small", text: "保存" });
  const cancel = h("button", { type: "button", class: "secondary small", text: "取消",
    onClick: () => { editingNoteId = null; renderCatalog(); } });
  const form = h("form", { class: "note-form", method: "post", action: "#" },
    input,
    h("p", { class: "muted small-note", text: "备注会提供给助手，用来判断任务交给哪台设备。" }),
    h("div", { class: "note-actions" }, save, cancel));
  form.addEventListener("submit", event => {
    event.preventDefault();
    save.disabled = true;
    void saveNote(device.workerId, input.value);
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.stopPropagation();
      editingNoteId = null;
      renderCatalog();
    }
  });
  setTimeout(() => input.focus(), 0);
  return form;
}

function noteNode(device: CatalogDevice): HTMLElement | null {
  if (editingNoteId === device.workerId) return noteForm(device);
  if (!device.note) return null;
  return h("p", { class: "device-note" },
    h("span", { class: "insight-label", text: "备注" }),
    h("span", { text: device.note }));
}

async function syncDevice(device: CatalogDevice): Promise<void> {
  syncingIds.add(device.workerId);
  renderCatalog();
  try {
    const result = await postSessionSync(device.workerId);
    const added = result.workspaces.reduce((sum, entry) => sum + entry.added, 0);
    const failed = result.workspaces.filter(entry => !entry.ok).length;
    const parts = [added ? `发现 ${added} 个新会话` : "没有新会话"];
    if (result.newProjects.length) parts.push(`发现 ${result.newProjects.length} 个新项目`);
    if (result.indexing.length) parts.push(`${result.indexing.length} 个项目已加入摘要生成队列`);
    if (failed) parts.push(`${failed} 个项目读取失败`);
    toast(`同步完成：${parts.join("，")}`);
    invalidate("catalog", "history");
    if (state.sessions?.workerId === device.workerId) void loadSessions({ quiet: true });
  } catch (error) {
    showText($("catalog-error"), `同步失败：${errorText(error)}`);
  } finally {
    syncingIds.delete(device.workerId);
    renderCatalog();
  }
}

async function saveSyncSettings(device: CatalogDevice, patch: { autoSync?: boolean; indexNewProjects?: boolean }): Promise<void> {
  try {
    await postSyncSettings(device.workerId, patch);
    if (patch.autoSync !== undefined) toast(patch.autoSync ? "已开启自动同步" : "已关闭自动同步，仍可手动同步");
    else toast(patch.indexNewProjects ? "已开启：同步发现新项目后自动生成项目摘要" : "已关闭新项目自动生成摘要");
    invalidate("catalog");
  } catch (error) {
    showText($("catalog-error"), errorText(error));
  }
}

/**
 * Session sync, set per device. The device reports a digest of its session
 * lists every 15 minutes; with auto sync on the center fetches what changed.
 * The second switch belongs to the first: after a sync, projects without a
 * project summary get one. Refreshing summaries of projects that merely
 * changed is left to the "dreaming" feature.
 */
function syncNode(device: CatalogDevice): HTMLElement | null {
  const sync = device.sessionSync;
  if (!sync) return null;
  const syncing = syncingIds.has(device.workerId);
  const auto = h("input", { type: "checkbox", class: "switch", "aria-label": "自动同步" });
  auto.checked = sync.autoSync;
  auto.addEventListener("change", () => void saveSyncSettings(device, { autoSync: auto.checked }));
  const index = h("input", { type: "checkbox", class: "switch", "aria-label": "同步后为新项目生成项目摘要", disabled: !sync.autoSync });
  index.checked = sync.autoSync && sync.indexNewProjects;
  index.addEventListener("change", () => void saveSyncSettings(device, { indexNewProjects: index.checked }));
  const last = sync.lastSyncAt
    ? `上次同步 ${formatTime(sync.lastSyncAt)}${sync.trigger === "auto" ? "（自动）" : ""}`
    : "尚未同步";
  return h("div", { class: "device-sync" },
    h("div", { class: "device-sync-row" },
      h("button", {
        type: "button", class: "secondary small", text: syncing ? "同步中…" : "同步会话",
        disabled: syncing || !device.online, title: device.online ? "立即读取这台设备上各项目的会话列表" : "设备离线",
        onClick: () => void syncDevice(device),
      }),
      h("span", { class: "muted small-note", text: last })),
    h("label", { class: "sync-auto" }, auto, h("span", { text: "自动同步（每 15 分钟）" })),
    h("label", { class: `sync-auto is-sub${sync.autoSync ? "" : " is-disabled"}` }, index,
      h("span", { text: "同步后为新项目生成项目摘要" })));
}

async function checkWorkerUpdate(device: CatalogDevice): Promise<void> {
  try {
    await postWorkerCheck(device.workerId);
    invalidate("catalog");
  } catch (error) {
    const message = `检查更新失败：${errorText(error)}`;
    showText($("catalog-error"), message);
    toast(message);
  }
}

async function saveUpdateSettings(device: CatalogDevice, autoCheck: boolean): Promise<void> {
  try {
    await postWorkerUpdateSettings(device.workerId, { autoCheck });
    toast(autoCheck ? "已开启自动检查更新" : "已关闭自动检查更新，仍可手动检查");
    invalidate("catalog");
  } catch (error) {
    const message = errorText(error);
    showText($("catalog-error"), message);
    toast(message);
  }
}

async function updateWorker(device: CatalogDevice): Promise<void> {
  updatingIds.add(device.workerId);
  renderCatalog();
  try {
    const result = await postWorkerUpdate(device.workerId);
    toast(`Worker 已更新到 ${result.version}，正在重启`);
  } catch (error) {
    const message = `更新失败：${errorText(error)}`;
    showText($("catalog-error"), message);
    toast(message);
  } finally {
    updatingIds.delete(device.workerId);
    invalidate("catalog");
    renderCatalog();
  }
}

/** A Worker update is waiting for this device (shown on the card). */
function updateReady(device: CatalogDevice): boolean {
  return device.update?.available === true && !!device.update.current?.updatable;
}

/**
 * The Worker's version. Workers always update to the release built with
 * this center, so a check compares builds and asks nothing outside.
 */
function updateNode(device: CatalogDevice): HTMLElement | null {
  const update = device.update;
  if (!update) return null;
  const { current, latest } = update;
  const updating = updatingIds.has(device.workerId);
  const auto = h("input", { type: "checkbox", class: "switch", "aria-label": "自动检查更新" });
  auto.checked = update.autoCheck;
  auto.addEventListener("change", () => void saveUpdateSettings(device, auto.checked));
  const short = (hash: string | null | undefined) => hash ? hash.slice(0, 8) : "";
  const currentText = current
    ? `当前 ${current.version}${current.build ? `（${short(current.build)}）` : ""} · Node ${current.node} · ${current.platform}-${current.arch}`
    : "当前版本未知（设备还没用新版 Worker 连上过）";
  const latestText = latest ? `中心提供 ${latest.version}（${short(latest.sha256)}）` : "中心尚未构建 Worker 安装包";
  let status: string;
  if (!latest || !current) status = "";
  else if (update.available === true) status = "有新版本";
  else if (update.available === false) status = "已是最新";
  else if (!current.build) status = "";
  else status = "尚未检查";
  const canUpdate = updateReady(device);
  return h("div", { class: "device-sync" },
    h("p", { class: "muted small-note", text: currentText }),
    h("p", { class: "muted small-note", text: latestText }),
    h("div", { class: "device-sync-row" },
      update.autoCheck ? null : h("button", {
        type: "button", class: "secondary small", text: "检查更新",
        onClick: () => void checkWorkerUpdate(device),
      }),
      canUpdate ? h("button", {
        type: "button", class: "small", text: updating ? "更新中…" : `更新到 ${latest!.version}`,
        disabled: updating || !device.online, title: device.online ? "下载中心的 Worker 并重启（不会打断正在运行的任务：有任务时会拒绝更新）" : "设备离线",
        onClick: () => void updateWorker(device),
      }) : null,
      status ? chip(status, update.available ? "tone-warn" : "tone-muted") : null,
      update.checkedAt ? h("span", { class: "muted small-note", text: `检查于 ${formatTime(update.checkedAt)}` }) : null),
    current && !current.updatable && current.reason
      ? h("p", { class: "muted small-note", text: `无法一键更新：${current.reason}` })
      : null,
    h("label", { class: "sync-auto" }, auto, h("span", { text: "自动检查更新" })));
}

/* ---------- device settings & plugins modals ---------- */

let settingsDeviceId: string | null = null;
let pluginsDeviceId: string | null = null;
let confirmDeleteDeviceId: string | null = null;
let deletingDeviceId: string | null = null;

function settingsDialog(): HTMLDialogElement {
  return $("device-settings", "dialog");
}

function pluginsDialog(): HTMLDialogElement {
  return $("device-plugins", "dialog");
}

function openDeviceSettings(device: CatalogDevice): void {
  if (settingsDeviceId !== device.workerId && confirmDeleteDeviceId !== device.workerId) {
    confirmDeleteDeviceId = null;
  }
  settingsDeviceId = device.workerId;
  renderDeviceSettings();
  const node = settingsDialog();
  node.classList.remove("is-closing");
  if (!node.open) node.showModal();
}

function closeDeviceSettings(): void {
  settingsDeviceId = null;
  confirmDeleteDeviceId = null;
  closeDialogAnimated(settingsDialog(), { durationMs: 180 });
}

function openDevicePlugins(device: CatalogDevice): void {
  pluginsDeviceId = device.workerId;
  renderDevicePlugins();
  const node = pluginsDialog();
  node.classList.remove("is-closing");
  if (!node.open) node.showModal();
}

function closeDevicePlugins(): void {
  pluginsDeviceId = null;
  closeDialogAnimated(pluginsDialog(), { durationMs: 180 });
}

/* ---------- plugin install / update / uninstall ---------- */

const OFFICIAL_PLUGIN_CATALOG = [
  { id: "acp", label: "ACP", pkg: "@cross-device-superagent/acp-worker-context" },
  { id: "claude-code", label: "Claude Code", pkg: "@cross-device-superagent/claude-code-worker-context" },
  { id: "codex", label: "Codex", pkg: "@cross-device-superagent/codex-worker-context" },
  { id: "agy", label: "Antigravity CLI", pkg: "@cross-device-superagent/agy-worker-context" },
] as const;

const REGISTRY_LABELS: Record<PluginRegistrySource, string> = {
  center: "中心开发源",
  npm: "npm 官方源",
  npmmirror: "npmmirror 镜像",
  custom: "自定义源",
};

const switchingRegistryIds = new Set<string>();

/** Badge telling the user where a plugin's code came from. */
function sourceBadge(plugin: CatalogPlugin): HTMLElement {
  const source = plugin.source;
  const label = source.kind === "official" ? "官方"
    : source.kind === "dev" ? "开发源"
      : source.kind === "third-party" ? "第三方"
        : "本地开发";
  const tone = source.kind === "official" ? "tone-ok" : source.kind === "third-party" ? "tone-warn" : "tone-muted";
  const detail = [
    source.package && `${source.package}${source.version ? `@${source.version}` : ""}`,
    source.kind === "dev" ? "来自中心开发分发源"
      : source.repository ? `由 ${source.repository} 构建（npm 来源证明）`
        : source.kind === "third-party" ? "无 npm 来源证明" : null,
  ].filter(Boolean).join(" · ");
  const node = chip(label, tone);
  if (detail) node.title = detail;
  return node;
}

async function switchPluginRegistry(device: CatalogDevice, source: PluginRegistryChoice): Promise<void> {
  if (switchingRegistryIds.has(device.workerId)) return;
  switchingRegistryIds.add(device.workerId);
  renderDevicePlugins();
  try {
    await postPluginRegistry(device.workerId, source);
    toast(`已切换插件源为 ${REGISTRY_LABELS[source]}`);
    invalidate("catalog", "overview");
  } catch (err) {
    toast(errorText(err));
  } finally {
    switchingRegistryIds.delete(device.workerId);
    renderDevicePlugins();
  }
}

interface RegistryMenuEntry {
  node: HTMLElement;
  menu: HTMLElement;
  setOptions: ReturnType<typeof setupSelectMenu>;
  latestDevice: CatalogDevice;
}
const pluginRegistryMenus = new Map<string, RegistryMenuEntry>();

function pluginRegistryNode(device: CatalogDevice): HTMLElement {
  let entry = pluginRegistryMenus.get(device.workerId);
  if (!entry) {
    const menu = h("div", { class: "select-menu", id: `plugin-registry-${device.workerId}` });
    const row = h("div", { class: "plugin-registry-row" },
      h("span", { class: "muted small-note", text: "分发源：" }),
      menu);
    const created: RegistryMenuEntry = {
      node: row,
      menu,
      latestDevice: device,
      setOptions: setupSelectMenu(menu, "插件分发源", [], "", value => {
        if (value === "center" || value === "npm" || value === "npmmirror") {
          void switchPluginRegistry(created.latestDevice, value);
        }
      }),
    };
    entry = created;
    pluginRegistryMenus.set(device.workerId, entry);
  }
  entry.latestDevice = device;
  const runtime = device.update?.current;
  const isDev = runtime?.devBuild === true;
  const active: PluginRegistrySource = runtime?.pluginRegistry ?? (isDev ? "center" : "npm");
  const busy = switchingRegistryIds.has(device.workerId);
  const choices: Array<{ value: PluginRegistrySource; label: string }> = [
    ...(active === "custom" ? [{ value: "custom" as const, label: "自定义源（环境变量）" }] : []),
    ...(isDev ? [{ value: "center" as const, label: REGISTRY_LABELS.center }] : []),
    { value: "npm", label: REGISTRY_LABELS.npm },
    { value: "npmmirror", label: REGISTRY_LABELS.npmmirror },
  ];
  entry.setOptions(choices, active);
  const trigger = entry.menu.querySelector<HTMLButtonElement>(".select-menu-trigger");
  if (trigger) {
    trigger.disabled = busy || !device.online;
    trigger.title = device.online ? "" : "设备离线";
  }
  return entry.node;
}

/**
 * The install form and confirmation card for installs, updates and
 * uninstalls. One node per device, reused across re-renders, so a catalog
 * refresh never wipes what the user typed.
 */
interface PluginPanel {
  node: HTMLElement;
  startInstall(spec: string, label?: string): void;
  startUpdate(plugin: CatalogPlugin): void;
  startUninstall(plugin: CatalogPlugin): void;
  update(device: CatalogDevice): void;
}
const pluginPanels = new Map<string, PluginPanel>();

function pluginPanel(device: CatalogDevice): PluginPanel {
  const existing = pluginPanels.get(device.workerId);
  if (existing) {
    existing.update(device);
    return existing;
  }
  const workerId = device.workerId;
  let online = device.online;
  let currentRegistry: PluginRegistrySource = device.update?.current?.pluginRegistry ?? (device.update?.current?.devBuild ? "center" : "npm");
  type PendingAction =
    | { kind: "install"; spec: string; label?: string }
    | { kind: "update"; plugin: CatalogPlugin }
    | { kind: "uninstall"; pluginId: string; label?: string };
  let pending: PendingAction | null = null;
  let busy = false;

  const spec = h("input", {
    type: "text", class: "plugin-spec", placeholder: "输入其他开源 npm 包名或 npmjs.com 链接，如 @scope/name@1.2.0",
    "aria-label": "要安装的 npm 包", autocomplete: "off", spellcheck: "false",
  });
  const next = h("button", { type: "button", class: "secondary small", text: "安装…" });
  const warning = h("div", { class: "plugin-warning" });
  const confirm = h("button", { type: "button", class: "danger small" });
  const cancel = h("button", { type: "button", class: "secondary small", text: "取消" });
  const error = h("p", { class: "tone-bad small-note", hidden: true });
  const notice = h("p", { class: "tone-warn small-note", hidden: true });
  const confirmRow = h("div", { class: "plugin-confirm", hidden: true },
    warning, h("div", { class: "plugin-confirm-actions" }, confirm, cancel));
  const form = h("div", { class: "plugin-install" }, spec, next);
  const node = h("div", { class: "plugin-manage" }, form, confirmRow, notice, error);

  const render = () => {
    form.hidden = pending !== null;
    confirmRow.hidden = pending === null;
    next.disabled = busy || !online || !spec.value.trim();
    next.title = online ? "" : "设备离线";
    confirm.disabled = busy || !online;
    cancel.disabled = busy;
    spec.disabled = busy;
    if (!pending) return;
    if (pending.kind === "install") {
      const display = pending.label ? `${pending.label}（${pending.spec}）` : pending.spec;
      const fromCenter = currentRegistry === "center";
      confirm.textContent = busy ? "正在下载并校验…" : "确认安装";
      warning.replaceChildren(
        h("strong", { text: `在这台设备上安装 ${display}？` }),
        h("p", { class: "small-note", text: "插件会以这台设备上 Worker 的全部权限运行：能读写你授权的项目、在这台设备上运行命令，也能读到 Worker 连接中心的凭据。只安装你信任的作者发布的包。" }),
        h("p", {
          class: "muted small-note",
          text: fromCenter
            ? "当前为开发模式中心分发源：设备会直接从中心下载开发插件并校验 sha512 完整性，不运行安装脚本。"
            : `当前分发源为 ${REGISTRY_LABELS[currentRegistry]}：设备会自己下载并校验完整性，不运行任何安装脚本。官方插件必须带有指向官方 GitHub 仓库的 npm 来源证明，否则拒绝安装；第三方插件装好后会标出它的来源证明（如果有）。`,
        }));
    } else if (pending.kind === "update") {
      const plugin = pending.plugin;
      const fromCenter = currentRegistry === "center";
      confirm.textContent = busy ? "正在检查并更新…" : "确认更新";
      warning.replaceChildren(
        h("strong", { text: `更新 ${friendlyPluginName(plugin.id, plugin.harness?.label)}？` }),
        h("p", {
          class: "muted small-note",
          text: fromCenter
            ? `将从中心开发源拉取 ${plugin.source.package ?? plugin.id} 的最新构建并校验 sha512 完整性。`
            : `将从 ${REGISTRY_LABELS[currentRegistry]} 拉取 ${plugin.source.package ?? plugin.id} 的最新版本并校验完整性。`,
        }));
    } else {
      confirm.textContent = busy ? "正在卸载…" : "确认卸载";
      warning.replaceChildren(
        h("strong", { text: `卸载 ${friendlyPluginName(pending.pluginId, pending.label)}？` }),
        h("p", { class: "muted small-note", text: "助手不会再把任务派给它。会话文件和执行记录保留在设备上，之后可以随时在这里重新安装。" }));
    }
  };
  const reset = () => {
    pending = null;
    render();
  };
  const fail = (message: string | null) => {
    if (message) showText(error, message);
    else error.hidden = true;
  };
  const showNotice = (message: string | null) => {
    if (message) showText(notice, message);
    else notice.hidden = true;
  };
  const formatHeldBackHint = (heldBack: PluginHeldBack): string => {
    if (heldBack.minWorkerVersion) {
      return `更高版本 ${heldBack.latestVersion} 需要同步升级中心本体和 Worker（要求 Worker >= ${heldBack.minWorkerVersion}）`;
    }
    if (heldBack.apiVersion !== undefined) {
      return `更高版本 ${heldBack.latestVersion} 需要同步升级中心本体和 Worker（要求插件 API v${heldBack.apiVersion}）`;
    }
    return `更高版本 ${heldBack.latestVersion} 需要同步升级中心本体和 Worker`;
  };

  spec.addEventListener("input", render);
  spec.addEventListener("keydown", event => { if (event.key === "Enter") next.click(); });
  next.addEventListener("click", () => {
    const value = spec.value.trim();
    if (!value) return;
    fail(null);
    showNotice(null);
    pending = { kind: "install", spec: value };
    render();
    confirm.focus();
  });
  cancel.addEventListener("click", () => { fail(null); showNotice(null); reset(); });
  confirm.addEventListener("click", () => void (async () => {
    if (!pending || busy) return;
    const action = pending;
    busy = true;
    fail(null);
    showNotice(null);
    render();
    try {
      if (action.kind === "install") {
        const result = await postInstallPlugin(workerId, action.spec);
        const name = friendlyPluginName(result.pluginId, action.label);
        if (result.heldBack) {
          const ver = result.source?.version ?? "当前版本";
          const hint = formatHeldBackHint(result.heldBack);
          const msg = result.unchanged
            ? `${name} 已是当前 Worker 支持的最新版本（${ver}）；${hint}`
            : `已安装 ${name} 至当前 Worker 支持的最新版本 ${ver}；${hint}`;
          showNotice(msg);
          toast(msg, 7000);
        } else {
          toast(result.unchanged ? `${name} 已是最新版本` : `已安装 ${name}`);
        }
        spec.value = "";
      } else if (action.kind === "update") {
        const result = await postUpdatePlugin(workerId, action.plugin.id);
        const name = friendlyPluginName(result.pluginId, action.plugin.harness?.label);
        if (result.heldBack) {
          const ver = result.source?.version ?? "当前版本";
          const hint = formatHeldBackHint(result.heldBack);
          const msg = result.unchanged
            ? `${name} 已是当前 Worker 支持的最新版本（${ver}）；${hint}`
            : `已更新 ${name} 至当前 Worker 支持的最新版本 ${ver}；${hint}`;
          showNotice(msg);
          toast(msg, 7000);
        } else {
          toast(result.unchanged ? `${name} 已是最新版本` : `已更新 ${name} 至 ${result.source?.version ?? "最新"}`);
        }
      } else {
        await postUninstallPlugin(workerId, action.pluginId);
        toast(`已卸载 ${friendlyPluginName(action.pluginId, action.label)}`);
      }
      busy = false;
      reset();
      invalidate("catalog", "overview");
    } catch (err) {
      busy = false;
      fail(errorText(err));
      render();
    }
  })());

  const panel: PluginPanel = {
    node,
    startInstall(value, label) {
      if (busy) return;
      fail(null);
      showNotice(null);
      pending = { kind: "install", spec: value, ...(label && { label }) };
      render();
      confirm.focus();
    },
    startUpdate(plugin) {
      if (busy) return;
      fail(null);
      showNotice(null);
      pending = { kind: "update", plugin };
      render();
      confirm.focus();
    },
    startUninstall(plugin) {
      if (busy) return;
      fail(null);
      showNotice(null);
      pending = { kind: "uninstall", pluginId: plugin.id, ...(plugin.harness?.label && { label: plugin.harness.label }) };
      render();
      confirm.focus();
    },
    update(nextDevice) {
      online = nextDevice.online;
      currentRegistry = nextDevice.update?.current?.pluginRegistry ?? (nextDevice.update?.current?.devBuild ? "center" : "npm");
      render();
    },
  };
  render();
  pluginPanels.set(workerId, panel);
  return panel;
}

/** Dedicated modal for plugins (registry source, install, update, uninstall) and Worker version. */
function renderDevicePlugins(): void {
  const device = pluginsDeviceId ? state.catalog?.devices.find(entry => entry.workerId === pluginsDeviceId) : undefined;
  if (!device) return;
  $("device-plugins-title").textContent = `${device.displayName || device.hostname} · 插件与版本`;
  const providers = device.update?.current?.providers ?? [];
  const standalone = device.plugins.filter(plugin => !plugin.providerId);
  const toggleFor = (plugin: CatalogPlugin, locked = false) => {
    const toggle = h("input", { type: "checkbox", class: "switch", "aria-label": `启用 ${friendlyPluginName(plugin.id, plugin.harness?.label)}` });
    toggle.checked = !plugin.disabled;
    toggle.disabled = locked;
    toggle.addEventListener("change", () => void togglePlugin(device, plugin, toggle));
    return toggle;
  };
  const installedIds = new Set([...device.plugins.map(plugin => plugin.id), ...providers.map(provider => provider.id)]);
  const missingOfficial = OFFICIAL_PLUGIN_CATALOG.filter(item => !installedIds.has(item.id));
  const panel = pluginPanel(device);
  const packageRow = (plugin: CatalogPlugin, locked = false) => {
    const editable = plugin.source.kind !== "local";
    const version = plugin.source.version ?? plugin.harness?.version;
    return h("div", { class: "settings-plugin-row" },
      h("label", { class: "sync-auto settings-plugin", ...accentStyle(plugin) },
        toggleFor(plugin, locked), pluginMark(plugin),
        h("span", { text: friendlyPluginName(plugin.id, plugin.harness?.label) }),
        sourceBadge(plugin), version ? h("span", { class: "muted small-note", text: version }) : null),
      editable ? h("div", { class: "row-actions settings-plugin-actions" },
        plugin.source.package ? h("button", {
          type: "button", class: "secondary small", text: "更新", disabled: !device.online,
          title: device.online ? "从当前分发源拉取最新版本" : "设备离线", onClick: () => panel.startUpdate(plugin),
        }) : null,
        h("button", {
          type: "button", class: "secondary small", text: "卸载", disabled: !device.online,
          title: device.online ? "" : "设备离线", onClick: () => panel.startUninstall(plugin),
        })) : null);
  };
  $("device-plugins-body").replaceChildren(
    h("section", { class: "settings-group" },
      h("h3", { text: "执行端插件" }),
      h("p", { class: "muted small-note", text: providers.some(p => p.id === "acp")
        ? "插件需手动安装。关闭 ACP 将暂停其下所有助手，重新开启会恢复原来的接入选择。"
        : "插件需手动安装。可以选择官方插件，也可以输入其他开源 npm 包名。" }),
      pluginRegistryNode(device),
      providers.map(provider => {
        const label = provider.id === "acp" ? "ACP" : provider.id;
        const pkg: CatalogPlugin = { ...provider, capabilities: [], disabled: !!provider.disabled, harness: { name: provider.id, label } };
        const locked = !device.online || !!provider.disabled;
        const agents = provider.agents.filter(agent => !device.plugins.some(p => p.id === agent.id && p.providerId !== provider.id));
        return h("div", { class: "settings-plugins" },
          packageRow(pkg, !device.online || provider.disabled === undefined),
          provider.disabled === undefined ? h("p", { class: "muted small-note", text: "升级 Worker 后可使用插件总开关。" }) : null,
          h("div", { class: "settings-plugin-children", role: "group", "aria-label": label + " 助手" },
            !agents.length ? h("span", { class: "muted small-note", text: "未发现其他可接入的助手" }) : null,
            agents.map(agent => {
              if (agent.dedicated) return h("span", { class: "muted small-note", text: "检测到 " + agent.label + "，请在下方安装专属插件。" });
              const child = device.plugins.find(p => p.providerId === provider.id && p.id === agent.id);
              const toggle = async (button: HTMLButtonElement) => {
                button.disabled = true;
                try {
                  await postProviderAgent(device.workerId, provider.id, agent.id, !agent.enabled);
                  toast(agent.label + (agent.enabled ? " 已断开" : " 已接入"));
                  invalidate("catalog", "overview");
                } catch (err) { toast(errorText(err)); }
                finally { button.disabled = locked; }
              };
              const appearance = child?.appearance ?? agent.appearance;
              const content = [pluginMark({ appearance }), h("span", { text: agent.label })];
              return h("div", { class: "settings-plugin-row" },
                child ? h("label", { class: "sync-auto settings-plugin", ...accentStyle(child) },
                  toggleFor(child), ...content)
                  : h("span", { class: "settings-agent-name", ...accentStyle({ appearance }) },
                    ...content, agent.error && !provider.disabled ? h("span", { class: "muted small-note", text: agent.error }) : null),
                h("button", { type: "button", class: "secondary small", disabled: locked,
                  text: agent.enabled ? "断开" : "接入", onClick: (e: Event) => void toggle(e.currentTarget as HTMLButtonElement) }));
            })));
      }),
      standalone.length
        ? h("div", { class: "settings-plugins" }, standalone.map(plugin => packageRow(plugin)))
        : providers.length ? null : h("p", { class: "muted small-note", text: "这台设备还没有安装执行端插件。" }),
      missingOfficial.length
        ? h("div", { class: "plugin-quick-install" },
          h("span", { class: "muted small-note", text: "官方插件：" }),
          missingOfficial.map(item => h("button", {
            type: "button", class: "secondary small", text: `安装 ${item.label}`,
            disabled: !device.online, title: device.online ? item.pkg : "设备离线",
            onClick: () => panel.startInstall(item.pkg, item.label),
          })))
        : null,
      panel.node),
    h("section", { class: "settings-group" },
      h("h3", { text: "Worker 版本" }),
      updateNode(device) ?? h("p", { class: "muted small-note", text: "版本信息不可用。" })));
}

function copyCommand(command: string): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(command).then(
      () => toast("已复制启动命令"),
      () => toast("复制失败，请手动复制"),
    );
  } else {
    toast("请手动复制命令");
  }
}

function reconnectHintNode(device: CatalogDevice): HTMLElement | null {
  if (device.online) return null;
  const platform = device.update?.current?.platform;
  const commands: Array<{ label: string; cmd: string; note?: string }> =
    platform === "win32"
      ? [{ label: "Windows（PowerShell）", cmd: "Start-ScheduledTask -TaskName SuperagentWorker", note: "日志位于 $HOME\\.superagent-worker\\worker.log" }]
      : platform === "darwin"
        ? [{ label: "macOS", cmd: "launchctl kickstart -k gui/$(id -u)/com.superagent.worker" }]
        : platform === "linux"
          ? [{ label: "Linux", cmd: "systemctl --user restart superagent-worker.service" }]
          : [
            { label: "Windows（PowerShell）", cmd: "Start-ScheduledTask -TaskName SuperagentWorker", note: "日志位于 $HOME\\.superagent-worker\\worker.log" },
            { label: "macOS / Linux", cmd: "systemctl --user restart superagent-worker.service" },
          ];
  return h("section", { class: "settings-group" },
    h("h3", { text: "重新上线" }),
    h("p", { class: "muted small-note", text: "设备当前离线。在对应设备上执行下面命令可重新启动 Worker：" }),
    commands.map(item => h("div", { class: "device-sync" },
      h("span", { class: "muted small-note", text: item.label }),
      h("div", { class: "device-sync-row" },
        h("code", { class: "path", text: item.cmd }),
        h("button", { type: "button", class: "secondary small", text: "复制", onClick: () => copyCommand(item.cmd) })),
      item.note ? h("p", { class: "muted small-note", text: item.note }) : null)));
}

function deleteDeviceNode(device: CatalogDevice): HTMLElement {
  if (device.removable === false) {
    return h("section", { class: "settings-group" },
      h("h3", { text: "删除设备" }),
      h("p", { class: "muted small-note", text: "该设备由中心环境变量静态配置，无法从工作台删除。" }));
  }
  const confirming = confirmDeleteDeviceId === device.workerId;
  const busy = deletingDeviceId === device.workerId;
  const label = device.displayName || device.hostname;
  return h("section", { class: "settings-group" },
    h("h3", { text: "删除设备" }),
    confirming
      ? h("div", { class: "plugin-confirm" },
        h("strong", { text: `确认删除「${label}」？` }),
        h("p", {
          class: "muted small-note",
          text: "将吊销该设备凭据并移除配置与会话索引，历史任务记录保留。若需重新接入，请重新添加设备。",
        }),
        h("div", { class: "plugin-confirm-actions" },
          h("button", {
            type: "button", class: "danger small is-confirming",
            text: busy ? "正在删除…" : "确认删除",
            disabled: busy,
            onClick: () => void (async () => {
              if (deletingDeviceId) return;
              deletingDeviceId = device.workerId;
              renderDeviceSettings();
              try {
                await postDeleteDevice(device.workerId);
                deletingDeviceId = null;
                confirmDeleteDeviceId = null;
                toast("已删除设备");
                closeDeviceSettings();
                invalidate("catalog", "overview");
              } catch (err) {
                deletingDeviceId = null;
                toast(errorText(err));
                renderDeviceSettings();
              }
            })(),
          }),
          h("button", {
            type: "button", class: "secondary small", text: "取消",
            disabled: busy,
            onClick: () => {
              confirmDeleteDeviceId = null;
              renderDeviceSettings();
            },
          })))
      : h("button", {
        type: "button", class: "danger small", text: "删除设备",
        onClick: () => {
          confirmDeleteDeviceId = device.workerId;
          renderDeviceSettings();
        },
      }));
}

/** Session sync and project summaries, kept focused on the device settings modal. */
function renderDeviceSettings(): void {
  const device = settingsDeviceId ? state.catalog?.devices.find(entry => entry.workerId === settingsDeviceId) : undefined;
  if (!device) return;
  $("device-settings-title").textContent = `${device.displayName || device.hostname} · 设置`;
  const sync = syncNode(device);
  const reconnect = reconnectHintNode(device);
  $("device-settings-body").replaceChildren(
    ...(reconnect ? [reconnect] : []),
    h("section", { class: "settings-group" },
      h("h3", { text: "会话同步" }),
      sync ?? h("p", { class: "muted small-note", text: "会话同步不可用。" })),
    h("section", { class: "settings-group" },
      h("h3", { text: "项目摘要" }),
      h("p", { class: "muted small-note", text: "Pi 只读查看项目文件和会话，为每个项目生成一份各执行端共用的摘要。助手按需搜索项目，搜索结果展示摘要首行，选中项目后可读全文。打开项目可以查看和重新生成摘要。" }),
      h("button", {
        type: "button", class: "secondary small", text: "为所有项目重新生成摘要",
        disabled: !device.online, title: device.online ? "" : "设备离线",
        onClick: () => void refreshSummaries(device.workerId),
      })),
    deleteDeviceNode(device));
}

export function setupDeviceSettings(): void {
  $("device-settings-close").addEventListener("click", closeDeviceSettings);
  closeOnBackdrop(settingsDialog(), closeDeviceSettings);
  settingsDialog().addEventListener("cancel", event => {
    event.preventDefault();
    closeDeviceSettings();
  });
  $("device-plugins-close").addEventListener("click", closeDevicePlugins);
  closeOnBackdrop(pluginsDialog(), closeDevicePlugins);
  pluginsDialog().addEventListener("cancel", event => {
    event.preventDefault();
    closeDevicePlugins();
  });
}

function renderCatalog(): void {
  const catalog = state.catalog;
  if (!catalog) return;
  renderDeviceSettings();
  renderDevicePlugins();
  const onlineCount = catalog.devices.filter(d => d.online).length;
  $("catalog-meta").textContent = `${onlineCount} / ${catalog.devices.length} 台设备在线`;

  const cards = catalog.devices.map(device => {
    const deviceName = device.displayName || device.hostname;
    const isEditing = editingDeviceId === device.workerId;
    const deviceMenu = moreMenu(`device:${device.workerId}`, [
      {
        label: "插件与版本",
        onSelect: () => openDevicePlugins(device),
      },
      {
        label: "重命名设备",
        onSelect: () => {
          editingProjectKey = null;
          editingDeviceId = device.workerId;
          renderCatalog();
        },
      },
      {
        label: "恢复默认名称",
        hidden: !device.displayName,
        onSelect: () => {
          void renameDevice(device.workerId, "");
        },
      },
      {
        label: device.note ? "编辑备注" : "添加备注",
        onSelect: () => {
          editingDeviceId = null;
          editingNoteId = device.workerId;
          renderCatalog();
        },
      },
      {
        label: "删除设备",
        danger: true,
        hidden: device.removable === false,
        onSelect: () => {
          confirmDeleteDeviceId = device.workerId;
          openDeviceSettings(device);
        },
      },
    ]);

    const head = isEditing
      ? h("div", { class: "device-rename-wrap" },
        inlineRenameForm(
          deviceName,
          "输入设备名称（留空恢复默认）",
          async next => {
            await renameDevice(device.workerId, next);
          },
          () => {
            editingDeviceId = null;
            renderCatalog();
          },
        ))
      : h("header", { class: "panel-head" },
        h("h2", { text: deviceName }),
        h("div", { class: "device-head-actions" },
          chip(device.online ? "在线" : "离线", device.online ? "tone-ok" : "tone-muted"),
          updateReady(device)
            ? h("button", {
              type: "button", class: "chip tone-warn chip-btn", text: "可更新",
              title: "打开插件与版本以更新 Worker",
              onClick: () => openDevicePlugins(device),
            })
            : null,
          h("button", {
            type: "button", class: "icon-btn more-btn device-settings-btn", "aria-label": "插件与版本", title: "插件与 Worker 版本",
            onClick: () => openDevicePlugins(device),
          }, pluginsIcon()),
          h("button", {
            type: "button", class: "icon-btn more-btn device-settings-btn", "aria-label": "设备设置", title: "同步与摘要设置",
            onClick: () => openDeviceSettings(device),
          }, settingsIcon()),
          deviceMenu));

    return h("article", { class: `device card${device.online ? "" : " offline"}` },
      head,
      h("div", { class: "device-meta" },
        h("span", { class: "muted", text: device.online ? "当前在线" : `上次在线 ${formatTime(device.lastSeenAt)}` }),
        !device.online
          ? h("button", {
            type: "button", class: "link small-note", text: "如何上线？",
            onClick: () => openDeviceSettings(device),
          })
          : null,
        harnessTags(device)),
      noteNode(device),
      projectList(device));
  });

  $("devices").replaceChildren(...cards);
  renderSessionIndex();
  syncSessionTitle();
  if (!cards.length) {
    $("devices").append(h("div", { class: "empty-devices card" },
      h("strong", { text: "还没有设备" }),
      h("p", { class: "muted", text: "点「新建设备」生成一条安装命令，在电脑或服务器的终端里运行即可接入。" })));
  }
}

function pluginsIcon(): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z", "M12 12l8-4.5M12 12v9M12 12L4 7.5"]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function settingsIcon(): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M4 7h10M18 7h2M4 17h4M12 17h8", "M16 5v4M10 15v4"]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/* ---------- session browser (modal) ---------- */

function browser(): HTMLDialogElement {
  return $("session-browser", "dialog");
}

function syncSessionTitle(): void {
  const target = state.sessions;
  if (!target) return;
  const device = state.catalog?.devices.find(entry => entry.workerId === target.workerId);
  $("sessions-title").textContent = target.label;
  browser().classList.toggle("is-offline", device ? !device.online : false);
}

/** Harnesses of the open project, as session-browser tabs. */
function sessionPlugins(): CatalogPlugin[] {
  const target = state.sessions;
  const device = target && state.catalog?.devices.find(entry => entry.workerId === target.workerId);
  const project = device && deviceProjects(device).find(entry => entry.path === target?.workspace);
  return project ? browsablePlugins(project).filter(plugin =>
    showProjectHarness(plugin, project.path, allSessions)) : [];
}

function setAccent(plugin: CatalogPlugin | undefined): void {
  const accent = plugin && accentStyle(plugin).style?.split(":")[1];
  if (accent) browser().style.setProperty("--harness-accent", accent);
  else browser().style.removeProperty("--harness-accent");
}

function renderSessionTabs(): void {
  const target = state.sessions;
  const slot = $("session-tabs");
  const plugins = target ? sessionPlugins() : [];
  slot.hidden = !plugins.length;
  if (!target || !plugins.length) {
    slot.replaceChildren();
    setAccent(undefined);
    return;
  }
  if (!plugins.some(plugin => plugin.id === target.pluginId)) {
    target.pluginId = plugins[0]!.id;
    listed = (allSessions ?? []).filter(session => belongs(session, target.pluginId));
    renderSessionList();
  }
  setAccent(plugins.find(plugin => plugin.id === target.pluginId));
  slot.replaceChildren(...plugins.map(plugin => {
    const count = (allSessions ?? []).filter(session => belongs(session, plugin.id)).length;
    return h("button", {
      type: "button", role: "tab", class: "harness-tab", "aria-selected": String(plugin.id === target.pluginId),
      ...accentStyle(plugin),
      onClick: () => selectSessionTab(plugin.id),
    }, pluginMark(plugin), h("span", { class: "harness-name", text: friendlyPluginName(plugin.id, plugin.harness?.label) }),
    h("span", { class: "harness-count", text: String(count) }));
  }));
}

function selectSessionTab(pluginId: string): void {
  const target = state.sessions;
  if (!target || target.pluginId === pluginId) return;
  target.pluginId = pluginId;
  lastTab.set(target.workerId, pluginId);
  listed = (allSessions ?? []).filter(session => belongs(session, pluginId));
  shown.delete("sessions");
  showList();
  renderSessionTabs();
  renderSessionMeta();
  renderSessionList();
}

function openSessions(device: CatalogDevice, project: Project, projectName: string): void {
  const deviceName = device.displayName || device.hostname;
  const plugins = browsablePlugins(project).filter(plugin => showProjectHarness(plugin, project.path));
  const remembered = lastTab.get(device.workerId);
  const plugin = plugins.find(entry => entry.id === remembered) ?? plugins[0];
  state.sessions = {
    workerId: device.workerId,
    pluginId: plugin?.id ?? "claude-code",
    workspace: project.path,
    label: `${deviceName} · ${projectName}`,
  };
  allSessions = undefined;
  listed = [];
  sessionsMeta = "";
  shown.delete("sessions");
  showList();
  renderSessionIndex();
  $("sessions-index").scrollTop = 0;
  clear($("session-list"));
  const node = browser();
  node.classList.remove("is-closing");
  if (!node.open) node.showModal();
  void loadSessions({ fresh: true });
  startLive();
}

export function closeSessions(): void {
  stopLive();
  state.sessions = null;
  clearExcerpt();
  closeDialogAnimated(browser(), { durationMs: 180 });
}

function clearExcerpt(): void {
  state.excerpt = null;
  expandedMessages.clear();
}

function showList(): void {
  clearExcerpt();
  $("session-pane").hidden = false;
  $("excerpt").hidden = true;
  $("excerpt-back").hidden = true;
  syncSessionTitle();
}

/* Live sync: while the browser is open it re-reads the device's session
   list (or the open session's new turns) every few seconds, and follows
   every center change through the events socket. Hidden tabs pause. */
function startLive(): void {
  stopLive();
  liveTimer = setInterval(() => {
    if (document.visibilityState !== "visible" || !state.sessions) return;
    if (state.excerpt) void loadExcerpt("live");
    else void loadSessions({ fresh: true, quiet: true });
  }, LIVE_MS);
}

function stopLive(): void {
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
}

function belongs(session: SessionEntry, pluginId: string): boolean {
  // Workers from before multi-harness support only had Claude Code.
  return session.pluginId === pluginId;
}

/** `fresh` asks the device itself rather than the center's short cache;
    `quiet` keeps the current rows on screen and re-renders only on change. */
export async function loadSessions(options: { fresh?: boolean; quiet?: boolean } = {}): Promise<void> {
  const target = state.sessions;
  if (!target) return;
  if (!options.quiet) {
    showText($("sessions-error"), "");
    $("sessions-meta").textContent = "加载中…";
  }
  const params = new URLSearchParams({ workerId: target.workerId, workspace: target.workspace });
  if (options.fresh) params.set("refresh", "1");
  try {
    const result = await fetchSessions(params);
    if (state.sessions !== target) return;
    const changed = allSessions === undefined || JSON.stringify(result.sessions) !== JSON.stringify(allSessions);
    allSessions = result.sessions;
    listed = allSessions.filter(session => belongs(session, target.pluginId));
    showText($("sessions-error"), "");
    // A cached list from an online device is just the center's short cache.
    const device = state.catalog?.devices.find(entry => entry.workerId === target.workerId);
    const online = device?.online ?? true;
    sessionsMeta = result.cached && !online ? `设备离线，显示 ${formatTime(result.fetchedAt)} 同步的列表` : "实时同步中";
    if (changed) {
      renderSessionTabs();
      // A live read has also updated the center's index. Refresh project marks
      // when the first or last session of an inherited workspace changes.
      if (!result.cached && device?.plugins.some(plugin => plugin.providerId && !plugin.disabled &&
          plugin.contexts?.some(context => context.path === target.workspace) &&
          showProjectHarness(plugin, target.workspace) !== showProjectHarness(plugin, target.workspace, allSessions))) {
        invalidate("catalog");
      }
    }
    renderSessionMeta();
    if (changed || !options.quiet) renderSessionList();
  } catch (error) {
    if (state.sessions !== target || options.quiet) return;
    $("sessions-meta").textContent = "";
    showText($("sessions-error"), errorText(error));
  }
}

/** Where the open list comes from (live, or the cache of an offline device). */
let sessionsMeta = "";

function renderSessionMeta(): void {
  if (sessionsMeta) $("sessions-meta").textContent = `共 ${listed.length} 个会话 · ${sessionsMeta}`;
}

function sessionRow(session: SessionEntry): HTMLElement {
  const title = cleanSessionTitle(session.title) || `会话 ${session.sessionId.slice(0, 8)}`;
  const updated = new Date(session.updatedAt);
  const localTime = Number.isNaN(updated.getTime()) ? session.updatedAt : sessionTimeDetails.format(updated);
  // The whole row opens the session.
  return h("li", { class: "session-row" },
    h("button", { type: "button", class: "session-open", onClick: () => openExcerpt(session) },
      h("span", { class: "session-head" },
        h("span", { class: "session-title", text: title }),
        h("time", { class: "muted", datetime: session.updatedAt, title: `最后更新 ${localTime}`, text: session.updatedAt === "unknown" ? "更新时间未知" : `更新 ${formatTime(session.updatedAt)}` }))));
}

function renderSessionList(): void {
  const list = $("session-list");
  const top = list.scrollTop;
  renderPaged(list, "sessions", listed, SESSION_PAGE, sessionRow);
  list.scrollTop = top;
  if (!listed.length) list.append(h("li", { class: "empty", text: "该项目暂无对话记录。" }));
}

export function setupSessionTools(): void {
  $("sessions-close").addEventListener("click", closeSessions);
  $("excerpt-back").addEventListener("click", showList);
  $("excerpt-more").addEventListener("click", () => void loadExcerpt(state.excerpt?.showingTail ? "start" : "next"));
  $("excerpt-append").addEventListener("submit", event => { event.preventDefault(); void sendSessionAppend(); });
  $("excerpt-append-task").addEventListener("click", () => {
    const id = state.excerpt?.appendTaskId;
    if (!id) return;
    closeSessions();
    openTaskDetail(id);
  });
  // Esc closes the native dialog; step back from a session first.
  closeOnBackdrop(browser(), closeSessions);
  browser().addEventListener("cancel", event => {
    event.preventDefault();
    if (state.excerpt) showList();
    else closeSessions();
  });
}

function openExcerpt(session: SessionEntry): void {
  clearExcerpt();
  const target = state.sessions;
  const pluginId = session.pluginId;
  const title = cleanSessionTitle(session.title) || `会话 ${session.sessionId.slice(0, 8)}`;
  const excerpt: ExcerptState = {
    sessionId: session.sessionId, pluginId, text: "", nextOffsetBytes: null, showingTail: false, loading: false,
  };
  state.excerpt = excerpt;
  $("session-pane").hidden = true;
  $("excerpt-back").hidden = false;
  $("excerpt").hidden = false;
  $("excerpt-title").textContent = title;
  clear($("excerpt-text"));
  $("excerpt-goal").hidden = true;
  $("excerpt-more").hidden = true;
  $("excerpt-meta").textContent = "加载中…";
  const device = state.catalog?.devices.find(device => device.workerId === target?.workerId);
  const plugin = device?.plugins.find(plugin => plugin.id === pluginId);
  $("excerpt-append").hidden = !(session.resumable && device?.online && !plugin?.disabled &&
    plugin?.capabilities.includes("session_append"));
  const input = $("excerpt-append-text", "textarea");
  input.value = "";
  input.disabled = false;
  $("excerpt-append-send", "button").disabled = false;
  $("excerpt-append-task").hidden = true;
  showText($("excerpt-append-feedback"), "");
  void loadExcerpt("latest");
  if (target && (plugin?.capabilities.includes("session_goal") || pluginId === "codex")) {
    void loadExcerptGoal(excerpt, target.workerId, target.workspace);
  }
}

async function sendSessionAppend(): Promise<void> {
  const excerpt = state.excerpt;
  const target = state.sessions;
  const input = $("excerpt-append-text", "textarea");
  const send = $("excerpt-append-send", "button");
  if (!excerpt || !target || $("excerpt-append").hidden || send.disabled || !input.value.trim()) return;
  const note = $("excerpt-append-feedback");
  const text = input.value;
  const requestId = excerpt.appendRequest?.text === text ? excerpt.appendRequest.requestId : crypto.randomUUID();
  excerpt.appendRequest = { requestId, text };
  input.disabled = send.disabled = true;
  showText(note, "正在提交…");
  note.className = "muted";
  try {
    const { taskId } = await postSessionAppend(excerpt.sessionId, {
      workerId: target.workerId, workspace: target.workspace, pluginId: excerpt.pluginId, requestId, text,
    });
    if (state.excerpt !== excerpt) return;
    excerpt.appendRequest = undefined;
    excerpt.appendTaskId = taskId;
    input.value = "";
    showText(note, "已提交到原会话");
    $("excerpt-append-task").hidden = false;
  } catch (error) {
    if (state.excerpt !== excerpt) return;
    note.className = "error";
    showText(note, errorText(error));
  } finally {
    if (state.excerpt === excerpt) input.disabled = send.disabled = false;
  }
}

const GOAL_STATUS: Readonly<Record<string, string>> = {
  active: "进行中", paused: "已暂停", completed: "已完成", blocked: "受阻", budgetLimited: "达到预算",
};

async function loadExcerptGoal(excerpt: ExcerptState, workerId: string, workspace: string): Promise<void> {
  try {
    const { goal } = await fetchSessionGoal(excerpt.sessionId, new URLSearchParams({ workerId, workspace, pluginId: excerpt.pluginId }));
    if (state.excerpt !== excerpt || !goal) return;
    const scroller = $("excerpt-scroll");
    const follow = excerptAtBottom(scroller);
    showText($("excerpt-goal-status"), GOAL_STATUS[goal.status] ?? goal.status);
    $("excerpt-goal-text").textContent = goal.objective;
    $("excerpt-goal").hidden = false;
    if (follow) scroller.scrollTop = scroller.scrollHeight;
  } catch {
    // Goal metadata is optional and never blocks reading the conversation.
  }
}

function excerptAtBottom(scroller: HTMLElement): boolean {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
}

function renderExcerptConversation(excerpt: ExcerptState): void {
  const turns = parseSessionTurns(excerpt.text, excerpt);
  const container = $("excerpt-text");
  const focusedToggleId = container.contains(document.activeElement) ? document.activeElement?.id : undefined;
  if (!turns.length) {
    container.replaceChildren(h("li", { class: "empty", text: "暂无可显示的对话内容。" }));
    return;
  }
  const checks: Array<() => void> = [];
  const nodes = turns.map((turn, index) => {
    const id = `excerpt-message-${index}`;
    const expanded = expandedMessages.has(index);
    const body = turn.role === "assistant"
      ? h("div", { class: `md-content excerpt-message-body${expanded ? "" : " is-collapsed"}`, id }, renderMarkdown(turn.text))
      : h("div", { class: `excerpt-message-body${expanded ? "" : " is-collapsed"}`, id, text: turn.text });
    const toggle = h("button", {
      type: "button", class: "link excerpt-message-toggle", id: `${id}-toggle`, "aria-controls": id, hidden: true,
      text: expanded ? "收起消息" : "展开消息", "aria-expanded": String(expanded),
    });
    toggle.addEventListener("click", () => {
      const next = !expandedMessages.has(index);
      if (next) expandedMessages.add(index);
      else expandedMessages.delete(index);
      body.classList.toggle("is-collapsed", !next);
      toggle.textContent = next ? "收起消息" : "展开消息";
      toggle.setAttribute("aria-expanded", String(next));
    });
    checks.push(() => {
      const wasExpanded = !body.classList.contains("is-collapsed");
      if (wasExpanded) body.classList.add("is-collapsed");
      const overflow = body.scrollHeight > body.clientHeight + 2;
      if (wasExpanded) body.classList.remove("is-collapsed");
      toggle.hidden = !overflow;
    });
    return h("li", { class: `message role-${turn.role}` },
      h("div", { class: "message-meta" }, h("span", { class: "who", text: turn.role === "user" ? "用户" : "助手" })),
      h("div", { class: "message-text excerpt-message-content" }, body, toggle));
  });
  container.replaceChildren(...nodes);
  checks.forEach(check => check());
  if (focusedToggleId) document.getElementById(focusedToggleId)?.focus({ preventScroll: true });
}

async function loadExcerpt(read: "latest" | "start" | "next" | "live"): Promise<void> {
  const target = state.sessions;
  const excerpt = state.excerpt;
  if (!target || !excerpt || excerpt.loading) return;
  const plugin = state.catalog?.devices.find(d => d.workerId === target.workerId)?.plugins.find(p => p.id === excerpt.pluginId);
  if (plugin?.providerId && !plugin.capabilities.includes("session_read")) {
    $("excerpt-meta").textContent = $("excerpt-append").hidden
      ? "此助手不提供历史消息" : "可以继续对话，但此助手不提供历史消息";
    $("excerpt-text").textContent = "会话 ID  " + excerpt.sessionId;
    return;
  }
  const live = read === "live";
  const tail = read === "latest" || (live && excerpt.showingTail);
  const offset = read === "start" ? 0 : excerpt.nextOffsetBytes;
  const scroller = $("excerpt-scroll");
  const more = $("excerpt-more", "button");
  // A truncated tail has no portable forward offset. Refresh it only while
  // the reader is following the end, since earlier messages may roll out.
  if (live && (tail ? !excerptAtBottom(scroller) : !more.hidden)) return;
  if (!tail && offset === null) return;

  excerpt.loading = true;
  more.disabled = true;
  if (!live) showText($("excerpt-error"), "");
  const params = new URLSearchParams({ workerId: target.workerId, workspace: target.workspace, pluginId: excerpt.pluginId });
  if (tail) params.set("tail", "1");
  else params.set("offset", String(offset));
  try {
    const result = await fetchSessionExcerpt(excerpt.sessionId, params);
    if (state.excerpt !== excerpt || (live && tail && !excerptAtBottom(scroller))) return;
    const prevTop = scroller.scrollTop;
    const follow = read === "latest" || (live && excerptAtBottom(scroller));
    const replace = tail || read === "start";
    const text = replace || !excerpt.text ? result.excerpt
      : result.excerpt ? `${excerpt.text}\n${result.excerpt}` : excerpt.text;
    // For legacy Claude transcripts, a tail read has reached the end even
    // when some of the beginning was omitted.
    const truncated = !tail && result.truncated;
    const changed = text !== excerpt.text || result.sourceFormat !== excerpt.sourceFormat || truncated !== excerpt.truncated;
    if (read === "start" || (tail && !text.startsWith(excerpt.text))) expandedMessages.clear();
    excerpt.text = text;
    excerpt.sourceFormat = result.sourceFormat;
    excerpt.truncated = truncated;
    excerpt.nextOffsetBytes = result.nextOffsetBytes ?? null;
    excerpt.showingTail = tail && result.truncated;

    renderExcerptMeta(excerpt, result);
    more.textContent = excerpt.showingTail ? "从头查看" : "加载更多对话";
    more.hidden = !excerpt.showingTail && !(truncated && Number.isSafeInteger(excerpt.nextOffsetBytes) &&
      excerpt.nextOffsetBytes !== null && excerpt.nextOffsetBytes > (offset ?? -1));
    if (!live || changed) {
      renderExcerptConversation(excerpt);
      scroller.scrollTop = follow ? scroller.scrollHeight : read === "start" ? 0 : prevTop;
    }
  } catch (error) {
    if (state.excerpt !== excerpt || live) return;
    if (read === "latest") $("excerpt-meta").textContent = "";
    showText($("excerpt-error"), errorText(error));
  } finally {
    excerpt.loading = false;
    if (state.excerpt === excerpt) more.disabled = false;
  }
}

function renderExcerptMeta(excerpt: ExcerptState, result: SessionReadResult): void {
  let label = result.truncated ? "已加载部分内容" : "全部内容";
  const byteOffsets = result.offsetUnit === "bytes" ||
    (result.offsetUnit === undefined && (result.sourceFormat === "claude-code-jsonl" || result.sourceFormat.endsWith("-jsonl")));
  if (excerpt.showingTail) label = "最新消息";
  else if (byteOffsets) {
    const total = formatBytes(result.totalBytes);
    label = result.truncated ? `已加载 ${formatBytes(excerptProgress(result))} / ${total}` : `全部内容 · ${total}`;
  }
  $("excerpt-meta").textContent = label;
}

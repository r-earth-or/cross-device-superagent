/* Codex-style multi-tab right split pane. Each open tab keeps its own persistent
   DOM panel (preserving iframe state & scroll position across tab switches) and
   web ports allocate dedicated HTTPS/HTTP dynamic origin ports with WebSocket
   support via POST /console/proxy/open. */

import { classifyFilePath, fileBaseName, fileServeUrl, type PreviewTarget } from "./core.js";
import { $, ApiError, get, h, svgIcon } from "./dom.js";
import { fetchFsList, fetchFsRoots, postOpenProxy } from "./api.js";
import { createFileTree, searchScopes } from "./filetree.js";
import { errorText } from "./feedback.js";
import { renderMarkdown, renderMermaidInto } from "./markdown.js";
import { hideSurface, showSurface } from "./motion.js";
import { setupSelectMenu } from "./select-menu.js";
import { state } from "./state.js";

const SPLIT_RATIO_KEY = "superagent.splitRatio";

type FilesSpec = { kind: "files"; workerId: string; reveal?: string };
type TabSpec = PreviewTarget | FilesSpec | { kind: "launcher" };

interface OpenTab {
  id: string;
  key: string;
  title: string;
  target: TabSpec;
  panel: HTMLElement;
  body: HTMLElement;
  downloadHref?: string;
  downloadName?: string;
  externalHref?: string;
  reload(): void;
  /** Refresh the device choices when the catalog changes. */
  refreshDevices?(): void;
}

interface DocxPreviewPayload {
  name: string;
  size: number;
  html: string;
}

const ALLOWED_DOCX_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "strong", "b", "em", "i", "u", "s", "sub", "sup",
  "code", "pre", "blockquote", "br", "hr", "span", "div", "a", "img",
]);

function sanitizeDocxNode(source: Node): Node | null {
  if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.textContent ?? "");
  if (source.nodeType !== Node.ELEMENT_NODE) return null;
  const el = source as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "iframe" || tag === "object" || tag === "embed") return null;
  if (!ALLOWED_DOCX_TAGS.has(tag)) {
    const frag = document.createDocumentFragment();
    for (const child of el.childNodes) {
      const cloned = sanitizeDocxNode(child);
      if (cloned) frag.append(cloned);
    }
    return frag;
  }
  const out = document.createElement(tag);
  if (tag === "a") {
    const href = el.getAttribute("href") ?? "";
    if (/^(?:https?:|mailto:|#)/i.test(href)) {
      out.setAttribute("href", href);
      out.setAttribute("target", "_blank");
      out.setAttribute("rel", "noopener noreferrer");
    }
  } else if (tag === "img") {
    const src = el.getAttribute("src") ?? "";
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,/i.test(src)) {
      out.setAttribute("src", src);
      out.setAttribute("alt", el.getAttribute("alt") ?? "");
    } else {
      return null;
    }
  } else if (tag === "td" || tag === "th") {
    const colspan = el.getAttribute("colspan");
    const rowspan = el.getAttribute("rowspan");
    if (colspan && /^\d+$/.test(colspan)) out.setAttribute("colspan", colspan);
    if (rowspan && /^\d+$/.test(rowspan)) out.setAttribute("rowspan", rowspan);
  }
  for (const child of el.childNodes) {
    const cloned = sanitizeDocxNode(child);
    if (cloned) out.append(cloned);
  }
  return out;
}

const tabs: OpenTab[] = [];
let activeTabId: string | null = null;
let paneOpen = false;
let tabSeq = 0;
let switchToDialogue: (() => void) | null = null;

function specKey(spec: TabSpec): string {
  if (spec.kind === "launcher") return `launcher:${++tabSeq}`;
  if (spec.kind === "web") return `web:${spec.workerId}:${spec.port}`;
  if (spec.kind === "file") return `file:${spec.workerId}:${spec.path}`;
  if (spec.kind === "files") return `files:${spec.workerId}`;
  return `mermaid:${spec.code}`;
}

function specTitle(spec: TabSpec): string {
  if (spec.kind === "launcher") return "新建";
  if (spec.kind === "web") return spec.title || `${spec.workerId}:${spec.port}`;
  if (spec.kind === "file") return spec.title || fileBaseName(spec.path);
  if (spec.kind === "files") return `文件 · ${deviceLabel(spec.workerId)}`;
  return spec.title || "图表";
}

interface DeviceChoice { id: string; label: string; online: boolean }

/** Devices the pane can browse: every registered Worker, then the center's own workspace. */
function deviceChoices(): DeviceChoice[] {
  const workers = state.overview?.workers ?? [];
  return [
    ...workers.map(w => ({ id: w.workerId, label: w.displayName || w.hostname, online: w.online })),
    { id: "center", label: "主工作区", online: true },
  ];
}

function deviceLabel(workerId: string): string {
  return deviceChoices().find(choice => choice.id === workerId)?.label ?? workerId;
}

let launcherDevice: string | null = null;

function defaultDevice(): string {
  const choices = deviceChoices();
  if (launcherDevice && choices.some(choice => choice.id === launcherDevice)) return launcherDevice;
  return choices.find(choice => choice.id !== "center" && choice.online)?.id ?? "center";
}

/** What the launcher's single input means: a port or local URL, a path, or a file search. */
function parseLauncherInput(raw: string): { kind: "web"; port: number; path: string } | { kind: "path"; path: string } | { kind: "search"; query: string } | null {
  const text = raw.trim();
  if (!text) return null;
  const web = /^(\d{1,5})(\/.*)?$/.exec(text)
    ?? /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(\/.*)?$/i.exec(text);
  const port = web ? Number(web[1]) : 0;
  if (web && port >= 1 && port <= 65535) return { kind: "web", port, path: web[2] || "/" };
  if (text.startsWith("/") || text === "~" || text.startsWith("~/")) return { kind: "path", path: text };
  return { kind: "search", query: text };
}

function fileDeviceOptions(current: string): { value: string; label: string }[] {
  const options = deviceChoices().map(choice => ({
    value: choice.id, label: choice.online ? choice.label : `${choice.label}（离线）`,
  }));
  if (!options.some(option => option.value === current)) options.unshift({ value: current, label: `${current}（离线）` });
  return options;
}

export function syncPreviewDevices(): void {
  for (const tab of tabs) tab.refreshDevices?.();
}

function updateToggleUi(instant = false): void {
  $("view-dialogue").classList.toggle("preview-open", paneOpen);
  const pane = $("preview-pane");
  const handle = $("split-handle");
  if (paneOpen) {
    showSurface(handle, { instant });
    showSurface(pane, { instant });
  } else {
    hideSurface(handle, { durationMs: 240, instant });
    hideSurface(pane, { durationMs: 260, instant });
  }
  const toggleBtn = $("preview-toggle", "button");
  toggleBtn.setAttribute("aria-expanded", String(paneOpen));
  toggleBtn.classList.toggle("is-active", paneOpen);
  pane.inert = !paneOpen;
}

function syncHeaderControls(tab: OpenTab | null): void {
  const reloadBtn = $("preview-reload");
  const dl = $("preview-download") as HTMLAnchorElement;
  const ext = $("preview-external") as HTMLAnchorElement;
  if (!tab || tab.target.kind === "launcher" || (tab.target.kind === "files" && !tab.downloadHref)) {
    reloadBtn.hidden = !tab || tab.target.kind === "launcher";
    dl.hidden = true;
    dl.removeAttribute("href");
    ext.hidden = true;
    ext.removeAttribute("href");
    return;
  }
  reloadBtn.hidden = false;
  if (tab.downloadHref) {
    dl.href = tab.downloadHref;
    if (tab.downloadName) dl.setAttribute("download", tab.downloadName);
    dl.hidden = false;
  } else {
    dl.removeAttribute("href");
    dl.hidden = true;
  }
  if (tab.externalHref) {
    ext.href = tab.externalHref;
    ext.hidden = false;
  } else {
    ext.removeAttribute("href");
    ext.hidden = true;
  }
}

function renderTabStrip(): void {
  const strip = $("preview-tabs");
  const nodes = tabs.map(tab => {
    const active = tab.id === activeTabId;
    return h("div", { class: `preview-tab-chip${active ? " is-active" : ""}`, role: "presentation" },
      h("button", {
        type: "button",
        role: "tab",
        class: "preview-tab-btn",
        "aria-selected": String(active),
        title: tab.title,
        text: tab.title,
        onClick: () => activateTab(tab.id),
      }),
      h("button", {
        type: "button",
        class: "preview-tab-close",
        "aria-label": `关闭 ${tab.title}`,
        title: "关闭标签",
        text: "×",
        onClick: (event: Event) => {
          event.stopPropagation();
          closeTab(tab.id);
        },
      }));
  });
  strip.replaceChildren(...nodes);
}

function activateTab(tabId: string): void {
  activeTabId = tabId;
  let activeTab: OpenTab | null = null;
  for (const tab of tabs) {
    const match = tab.id === tabId;
    tab.panel.hidden = !match;
    if (match) activeTab = tab;
  }
  renderTabStrip();
  syncHeaderControls(activeTab);
}

function closeTab(tabId: string): void {
  const idx = tabs.findIndex(t => t.id === tabId);
  if (idx < 0) return;
  const [removed] = tabs.splice(idx, 1);
  removed?.panel.remove();
  if (activeTabId === tabId) {
    const next = tabs[idx] ?? tabs[idx - 1] ?? null;
    if (next) activateTab(next.id);
    else {
      activeTabId = null;
      openTab({ kind: "launcher" });
    }
  } else {
    renderTabStrip();
  }
}

async function renderWebIntoTab(tab: OpenTab, target: Extract<PreviewTarget, { kind: "web" }>): Promise<void> {
  const { body } = tab;
  const pathInput = h("input", {
    type: "text", class: "tab-path-input", value: target.path || "/",
    placeholder: "/", "aria-label": "应用路径",
  });
  const originLabel = h("span", { class: "muted tab-origin-label", text: `${target.workerId}:${target.port}` });
  const barForm = h("form", { class: "preview-bar-form", method: "post", action: "#" },
    originLabel,
    pathInput,
    h("button", { type: "submit", class: "small", text: "前往" }));
  const contentBox = h("div", { class: "tab-frame-wrap" },
    h("p", { class: "muted preview-loading", text: "正在建立加密端口隧道…" }));

  body.replaceChildren(h("div", { class: "preview-bar" }, barForm), contentBox);

  const loadSlot = async (subPath: string) => {
    contentBox.replaceChildren(h("p", { class: "muted preview-loading", text: "正在连接端口…" }));
    try {
      const slot = await postOpenProxy(target.workerId, target.port, subPath);
      tab.externalHref = slot.origin + subPath;
      originLabel.textContent = `${target.workerId}:${target.port} → :${slot.allocatedPort ?? "https"}`;
      if (activeTabId === tab.id) syncHeaderControls(tab);
      const frame = h("iframe", {
        class: "preview-frame",
        src: slot.url,
        title: `${target.workerId}:${target.port}`,
        sandbox: "allow-scripts allow-forms allow-same-origin allow-popups allow-downloads allow-modals",
      });
      contentBox.replaceChildren(frame);
    } catch (err) {
      const msg = err instanceof ApiError ? errorText(err) : String(err);
      contentBox.replaceChildren(h("div", { class: "preview-empty" }, h("div", { class: "error", text: `端口转发受限或失败：${msg}` })));
    }
  };

  barForm.addEventListener("submit", event => {
    event.preventDefault();
    const raw = pathInput.value.trim() || "/";
    const nextPath = raw.startsWith("/") ? raw : `/${raw}`;
    target.path = nextPath;
    void loadSlot(nextPath);
  });

  tab.reload = () => void loadSlot(target.path || "/");
  void loadSlot(target.path || "/");
}

function fileReadErrorText(status: number, payload: { error?: string } | null): string {
  if (status === 404) return "文件不存在，可能已被移动或删除";
  if (status === 503) return "目标设备当前离线，无法读取文件";
  if (status === 403) return "没有权限读取该文件";
  if (status === 413) return "文件过大，超出在线预览限制";
  return errorText(new ApiError(status, payload));
}

async function renderFileIntoTab(tab: OpenTab, target: Extract<PreviewTarget, { kind: "file" }>, body: HTMLElement = tab.body): Promise<void> {
  const name = target.title || fileBaseName(target.path);
  const inlineUrl = fileServeUrl(target.workerId, target.path);
  const downloadUrl = fileServeUrl(target.workerId, target.path, { download: true });

  tab.downloadHref = downloadUrl;
  tab.downloadName = name;
  tab.externalHref = inlineUrl;
  if (activeTabId === tab.id) syncHeaderControls(tab);

  if (target.fileKind === "image") {
    const img = h("img", { src: inlineUrl, alt: name, class: "preview-image" });
    img.addEventListener("click", () => img.classList.toggle("is-actual"));
    body.replaceChildren(
      h("div", { class: "preview-image-wrap" }, img),
      h("p", { class: "muted preview-tip", text: "点击图片可在适应窗口与原始尺寸之间切换。" }));
    return;
  }

  if (target.fileKind === "pdf") {
    body.replaceChildren(h("iframe", { class: "preview-frame", src: inlineUrl, title: name }));
    return;
  }

  if (target.fileKind === "docx") {
    body.replaceChildren(h("p", { class: "muted preview-loading", text: "正在加载文档…" }));
    try {
      const payload = await get<DocxPreviewPayload>(fileServeUrl(target.workerId, target.path, { previewDocx: true }));
      const parsed = new DOMParser().parseFromString(payload.html || "", "text/html");
      const doc = h("article", { class: "preview-doc docx-body" });
      for (const child of parsed.body.childNodes) {
        const sanitized = sanitizeDocxNode(child);
        if (sanitized) doc.append(sanitized);
      }
      if (!doc.childNodes.length) doc.append(h("p", { class: "muted", text: "（文档为空，可点击上方下载）" }));
      body.replaceChildren(doc);
    } catch (err) {
      const msg = err instanceof ApiError ? fileReadErrorText(err.status, err.payload) : String(err);
      body.replaceChildren(h("div", { class: "error", text: `Word 预览失败：${msg}` }));
    }
    return;
  }

  if (target.fileKind === "markdown" || target.fileKind === "text") {
    body.replaceChildren(h("p", { class: "muted preview-loading", text: "正在加载内容…" }));
    try {
      const response = await fetch(inlineUrl, { credentials: "same-origin" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(fileReadErrorText(response.status, payload));
      }
      const text = await response.text();
      if (target.fileKind === "markdown") {
        const doc = h("article", { class: "preview-doc md-content" });
        doc.append(renderMarkdown(text));
        body.replaceChildren(doc);
      } else {
        const copyBtn = h("button", { type: "button", class: "secondary small", text: "复制全文" });
        copyBtn.addEventListener("click", () => {
          void navigator.clipboard?.writeText(text).then(() => {
            copyBtn.textContent = "已复制";
            setTimeout(() => { copyBtn.textContent = "复制全文"; }, 1400);
          }).catch(() => {});
        });
        body.replaceChildren(
          h("div", { class: "preview-code-wrap" },
            h("div", { class: "md-block-head" }, h("span", { class: "md-lang", text: name }), copyBtn),
            h("pre", { class: "preview-code" }, h("code", { text }))));
      }
    } catch (err) {
      body.replaceChildren(h("div", { class: "error", text: `读取失败：${err instanceof Error ? err.message : String(err)}` }));
    }
    return;
  }

  body.replaceChildren(
    h("div", { class: "preview-empty" },
      h("h3", { text: name }),
      h("p", { class: "muted", text: "暂不支持在线预览该格式，请下载后查看。" }),
      h("a", { class: "btn-link", href: downloadUrl, download: name, text: "下载文件" })));
}

const LAUNCHER_SEARCH_MS = 250;

/* Codex-style new tab: pick a device, then one box that searches its files
   or opens a port / path, and cards for what can be opened. */
function renderLauncherIntoTab(tab: OpenTab): void {
  let device = defaultDevice();
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const chips = h("div", { class: "launcher-devices", role: "radiogroup", "aria-label": "目标设备" });
  const drawChips = () => {
    const choices = deviceChoices();
    if (!choices.some(choice => choice.id === device)) device = defaultDevice();
    chips.replaceChildren(...choices.map(choice => h("button", {
      type: "button", role: "radio", class: `launcher-device${choice.online ? "" : " is-offline"}`,
      "aria-checked": String(choice.id === device), title: choice.online ? "" : "离线",
      onClick: () => {
        device = choice.id;
        launcherDevice = device;
        drawChips();
        if (input.value.trim()) schedule();
      },
    }, h("span", { class: "launcher-dot", "aria-hidden": "true" }), h("span", { text: choice.label }))));
  };

  const input = h("input", {
    type: "text", class: "launcher-input", autocomplete: "off", spellcheck: "false",
    placeholder: "搜索文件，或输入端口 / 路径", "aria-label": "搜索文件，或输入端口 / 路径",
  });
  const results = h("ul", { class: "launcher-results", hidden: true });
  const form = h("form", { class: "launcher-search", method: "post", action: "#" },
    svgIcon("M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z M15.5 15.5 20 20"), input);

  const openWeb = (port: number, path: string) => replaceTabTarget(tab, { kind: "web", workerId: device, port, path });
  const openPath = (path: string) => {
    const looksLikeFile = !path.endsWith("/") && path !== "/" && path !== "~" &&
      (classifyFilePath(path) !== "binary" || /\/[^/.]+\.[^/]+$/.test(path));
    if (looksLikeFile) replaceTabTarget(tab, { kind: "file", workerId: device, path, fileKind: classifyFilePath(path) });
    else replaceTabTarget(tab, { kind: "files", workerId: device, reveal: path.replace(/\/+$/, "") || "/" });
  };

  const hint = (text: string, action?: () => void) => {
    results.hidden = false;
    results.replaceChildren(h("li", {}, action
      ? h("button", { type: "button", class: "launcher-result", onClick: action }, h("span", { class: "launcher-result-name", text }))
      : h("span", { class: "muted launcher-result-note", text })));
  };

  async function searchFiles(query: string): Promise<void> {
    const mine = ++seq;
    hint("搜索中…");
    try {
      const { roots } = await fetchFsRoots(device);
      const settled = await Promise.allSettled(searchScopes(roots).map(root => fetchFsList(device, root.path, query)));
      if (mine !== seq) return;
      const files = settled.flatMap(outcome => outcome.status === "fulfilled" ? outcome.value.listing.entries : [])
        .filter(entry => entry.kind === "file")
        .sort((a, b) => a.path.length - b.path.length)
        .slice(0, 12);
      if (!files.length) {
        const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
        hint(failed ? `搜索失败：${errorText(failed.reason)}` : "没有匹配的文件");
        return;
      }
      results.replaceChildren(...files.map(entry => h("li", {},
        h("button", {
          type: "button", class: "launcher-result",
          onClick: () => replaceTabTarget(tab, { kind: "file", workerId: device, path: entry.path, fileKind: classifyFilePath(entry.path) }),
        },
        h("span", { class: "launcher-result-name", text: entry.name }),
        h("span", { class: "muted launcher-result-path", text: entry.path })))));
    } catch (error) {
      if (mine === seq) hint(`搜索失败：${errorText(error)}`);
    }
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    const parsed = parseLauncherInput(input.value);
    seq++;
    if (!parsed) {
      results.hidden = true;
      return;
    }
    if (parsed.kind === "web") {
      hint(`打开网页 ${deviceLabel(device)} 的端口 ${parsed.port}${parsed.path === "/" ? "" : parsed.path}`, () => openWeb(parsed.port, parsed.path));
      return;
    }
    if (parsed.kind === "path") {
      hint(`打开 ${parsed.path}`, () => openPath(parsed.path));
      return;
    }
    timer = setTimeout(() => void searchFiles(parsed.query), LAUNCHER_SEARCH_MS);
  }

  input.addEventListener("input", schedule);
  form.addEventListener("submit", event => {
    event.preventDefault();
    (results.querySelector(".launcher-result") as HTMLButtonElement | null)?.click();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      (results.querySelector(".launcher-result") as HTMLButtonElement | null)?.focus();
    }
  });

  const card = (label: string, icon: string, onClick: () => void) => h("button", { type: "button", class: "launcher-card", onClick },
    svgIcon(icon), h("span", { text: label }));

  drawChips();
  tab.refreshDevices = drawChips;
  tab.body.replaceChildren(
    h("div", { class: "launcher" },
      chips,
      h("div", { class: "launcher-search-wrap" }, form, results),
      h("div", { class: "launcher-section" }, h("span", { text: "打开" })),
      h("div", { class: "launcher-cards" },
        card("文件", "M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z",
          () => replaceTabTarget(tab, { kind: "files", workerId: device })),
        card("网页端口", "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z M3 12h18 M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z",
          () => {
            input.value = "";
            input.placeholder = "输入端口，例如 5173 或 3000/path";
            input.setAttribute("aria-label", "输入网页端口或路径");
            schedule();
            input.focus();
          }))));
  setTimeout(() => input.focus(), 0);
}

/* Files tab: the device's tree on the left, the chosen file on the right. */
function renderFilesIntoTab(tab: OpenTab, spec: FilesSpec): void {
  const viewer = h("section", { class: "files-viewer" },
    h("div", { class: "preview-empty files-placeholder" },
      h("p", { class: "muted", text: "在左侧选择文件预览" })));
  const deviceSelect = h("div", { class: "select-menu files-device", id: `files-device-${tab.id}` });
  const updateDeviceSelect = setupSelectMenu(deviceSelect, "选择设备", fileDeviceOptions(spec.workerId), spec.workerId, value => {
    launcherDevice = value;
    replaceTabTarget(tab, { kind: "files", workerId: value });
  });
  tab.refreshDevices = () => updateDeviceSelect(fileDeviceOptions(spec.workerId), spec.workerId);
  const tree = createFileTree({
    workerId: spec.workerId,
    ...(spec.reveal ? { reveal: spec.reveal } : {}),
    onOpenFile: entry => {
      const target = { kind: "file" as const, workerId: spec.workerId, path: entry.path, fileKind: classifyFilePath(entry.path), title: entry.name };
      viewer.replaceChildren();
      const body = h("div", { class: "files-viewer-body" });
      viewer.append(h("div", { class: "files-viewer-head" },
        h("span", { class: "files-viewer-path", title: entry.path, text: `\u2066${entry.path}\u2069` })), body);
      void renderFileIntoTab(tab, target, body);
      shownFile = target;
    },
  });
  let shownFile: Extract<PreviewTarget, { kind: "file" }> | null = null;
  tree.element.prepend(h("div", { class: "files-device-row" }, deviceSelect));
  tab.reload = () => {
    tree.reload();
    const body = viewer.querySelector<HTMLElement>(".files-viewer-body");
    if (shownFile && body) void renderFileIntoTab(tab, shownFile, body);
  };
  tab.body.replaceChildren(h("div", { class: "files-view" }, tree.element, viewer));
}

function renderTabBody(tab: OpenTab): void {
  const spec = tab.target;
  tab.refreshDevices = undefined;
  if (spec.kind === "launcher") {
    tab.reload = () => renderLauncherIntoTab(tab);
    renderLauncherIntoTab(tab);
  } else if (spec.kind === "files") {
    renderFilesIntoTab(tab, spec);
  } else if (spec.kind === "web") {
    void renderWebIntoTab(tab, spec);
  } else if (spec.kind === "file") {
    tab.reload = () => void renderFileIntoTab(tab, spec);
    void renderFileIntoTab(tab, spec);
  } else {
    const container = h("div", { class: "preview-mermaid" });
    tab.body.replaceChildren(container);
    tab.reload = () => void renderMermaidInto(container, spec.code);
    void renderMermaidInto(container, spec.code);
  }
}

function replaceTabTarget(tab: OpenTab, target: PreviewTarget | FilesSpec): void {
  const nextKey = specKey(target);
  const existing = tabs.find(t => t.id !== tab.id && t.key === nextKey);
  if (existing) {
    closeTab(tab.id);
    activateTab(existing.id);
    return;
  }
  tab.key = nextKey;
  tab.title = specTitle(target);
  tab.target = target;
  tab.downloadHref = undefined;
  tab.downloadName = undefined;
  tab.externalHref = undefined;
  tab.refreshDevices = undefined;
  renderTabStrip();
  syncHeaderControls(tab);
  renderTabBody(tab);
}

function openTab(spec: TabSpec): void {
  const key = specKey(spec);
  if (spec.kind !== "launcher") {
    const existing = tabs.find(t => t.key === key);
    if (existing) {
      activateTab(existing.id);
      if (spec.kind === "web" && spec.path && existing.target.kind === "web" && spec.path !== existing.target.path) {
        existing.target.path = spec.path;
        existing.reload();
      }
      return;
    }
  }

  const body = h("div", { class: "preview-body" });
  const panel = h("div", { class: "preview-tab-panel" }, body);
  const tab: OpenTab = {
    id: `tab-${++tabSeq}`,
    key,
    title: specTitle(spec),
    target: spec,
    panel,
    body,
    reload: () => {},
  };
  tabs.push(tab);
  $("preview-panels").append(panel);
  renderTabBody(tab);
  activateTab(tab.id);
}

export function openPreview(target?: PreviewTarget): void {
  paneOpen = true;
  if (state.view !== "dialogue" && switchToDialogue) switchToDialogue();
  updateToggleUi();
  if (target) {
    openTab(target);
  } else if (!tabs.length) {
    openTab({ kind: "launcher" });
  } else if (activeTabId) {
    activateTab(activeTabId);
  }
}

export function closePreview(): void {
  if (!paneOpen) return;
  if ($("preview-pane").contains(document.activeElement)) $("preview-toggle").focus();
  paneOpen = false;
  updateToggleUi();
}

export function setupPreview(onShowDialogue: () => void): void {
  switchToDialogue = onShowDialogue;
  try {
    const savedRatio = Number(sessionStorage.getItem(SPLIT_RATIO_KEY));
    if (Number.isFinite(savedRatio) && savedRatio >= 28 && savedRatio <= 72) {
      $("view-dialogue").style.setProperty("--split-ratio", `${savedRatio}%`);
    }
  } catch {
    // ignore
  }

  $("preview-toggle").addEventListener("click", () => {
    if (paneOpen) closePreview();
    else openPreview();
  });
  $("preview-new-tab").addEventListener("click", () => {
    paneOpen = true;
    updateToggleUi();
    openTab({ kind: "launcher" });
  });
  $("preview-close").addEventListener("click", closePreview);
  $("preview-reload").addEventListener("click", () => {
    const active = tabs.find(t => t.id === activeTabId);
    active?.reload();
  });

  const handle = $("split-handle");
  handle.addEventListener("pointerdown", downEvent => {
    downEvent.preventDefault();
    const container = $("view-dialogue");
    handle.setPointerCapture(downEvent.pointerId);
    container.classList.add("is-resizing");

    const onMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      if (!rect.width) return;
      const rightPct = ((rect.right - moveEvent.clientX) / rect.width) * 100;
      const clamped = Math.max(28, Math.min(72, Math.round(rightPct * 10) / 10));
      container.style.setProperty("--split-ratio", `${clamped}%`);
      try {
        sessionStorage.setItem(SPLIT_RATIO_KEY, String(clamped));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      container.classList.remove("is-resizing");
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });

  updateToggleUi(true);
}

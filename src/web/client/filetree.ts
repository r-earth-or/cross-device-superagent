/* File tree for one real directory, with lazy expansion and a search view. */

import { formatBytes } from "./core.js";
import { ApiError, h, svgIcon } from "./dom.js";
import { errorText } from "./feedback.js";
import { fetchFsList, fetchFsRoots } from "./api.js";
import type { FsEntry, FsListing } from "./types.js";

export interface FileTreeOptions {
  workerId: string;
  /** Start in this directory instead of the device home or center workspace. */
  reveal?: string;
  onOpenFile(entry: { path: string; name: string }): void;
}

export interface FileTree {
  element: HTMLElement;
  /** Re-read every expanded folder. */
  reload(): void;
  /** Mark a file as the one shown. */
  select(path: string | null): void;
  focusSearch(): void;
}

const SEARCH_DEBOUNCE_MS = 250;
const EXPAND_BATCH_SIZE = 4;
const EXPAND_MAX_FOLDERS = 100;
const EXPAND_MAX_ENTRIES = 6000;
const EXPAND_MAX_DEPTH = 12;
const EXPAND_SKIP = new Set([".git", "node_modules", ".venv", "__pycache__"]);

/**
 * Where a search looks. A root that holds several other declared roots (a
 * home or work folder collecting the projects) is left out: the bounded
 * search would spend its budget there before reaching the projects, which
 * are searched on their own anyway. The home folder ("~") is searched only
 * when nothing else is declared.
 */
export function searchScopes<T extends { path: string }>(roots: T[]): T[] {
  const named = roots.filter(root => root.path !== "~");
  const inside = (child: string, parent: string) => child !== parent && child.startsWith(`${parent.replace(/\/+$/, "")}/`);
  const scopes = named.filter(root => named.filter(other => inside(other.path, root.path)).length < 2);
  return scopes.length ? scopes : roots;
}

function folderIcon(open: boolean): SVGElement {
  return svgIcon(open
    ? "M3 18V6a2 2 0 0 1 2-2h4l2 3h7a2 2 0 0 1 2 2v1M3 18l2.2-6.6A2 2 0 0 1 7.1 10h13.4a1 1 0 0 1 .95 1.32l-2.25 6.8A2 2 0 0 1 17.3 20H5a2 2 0 0 1-2-2Z"
    : "M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z");
}

function fileIcon(): SVGElement {
  return svgIcon("M6 4a1 1 0 0 1 1-1h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1Z M14 3v5h4 M9 12h6 M9 16h6");
}

export function createFileTree(options: FileTreeOptions): FileTree {
  const { workerId } = options;
  const expanded = new Set<string>();
  const bulkListings = new Map<string, FsListing>();
  let expanding = false;
  let expansionSeq = 0;
  let selectedPath: string | null = null;
  let root: FsListing | null = null;
  let rootSeq = 0;
  let searchSeq = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;

  const search = h("input", {
    type: "search", class: "files-search", placeholder: "搜索文件", "aria-label": "搜索文件", autocomplete: "off", disabled: true,
  });
  const rootPath = h("span", { class: "files-root-path muted", hidden: true });
  const hiddenFiles = h("input", { type: "checkbox", role: "switch", class: "switch" });
  const rootHeader = h("div", { class: "files-root-header" }, rootPath,
    h("label", { class: "files-hidden-toggle" }, hiddenFiles, "显示隐藏项"));
  const treeList = h("ul", { class: "files-tree-list", role: "tree", "aria-label": "文件" });
  const results = h("ul", { class: "files-tree-list files-results", "aria-label": "搜索结果", hidden: true });
  const status = h("p", { class: "muted files-status", role: "status", hidden: true });
  const expandAll = h("button", {
    type: "button", class: "icon-btn small-icon", title: "全部展开", "aria-label": "全部展开", disabled: true,
  }, svgIcon("m8 8 4-4 4 4 M8 16l4 4 4-4"));
  const collapseAll = h("button", {
    type: "button", class: "icon-btn small-icon", title: "全部折叠", "aria-label": "全部折叠", disabled: true,
  }, svgIcon("m8 5 4 4 4-4 M8 19l4-4 4 4"));
  const treeActions = h("div", { class: "files-tree-actions", role: "group", "aria-label": "文件夹操作" }, expandAll, collapseAll);
  const element = h("div", { class: "files-tree" },
    h("div", { class: "files-tree-head" }, search, treeActions),
    rootHeader, status, treeList, results);

  const setStatus = (text: string, tone: "muted" | "error" = "muted") => {
    status.hidden = !text;
    status.textContent = text;
    status.className = `${tone === "error" ? "error" : "muted"} files-status`;
  };

  function updateTreeActions(): void {
    expandAll.disabled = !root || expanding || !visibleEntries(root).some(entry => entry.kind === "dir" && !EXPAND_SKIP.has(entry.name));
    collapseAll.disabled = !expanding && !expanded.size;
  }

  function cancelExpansion(): void {
    expansionSeq++;
    if (expanding) setStatus("");
    expanding = false;
    updateTreeActions();
  }

  function row(entry: FsEntry, depth: number, inTree = true): HTMLElement {
    const isDir = entry.kind === "dir";
    const open = inTree && isDir && expanded.has(entry.path);
    const button = h("button", {
      type: "button",
      class: `tree-row${entry.path === selectedPath ? " is-selected" : ""}${entry.name.startsWith(".") ? " is-hidden-file" : ""}`,
      ...(inTree ? { role: "treeitem" } : {}),
      title: entry.path,
      style: `--depth:${depth}`,
      ...(inTree && isDir ? { "aria-expanded": String(open) } : {}),
      "data-path": entry.path,
    },
    h("span", { class: "files-caret", "aria-hidden": "true" },
      inTree && isDir ? svgIcon("m9 5 7 7-7 7") : null),
    h("span", { class: "tree-icon" }, isDir ? folderIcon(open) : fileIcon()),
    h("span", { class: "tree-name", text: entry.name }),
    !isDir && entry.size !== undefined ? h("span", { class: "tree-size", text: formatBytes(entry.size) }) : null);
    const item = h("li", inTree ? { role: "none" } : {}, button);
    if (inTree && isDir) {
      const children = h("ul", { class: "tree-children", role: "group", hidden: !open });
      item.append(children);
      if (open) void fill(children, entry.path, depth + 1);
      button.addEventListener("click", () => {
        cancelExpansion();
        const next = !expanded.has(entry.path);
        if (next) expanded.add(entry.path); else expanded.delete(entry.path);
        button.setAttribute("aria-expanded", String(next));
        button.querySelector(".tree-icon")?.replaceChildren(folderIcon(next));
        children.hidden = !next;
        if (next) {
          bulkListings.delete(entry.path);
          void fill(children, entry.path, depth + 1);
        }
        updateTreeActions();
      });
    } else if (!isDir) {
      button.addEventListener("click", () => {
        select(entry.path);
        options.onOpenFile({ path: entry.path, name: entry.name });
      });
    }
    return item;
  }

  function visibleEntries(listing: FsListing): FsEntry[] {
    return hiddenFiles.checked ? listing.entries : listing.entries.filter(entry => !entry.name.startsWith("."));
  }

  function renderEntries(list: HTMLElement, listing: FsListing, depth: number): void {
    const nodes = visibleEntries(listing).map(entry => row(entry, depth));
    if (!nodes.length) nodes.push(h("li", { class: "tree-note muted", style: `--depth:${depth}`,
      text: listing.entries.length ? "只有隐藏项" : "空文件夹" }));
    if (listing.truncated) nodes.push(h("li", { class: "tree-note muted", style: `--depth:${depth}`,
      text: `只显示前 ${listing.entries.length} 项` }));
    list.replaceChildren(...nodes);
  }

  async function fill(list: HTMLElement, dir: string, depth: number): Promise<void> {
    if (!list.childElementCount) list.append(h("li", { class: "tree-note muted", style: `--depth:${depth}`, text: "加载中…" }));
    try {
      const listing = bulkListings.get(dir) ?? (await fetchFsList(workerId, dir)).listing;
      renderEntries(list, listing, depth);
    } catch (error) {
      list.replaceChildren(h("li", { class: "tree-note error", style: `--depth:${depth}`, text: errorText(error) }));
    }
  }

  function renderRoot(): void {
    if (root) renderEntries(treeList, root, 0);
    updateTreeActions();
  }

  async function expandFolders(): Promise<void> {
    if (!root) return;
    const seq = ++expansionSeq;
    expanding = true;
    updateTreeActions();
    setStatus("正在展开文件夹…");
    const queue = visibleEntries(root).filter(entry => entry.kind === "dir" && !EXPAND_SKIP.has(entry.name))
      .map(entry => ({ path: entry.path, depth: 0 }));
    const queued = new Set(queue.map(root => root.path));
    const listings = new Map<string, FsListing>();
    let visited = 0;
    let entries = 0;
    let incomplete = false;
    let failures = 0;
    while (queue.length && visited < EXPAND_MAX_FOLDERS && entries < EXPAND_MAX_ENTRIES) {
      const batch = queue.splice(0, Math.min(EXPAND_BATCH_SIZE, EXPAND_MAX_FOLDERS - visited));
      visited += batch.length;
      const outcomes = await Promise.allSettled(batch.map(folder => fetchFsList(workerId, folder.path)));
      if (seq !== expansionSeq || !element.isConnected) return;
      for (const [index, folder] of batch.entries()) {
        const outcome = outcomes[index];
        if (outcome?.status !== "fulfilled") {
          failures++;
          continue;
        }
        const { listing } = outcome.value;
        listings.set(folder.path, listing);
        entries += listing.entries.length;
        incomplete ||= listing.truncated;
        for (const entry of visibleEntries(listing)) {
          if (entry.kind !== "dir" || EXPAND_SKIP.has(entry.name) || queued.has(entry.path)) continue;
          if (folder.depth >= EXPAND_MAX_DEPTH) {
            incomplete = true;
            continue;
          }
          queued.add(entry.path);
          queue.push({ path: entry.path, depth: folder.depth + 1 });
        }
      }
    }
    for (const [dir, listing] of listings) {
      bulkListings.set(dir, listing);
      expanded.add(dir);
    }
    expanding = false;
    renderRoot();
    const remaining = queue.length > 0 || incomplete;
    setStatus(failures
      ? `${failures} 个文件夹读取失败，可以手动重试`
      : remaining ? "文件夹较多，其余目录可手动展开" : "", failures ? "error" : "muted");
  }

  expandAll.addEventListener("click", () => void expandFolders());
  collapseAll.addEventListener("click", () => {
    cancelExpansion();
    expanded.clear();
    bulkListings.clear();
    setStatus("");
    renderRoot();
  });

  async function loadRoot(): Promise<void> {
    const seq = ++rootSeq;
    setStatus("加载中…");
    try {
      const path = root?.path ?? options.reveal ?? (workerId === "center" ? (await fetchFsRoots(workerId)).roots[0]?.path : "~");
      if (!path) throw new Error("这台设备没有可浏览的文件夹");
      const { listing } = await fetchFsList(workerId, path);
      if (seq !== rootSeq) return;
      root = listing;
      rootPath.textContent = listing.path;
      rootPath.title = listing.path;
      rootPath.hidden = false;
      search.disabled = false;
      if (results.hidden) setStatus("");
      renderRoot();
    } catch (error) {
      if (seq !== rootSeq) return;
      setStatus(error instanceof ApiError ? errorText(error) : String(error), "error");
    }
  }

  function showResults(entries: FsEntry[], truncated: boolean): void {
    const nodes = entries.map(entry => {
      const item = row(entry, 0, false);
      const button = item.querySelector("button");
      button?.append(h("span", { class: "tree-sub", text: entry.path }));
      // Reveal the folder along its original path from the root.
      if (entry.kind === "dir") {
        button?.addEventListener("click", () => {
          if (!root) return;
          const prefix = `${root.path.replace(/\/+$/, "")}/`;
          for (let dir = entry.path; dir.length > prefix.length && dir.startsWith(prefix); dir = dir.slice(0, dir.lastIndexOf("/"))) {
            expanded.add(dir);
          }
          search.value = "";
          endSearch();
          renderRoot();
        });
      }
      return item;
    });
    if (!nodes.length) nodes.push(h("li", { class: "tree-note muted", text: "没有匹配的文件" }));
    if (truncated) nodes.push(h("li", { class: "tree-note muted", text: "结果较多，只显示一部分；可以输入更多关键词" }));
    results.replaceChildren(...nodes);
  }

  function endSearch(): void {
    searchSeq++;
    results.hidden = true;
    treeList.hidden = false;
    treeActions.hidden = false;
    setStatus("");
  }

  async function runSearch(query: string): Promise<void> {
    if (!root) return;
    cancelExpansion();
    const seq = ++searchSeq;
    treeList.hidden = true;
    treeActions.hidden = true;
    results.hidden = false;
    setStatus("搜索中…");
    try {
      const { listing } = await fetchFsList(workerId, root.path, query);
      if (seq !== searchSeq) return;
      const entries = hiddenFiles.checked ? listing.entries : listing.entries.filter(entry =>
        !entry.path.slice(listing.path.length).split("/").some(part => part.startsWith(".")));
      setStatus("");
      showResults(entries, listing.truncated);
    } catch (error) {
      if (seq !== searchSeq) return;
      results.replaceChildren();
      setStatus(errorText(error), "error");
    }
  }

  hiddenFiles.addEventListener("change", () => {
    cancelExpansion();
    if (!results.hidden && search.value.trim()) void runSearch(search.value.trim());
    renderRoot();
  });

  search.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    const query = search.value.trim();
    if (!query) {
      endSearch();
      return;
    }
    searchTimer = setTimeout(() => void runSearch(query), SEARCH_DEBOUNCE_MS);
  });
  search.addEventListener("keydown", event => {
    if (event.key === "Escape" && search.value) {
      event.stopPropagation();
      search.value = "";
      endSearch();
    } else if (event.key === "Enter") {
      (results.querySelector(".tree-row") as HTMLButtonElement | null)?.click();
    }
  });

  function select(path: string | null): void {
    selectedPath = path;
    for (const button of element.querySelectorAll<HTMLElement>(".tree-row")) {
      button.classList.toggle("is-selected", button.dataset.path === path);
    }
  }

  void loadRoot();
  return {
    element,
    reload: () => {
      cancelExpansion();
      bulkListings.clear();
      if (!results.hidden && search.value.trim()) void runSearch(search.value.trim());
      else void loadRoot();
    },
    select,
    focusSearch: () => search.focus(),
  };
}

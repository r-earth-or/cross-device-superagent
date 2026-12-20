/* Pure-DOM Markdown + Mermaid + Superagent resource link renderer.
   All nodes are built via DOM APIs (`h`, `createTextNode`, `DOMParser` with
   sanitized SVG/HTML import) — zero `innerHTML` anywhere. */

import { postOpenProxy } from "./api.js";
import {
  fileBaseName, fileServeUrl, parseResourceUrl, type PreviewTarget,
} from "./core.js";
import { h } from "./dom.js";
import { errorText, toast } from "./feedback.js";
import { openLightbox } from "./lightbox.js";
import { openPreview } from "./ui.js";

export { parseResourceUrl };

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

let mermaidLoader: Promise<MermaidApi> | null = null;
let mermaidSeq = 0;

function isDarkTheme(): boolean {
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function loadMermaid(): Promise<MermaidApi> {
  const existing = (window as unknown as { mermaid?: MermaidApi }).mermaid;
  if (existing) return Promise.resolve(existing);
  if (mermaidLoader) return mermaidLoader;
  mermaidLoader = new Promise<MermaidApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/web/static/vendor/mermaid.min.js";
    script.async = true;
    script.onload = () => {
      const api = (window as unknown as { mermaid?: MermaidApi }).mermaid;
      if (api) resolve(api);
      else reject(new Error("Mermaid 加载失败"));
    };
    script.onerror = () => {
      mermaidLoader = null;
      reject(new Error("无法加载 Mermaid 脚本"));
    };
    document.head.append(script);
  });
  return mermaidLoader;
}

function stripDangerousSvgNodes(root: Element): void {
  for (const el of [...root.querySelectorAll("script, iframe, object, embed")]) {
    el.remove();
  }
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on") || ((name === "href" || name === "xlink:href") && val.startsWith("javascript:"))) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

export async function renderMermaidInto(container: HTMLElement, code: string): Promise<void> {
  container.replaceChildren(h("div", { class: "mermaid-loading muted", text: "正在渲染流程图…" }));
  try {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: isDarkTheme() ? "dark" : "default",
    });
    const renderId = `sa-mermaid-${++mermaidSeq}`;
    const { svg } = await mermaid.render(renderId, code);
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
    const svgEl = parsed.documentElement;
    if (!svgEl || svgEl.tagName.toLowerCase() !== "svg") {
      throw new Error("无效 SVG 输出");
    }
    stripDangerousSvgNodes(svgEl);
    container.replaceChildren(document.importNode(svgEl, true));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    container.replaceChildren(
      h("div", { class: "mermaid-error" },
        h("span", { class: "tone-bad", text: `Mermaid 渲染失败：${msg}` }),
        h("pre", { class: "md-pre" }, h("code", { text: code }))),
    );
  }
}

function fileBadgeLabel(kind: string): string {
  switch (kind) {
    case "image": return "图片";
    case "pdf": return "PDF";
    case "docx": return "Word";
    case "markdown": return "Markdown";
    case "text": return "文本";
    default: return "文件";
  }
}

export function renderResourceCard(target: PreviewTarget, label?: string): HTMLElement {
  if (target.kind === "web") {
    const title = label || `${target.workerId}:${target.port}${target.path}`;
    return h("span", { class: "md-resource-card kind-port" },
      h("span", { class: "md-res-badge tone-active", text: "Web" }),
      h("span", { class: "md-res-info" },
        h("strong", { class: "md-res-title", text: title }),
        h("span", { class: "md-res-sub muted", text: `${target.workerId} · localhost:${target.port}${target.path}` })),
      h("span", { class: "md-res-actions" },
        h("button", {
          type: "button", class: "small", text: "分栏预览",
          onClick: () => openPreview({ ...target, title }),
        }),
        h("button", {
          type: "button", class: "secondary small", text: "新标签",
          onClick: () => {
            const win = window.open("", "_blank", "noopener,noreferrer");
            void postOpenProxy(target.workerId, target.port, target.path).then(slot => {
              if (win && !win.closed) win.location.href = slot.url;
              else window.open(slot.url, "_blank", "noopener,noreferrer");
            }).catch(err => {
              win?.close();
              toast(`打开失败：${errorText(err)}`);
            });
          },
        })));
  }
  if (target.kind === "file") {
    const inlineUrl = fileServeUrl(target.workerId, target.path);
    const name = label || fileBaseName(target.path);
    if (target.fileKind === "image") {
      // Codex-style: a plain <img> inside a link to the full-size image.
      // Left click zooms it in the in-app lightbox; right click keeps the
      // browser's native "copy image / save image" menu untouched.
      return h("span", { class: "md-image-card" },
        h("a", {
          href: inlineUrl, rel: "noopener noreferrer", class: "md-image-link", title: "查看原图",
          onClick: (event: MouseEvent) => {
            event.preventDefault();
            openLightbox(inlineUrl, name);
          },
        },
          h("img", { src: inlineUrl, alt: name, loading: "lazy", class: "md-inline-img" })),
        h("span", { class: "md-image-bar" },
          h("span", { class: "md-res-sub muted", text: `${target.workerId} · ${name}` })));
    }
    const fileLink = target.fileKind === "binary"
      ? h("a", { href: fileServeUrl(target.workerId, target.path, { download: true }), download: name, text: name })
      : h("a", {
        href: inlineUrl, text: name,
        onClick: (event: MouseEvent) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openPreview({ ...target, title: name });
        },
      });
    return h("span", { class: "md-resource-card kind-file" },
      h("span", { class: "md-res-badge", text: fileBadgeLabel(target.fileKind) }),
      h("span", { class: "md-res-info" },
        h("strong", { class: "md-res-title" }, fileLink),
        h("span", { class: "md-res-sub muted", text: `${target.workerId} · ${target.path}` })));
  }
  return h("span", { text: label ?? "" });
}

function isSafeExternalUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw) || raw.startsWith("/");
}

function appendInline(parent: HTMLElement, text: string): void {
  // Token order: inline code, markdown image, markdown link, bold, italic, strike, bare URL/resource.
  const pattern = /(`[^`\n]+`)|(!\[([^\]]*)\]\(([^)\s]+)\))|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|((?:sa-file:\/\/|sa-port:\/\/|https?:\/\/|\/console\/(?:files|proxy)\/)[^\s<>"'`]+)/g;
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) parent.append(document.createTextNode(text.slice(lastIndex, idx)));
    if (match[1]) {
      parent.append(h("code", { class: "md-code", text: match[1].slice(1, -1) }));
    } else if (match[2]) {
      const alt = match[3] ?? "";
      const url = match[4] ?? "";
      const res = parseResourceUrl(url);
      if (res) {
        parent.append(renderResourceCard(res, alt || undefined));
      } else if (isSafeExternalUrl(url)) {
        parent.append(h("img", { src: url, alt, loading: "lazy", class: "md-inline-img" }));
      } else {
        parent.append(document.createTextNode(match[0]));
      }
    } else if (match[5]) {
      const label = match[6] ?? "";
      const url = match[7] ?? "";
      const res = parseResourceUrl(url);
      if (res) {
        parent.append(renderResourceCard(res, label));
      } else if (isSafeExternalUrl(url)) {
        parent.append(h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: "md-link", text: label }));
      } else {
        parent.append(document.createTextNode(match[0]));
      }
    } else if (match[8] || match[10]) {
      const strong = h("strong");
      appendInline(strong, (match[9] ?? match[11]) ?? "");
      parent.append(strong);
    } else if (match[12]) {
      const em = h("em");
      appendInline(em, match[13] ?? "");
      parent.append(em);
    } else if (match[14]) {
      const del = h("del");
      appendInline(del, match[15] ?? "");
      parent.append(del);
    } else if (match[16]) {
      let url = match[16];
      let trailing = "";
      const punct = /[.,;:!?。，；：！？]+$/.exec(url);
      if (punct) {
        trailing = punct[0];
        url = url.slice(0, -trailing.length);
      }
      while (url.endsWith(")") || url.endsWith("]")) {
        const close = url.at(-1)!;
        const open = close === ")" ? "(" : "[";
        let balance = 0;
        for (const ch of url) {
          if (ch === open) balance++;
          else if (ch === close) balance--;
        }
        if (balance >= 0) break;
        trailing = close + trailing;
        url = url.slice(0, -1);
      }
      const res = parseResourceUrl(url);
      if (res) {
        parent.append(renderResourceCard(res));
      } else {
        parent.append(h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: "md-link", text: url }));
      }
      if (trailing) parent.append(document.createTextNode(trailing));
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) parent.append(document.createTextNode(text.slice(lastIndex)));
}

function copyToClipboard(text: string, btn: HTMLButtonElement): void {
  const prev = btn.textContent ?? "复制";
  void navigator.clipboard?.writeText(text).then(() => {
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = prev; }, 1400);
  }).catch(() => {});
}

function buildCodeBlock(lang: string, code: string): HTMLElement {
  const normalized = lang.trim().toLowerCase();
  if (normalized === "mermaid") {
    const diagram = h("div", { class: "mermaid-diagram" });
    const sourcePre = h("pre", { class: "md-pre", hidden: true }, h("code", { text: code }));
    const toggleBtn = h("button", {
      type: "button", class: "secondary small", text: "源码",
      onClick: () => {
        const showSrc = sourcePre.hidden;
        sourcePre.hidden = !showSrc;
        diagram.hidden = showSrc;
        toggleBtn.textContent = showSrc ? "图表" : "源码";
      },
    });
    const copyBtn = h("button", { type: "button", class: "secondary small", text: "复制" });
    copyBtn.addEventListener("click", () => copyToClipboard(code, copyBtn));
    const zoomBtn = h("button", {
      type: "button", class: "secondary small", text: "分栏放大",
      onClick: () => openPreview({ kind: "mermaid", code, title: "Mermaid 图表" }),
    });
    void renderMermaidInto(diagram, code);
    return h("div", { class: "md-mermaid-block" },
      h("div", { class: "md-block-head" },
        h("span", { class: "md-lang", text: "mermaid" }),
        h("div", { class: "md-block-actions" }, zoomBtn, toggleBtn, copyBtn)),
      diagram,
      sourcePre);
  }

  const copyBtn = h("button", { type: "button", class: "secondary small", text: "复制" });
  copyBtn.addEventListener("click", () => copyToClipboard(code, copyBtn));
  return h("div", { class: "md-code-block" },
    h("div", { class: "md-block-head" },
      h("span", { class: "md-lang", text: normalized || "text" }),
      copyBtn),
    h("pre", { class: "md-pre" }, h("code", { text: code })));
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map(cell => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function buildParagraph(lines: string[]): HTMLElement {
  const p = h("p", { class: "md-p" });
  lines.forEach((line, index) => {
    if (index > 0) p.append(document.createElement("br"));
    appendInline(p, line);
  });
  return p;
}

/** Render a Markdown string into an XSS-safe DocumentFragment. */
export function renderMarkdown(source: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block ``` or ~~~
    const fence = /^\s*(```|~~~)\s*([^\s`~]*).*$/.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const lang = fence[2] ?? "";
      i++;
      const body: string[] = [];
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) {
        body.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      fragment.append(buildCodeBlock(lang, body.join("\n")));
      continue;
    }

    // ATX Heading # .. ######
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = Math.min(6, (heading[1] ?? "#").length) as 1 | 2 | 3 | 4 | 5 | 6;
      const tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      const node = h(tag, { class: "md-h" });
      appendInline(node, heading[2] ?? "");
      fragment.append(node);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      fragment.append(h("hr", { class: "md-hr" }));
      i++;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(parseTableRow(lines[i] ?? ""));
        i++;
      }
      const thead = h("thead", {},
        h("tr", {}, headers.map(cell => {
          const th = h("th");
          appendInline(th, cell);
          return th;
        })));
      const tbody = h("tbody", {}, rows.map(row =>
        h("tr", {}, headers.map((_, col) => {
          const td = h("td");
          appendInline(td, row[col] ?? "");
          return td;
        }))));
      fragment.append(h("div", { class: "md-table-wrap" }, h("table", { class: "md-table" }, thead, tbody)));
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoted.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i++;
      }
      const bq = h("blockquote", { class: "md-quote" });
      bq.append(renderMarkdown(quoted.join("\n")));
      fragment.append(bq);
      continue;
    }

    // Unordered or ordered list
    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const list = h(ordered ? "ol" : "ul", { class: "md-list" });
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        const m = ordered ? /^\s*\d+\.\s+(.+)$/.exec(cur) : /^\s*[-*+]\s+(.+)$/.exec(cur);
        if (!m) break;
        const li = h("li");
        appendInline(li, m[1] ?? "");
        list.append(li);
        i++;
      }
      fragment.append(list);
      continue;
    }

    // Paragraph until next blank or block opener
    const para: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      if (!cur.trim()) break;
      if (
        /^\s*(```|~~~)/.test(cur) ||
        /^#{1,6}\s+/.test(cur) ||
        /^\s*(?:[-*_]\s*){3,}$/.test(cur) ||
        /^\s*>\s?/.test(cur) ||
        /^\s*(?:[-*+]|\d+\.)\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ""))
      ) {
        if (para.length) break;
      }
      para.push(cur);
      i++;
    }
    if (para.length) fragment.append(buildParagraph(para));
  }

  return fragment;
}

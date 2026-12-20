/* Composer attachments: files the user adds by button, paste or drag-and-drop.
   Each file uploads as soon as it is added (POST /console/uploads); a message
   carries only the upload ids, which the center resolves. */

import { uploadAttachment } from "./api.js";
import { classifyFilePath, fileServeUrl, formatBytes } from "./core.js";
import { $, h, showText } from "./dom.js";
import { errorText } from "./feedback.js";
import { openLightbox } from "./lightbox.js";
import { renderResourceCard } from "./markdown.js";
import type { MessageAttachment } from "./types.js";

/** Mirrors MESSAGE_ATTACHMENT_LIMIT / UPLOAD_MAX_BYTES on the center. */
const MAX_ATTACHMENTS = 8;
const MAX_BYTES = 25 * 1024 * 1024;

interface Pending {
  key: number;
  file: File;
  preview: string | null;
  status: "uploading" | "ready" | "error";
  attachment?: MessageAttachment;
  error?: string;
}

let items: Pending[] = [];
let nextKey = 1;

export function readyAttachmentIds(): string[] {
  return items.filter(item => item.status === "ready").map(item => item.attachment!.id);
}

export function uploadsInFlight(): boolean {
  return items.some(item => item.status === "uploading");
}

export function hasAttachments(): boolean {
  return items.length > 0;
}

/** Drop every chip after a successful send (the files stay on the center). */
export function clearAttachments(): void {
  for (const item of items) if (item.preview) URL.revokeObjectURL(item.preview);
  items = [];
  render();
}

function addFiles(files: Iterable<File>): void {
  const errors: string[] = [];
  for (const file of files) {
    if (items.length >= MAX_ATTACHMENTS) {
      errors.push(`一条消息最多 ${MAX_ATTACHMENTS} 个附件`);
      break;
    }
    if (file.size > MAX_BYTES) {
      errors.push(`${file.name} 超过 ${formatBytes(MAX_BYTES)}`);
      continue;
    }
    if (file.size === 0) {
      errors.push(`${file.name} 是空文件`);
      continue;
    }
    const item: Pending = {
      key: nextKey++, file, status: "uploading",
      preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
    };
    items.push(item);
    void upload(item);
  }
  showText($("composer-error"), errors.join("；"));
  render();
}

async function upload(item: Pending): Promise<void> {
  item.status = "uploading";
  item.error = undefined;
  render();
  try {
    item.attachment = await uploadAttachment(item.file);
    item.status = "ready";
  } catch (error) {
    item.status = "error";
    item.error = errorText(error);
  }
  // The chip may have been removed while uploading.
  if (items.includes(item)) render();
}

function remove(item: Pending): void {
  items = items.filter(other => other !== item);
  if (item.preview) URL.revokeObjectURL(item.preview);
  render();
}

function chipNode(item: Pending): HTMLElement {
  const status = item.status === "uploading" ? "上传中…"
    : item.status === "error" ? `失败：${item.error ?? ""}` : formatBytes(item.file.size);
  return h("li", { class: `attach-chip status-${item.status}`, title: item.file.name },
    item.preview
      ? h("img", { class: "attach-thumb", src: item.preview, alt: item.file.name })
      : h("span", { class: "attach-icon", "aria-hidden": "true", text: extLabel(item.file.name) }),
    h("span", { class: "attach-info" },
      h("span", { class: "attach-name", text: item.file.name }),
      h("span", { class: "attach-status muted", text: status })),
    item.status === "error"
      ? h("button", { type: "button", class: "link small", text: "重试", onClick: () => void upload(item) })
      : null,
    h("button", {
      type: "button", class: "attach-remove", "aria-label": `移除 ${item.file.name}`, title: "移除", text: "×",
      onClick: () => remove(item),
    }));
}

function extLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1, dot + 5).toUpperCase() : "";
  return ext || "FILE";
}

function render(): void {
  const list = $("composer-attachments");
  list.replaceChildren(...items.map(chipNode));
  list.hidden = items.length === 0;
}

/** Attachments shown above a sent message (Codex-style): images as plain
    thumbnails — left click zooms them in the in-app lightbox, right click
    keeps the browser's native copy/save menu. Other files stay as cards. */
export function renderMessageAttachments(attachments: MessageAttachment[] | undefined): HTMLElement | null {
  if (!attachments?.length) return null;
  const nodes: HTMLElement[] = [];
  const images = attachments.filter(attachment => classifyFilePath(attachment.name) === "image");
  const others = attachments.filter(attachment => classifyFilePath(attachment.name) !== "image");
  if (images.length) {
    nodes.push(h("div", { class: "message-attachment-images" },
      ...images.map(attachment => {
        const inlineUrl = fileServeUrl("center", attachment.path);
        return h("a", {
          href: inlineUrl, rel: "noopener noreferrer",
          class: "message-attachment-image", title: attachment.name,
          onClick: (event: MouseEvent) => {
            event.preventDefault();
            openLightbox(inlineUrl, attachment.name);
          },
        }, h("img", { src: inlineUrl, alt: attachment.name, loading: "lazy" }));
      })));
  }
  if (others.length) {
    nodes.push(h("div", { class: "message-attachments" },
      ...others.map(attachment => renderResourceCard({
        kind: "file", workerId: "center", path: attachment.path,
        fileKind: classifyFilePath(attachment.name), title: attachment.name,
      }, attachment.name))));
  }
  return h("div", { class: "message-attachments-block" }, ...nodes);
}

export function setupAttachments(): void {
  const input = $("composer-file", "input");
  $("composer-attach").addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    if (input.files?.length) addFiles([...input.files]);
    input.value = "";
  });
  // Pasted screenshots and files arrive as clipboard files; plain text
  // pastes keep their default behavior.
  $("composer-text", "textarea").addEventListener("paste", event => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  });
  const composer = $("composer");
  const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].includes("Files");
  composer.addEventListener("dragover", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    composer.classList.add("drag-over");
  });
  composer.addEventListener("dragleave", event => {
    if (!composer.contains(event.relatedTarget as Node | null)) composer.classList.remove("drag-over");
  });
  composer.addEventListener("drop", event => {
    composer.classList.remove("drag-over");
    if (!hasFiles(event)) return;
    event.preventDefault();
    addFiles([...(event.dataTransfer?.files ?? [])]);
  });
}

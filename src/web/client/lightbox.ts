/* In-app image lightbox: a full-screen overlay that shows one image at its
   natural size. Opened by clicking a thumbnail (message attachments, inline
   markdown images); closed by clicking the dimmed area or the × button, or
   by pressing Esc. Right click is never intercepted, so the browser's native
   copy/save menu stays intact on both the thumbnail and the zoomed image. */

import { h } from "./dom.js";

interface ActiveLightbox {
  overlay: HTMLElement;
  onKeydown: (event: KeyboardEvent) => void;
}

let active: ActiveLightbox | null = null;

export function closeLightbox(): void {
  if (!active) return;
  document.removeEventListener("keydown", active.onKeydown);
  active.overlay.remove();
  active = null;
}

/** Pop the image up in a full-screen overlay. A second click replaces the
    currently shown image instead of stacking overlays. */
export function openLightbox(src: string, alt = ""): void {
  closeLightbox();
  const img = h("img", { class: "lightbox-image", src, alt });
  const close = h("button", {
    type: "button", class: "lightbox-close", "aria-label": "关闭大图预览", title: "关闭 (Esc)", text: "×",
  });
  const overlay = h("div", { class: "lightbox-overlay", role: "dialog", "aria-modal": "true", "aria-label": alt || "图片预览" },
    close, img);

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLightbox();
    }
  };
  overlay.addEventListener("click", event => {
    // Clicks landing on the image itself (or the close button, handled
    // below) must not fall through to this overlay dismiss.
    if (event.target === overlay) closeLightbox();
  });
  close.addEventListener("click", () => closeLightbox());
  document.addEventListener("keydown", onKeydown);

  active = { overlay, onKeydown };
  document.body.append(overlay);
}

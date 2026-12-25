/* Small shared UI helpers: toasts, error text, badges and chips. */

import { describeError, statusLabel, statusTone } from "./core.js";
import { $, ApiError, h } from "./dom.js";
import { hideSurface, showSurface } from "./motion.js";

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function toast(text: string, durationMs = 3500): void {
  const node = $("toast") as HTMLElement & { showPopover?: () => void; hidePopover?: () => void };
  node.textContent = text;
  try {
    if (typeof node.showPopover === "function") {
      if (node.matches(":popover-open")) node.hidePopover?.();
      node.showPopover();
    }
  } catch { /* fallback to normal fixed positioning */ }
  showSurface(node);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    hideSurface(node, {
      durationMs: 180,
      onDone: () => {
        try {
          if (typeof node.hidePopover === "function" && node.matches(":popover-open")) node.hidePopover();
        } catch { /* ignore */ }
      },
    });
  }, durationMs);
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return describeError(error.status, error.payload);
  return error instanceof Error ? error.message : String(error);
}

export function statusBadge(status: string | null | undefined): HTMLElement {
  return h("span", { class: `status tone-${statusTone(status)}`, text: statusLabel(status) });
}

export function chip(text: string, tone = ""): HTMLElement {
  return h("span", { class: `chip ${tone}`.trim(), text });
}

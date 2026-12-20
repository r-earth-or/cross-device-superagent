/* Shared enter/exit motion helpers for surfaces (drawers, popovers, split panes,
   toasts, modals). Coordinates `.is-open` / `.is-closing` classes with `[hidden]`
   and `<dialog>.close()` while honoring `prefers-reduced-motion: reduce`. */

const pendingCleanups = new WeakMap<HTMLElement, () => void>();

function cancelPending(el: HTMLElement): void {
  const cleanup = pendingCleanups.get(el);
  if (cleanup) {
    pendingCleanups.delete(el);
    cleanup();
  }
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function showSurface(el: HTMLElement, options?: { instant?: boolean }): void {
  cancelPending(el);
  el.classList.remove("is-closing");
  if (!el.hidden && el.classList.contains("is-open")) return;
  el.hidden = false;
  if (options?.instant || prefersReducedMotion()) {
    el.classList.add("is-open");
    return;
  }
  el.classList.remove("is-open");
  void el.offsetWidth;
  el.classList.add("is-open");
}

export function hideSurface(
  el: HTMLElement,
  options?: { durationMs?: number; instant?: boolean; onDone?: () => void },
): void {
  cancelPending(el);
  const finish = (): void => {
    cancelPending(el);
    el.classList.remove("is-open", "is-closing");
    el.hidden = true;
    options?.onDone?.();
  };
  if (el.hidden || options?.instant || prefersReducedMotion()) {
    finish();
    return;
  }
  el.classList.remove("is-open");
  el.classList.add("is-closing");
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    finish();
  };
  const onEnd = (event: Event): void => {
    if (event.target === el) settle();
  };
  const timer = setTimeout(settle, (options?.durationMs ?? 240) + 80);
  el.addEventListener("transitionend", onEnd);
  el.addEventListener("animationend", onEnd);
  pendingCleanups.set(el, () => {
    clearTimeout(timer);
    el.removeEventListener("transitionend", onEnd);
    el.removeEventListener("animationend", onEnd);
  });
}

export function closeDialogAnimated(
  el: HTMLDialogElement,
  options?: { durationMs?: number; onClosed?: () => void },
): void {
  cancelPending(el);
  if (!el.open) {
    el.classList.remove("is-closing");
    options?.onClosed?.();
    return;
  }
  if (prefersReducedMotion()) {
    el.classList.remove("is-closing");
    el.close();
    options?.onClosed?.();
    return;
  }
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    cancelPending(el);
    el.classList.remove("is-closing");
    if (el.open) el.close();
    options?.onClosed?.();
  };
  const onEnd = (event: Event): void => {
    if (event.target === el) finish();
  };
  el.classList.add("is-closing");
  const timer = setTimeout(finish, (options?.durationMs ?? 180) + 80);
  el.addEventListener("animationend", onEnd);
  pendingCleanups.set(el, () => {
    clearTimeout(timer);
    el.removeEventListener("animationend", onEnd);
  });
}

/**
 * Close a modal dialog when its backdrop is clicked. The dialog has no
 * padding, so a click whose target is the dialog itself landed on the
 * backdrop. Both the press and the release must be there, so a text
 * selection dragged out of the dialog doesn't close it.
 */
export function closeOnBackdrop(el: HTMLDialogElement, close: () => void, allow: () => boolean = () => true): void {
  let pressedOutside = false;
  el.addEventListener("pointerdown", event => { pressedOutside = event.target === el; });
  el.addEventListener("click", event => {
    const outside = pressedOutside && event.target === el;
    pressedOutside = false;
    if (outside && allow()) close();
  });
}

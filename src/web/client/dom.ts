/* DOM and network plumbing for the workbench. Server data only ever reaches
   the page through textContent / attribute setters, never innerHTML. */


export type Child = Node | string | number | null | undefined | false | Child[];

export interface Attrs {
  class?: string;
  text?: string | number;
  hidden?: boolean;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  value?: string | number;
  [key: string]: unknown;
}

/**
 * Create an element. attrs: class, text, on<Event> listeners (functions),
 * boolean props (hidden, disabled), value, and plain attributes. Children may
 * be nodes, strings (as text) or falsy (skipped).
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Attrs = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === "hidden" || key === "disabled" || key === "checked" || key === "selected") {
      (node as unknown as Record<string, boolean>)[key] = Boolean(value);
    } else if (key === "value") (node as unknown as { value: string }).value = String(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  const append = (child: Child): void => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const nested of child) append(nested);
      return;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  };
  for (const child of children) append(child);
  return node;
}

export function clear<T extends Node>(node: T): T {
  (node as unknown as Element).replaceChildren();
  return node;
}

export function svgIcon(d: string): SVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

/** Set an element's text and hide it when the text is empty. */
export function showText(node: HTMLElement, text: string | null | undefined): void {
  node.textContent = text ?? "";
  node.hidden = !text;
}

type TagMap = HTMLElementTagNameMap & { form: HTMLFormElement };

/** Typed lookup of an element the shell guarantees. Throws when missing:
    the workbench html and the lookups are checked against each other in tests. */
export function $<K extends keyof TagMap>(id: string, tag: K): TagMap[K];
export function $(id: string): HTMLElement;
export function $(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as HTMLElement;
}

// The web session token stays in the HttpOnly cookie, which also
// authenticates the /console/events upgrade; nothing is kept in
// script-readable storage.
function goToLogin(): void {
  window.location.href = "/";
}

export class ApiError extends Error {
  readonly status: number;
  readonly payload: { error?: string } | null;

  constructor(status: number, payload: { error?: string } | null) {
    super(payload && typeof payload.error === "string" ? payload.error : `HTTP ${status}`);
    this.status = status;
    this.payload = payload;
  }
}

/**
 * JSON request against the center. Always same-origin cookie auth plus the
 * CSRF header. A 401 means the web session ended: go back to the login page.
 * Network failures surface as ApiError status 0.
 */
export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  return send<T>(method, path, body === undefined ? undefined : {
    type: "application/json", data: JSON.stringify(body),
  });
}

/** POST raw bytes (a file upload); same auth, CSRF and error handling as api(). */
export function upload<T = unknown>(path: string, blob: Blob): Promise<T> {
  return send<T>("POST", path, { type: "application/octet-stream", data: blob });
}

async function send<T>(method: string, path: string, body?: { type: string; data: BodyInit }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        "x-superagent-web": "1",
        ...(body && { "content-type": body.type }),
      },
      body: body?.data,
    });
  } catch (error) {
    throw new ApiError(0, { error: error instanceof Error ? error.message : String(error) });
  }
  let payload: { error?: string } | null = null;
  try {
    payload = await response.json() as { error?: string };
  } catch {
    payload = null;
  }
  if (response.status === 401) {
    goToLogin();
    throw new ApiError(401, payload);
  }
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload as T;
}

/**
 * POST without the automatic 401 redirect, for /web/* endpoints where 401
 * can mean "wrong password" rather than "session expired".
 */
export async function rawPost(path: string, body: unknown): Promise<{ status: number; payload: { error?: string; token?: string; mustChangePassword?: boolean } | null }> {
  try {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-superagent-web": "1" },
      body: JSON.stringify(body),
    });
    let payload: { error?: string; token?: string; mustChangePassword?: boolean } | null = null;
    try {
      payload = await response.json() as typeof payload;
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  } catch (error) {
    return { status: 0, payload: { error: error instanceof Error ? error.message : String(error) } };
  }
}

export const get = <T = unknown>(path: string): Promise<T> => api<T>("GET", path);
export const post = <T = unknown>(path: string, body: unknown = {}): Promise<T> => api<T>("POST", path, body);

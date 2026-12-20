import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

// The image lightbox is verified against the compiled browser client under
// jsdom: clicking a thumbnail must open the overlay in-page instead of
// navigating, and the overlay must close via the dimmed area, the × button
// or the Escape key. Right click (contextmenu) is never intercepted.

const STATIC_DIR = fileURLToPath(new URL("../dist/web-static/", import.meta.url));

function domGlobals(t) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  const saved = {};
  for (const key of [
    "document", "Node", "HTMLElement", "KeyboardEvent", "MouseEvent", "Event",
    "DocumentFragment", "DOMParser", "CustomEvent", "navigator",
  ]) {
    saved[key] = globalThis[key];
    Object.defineProperty(globalThis, key, {
      value: dom.window[key], configurable: true, writable: true,
    });
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
  });
  return dom;
}

const imageAttachment = {
  id: "u1", name: "shot.png", mime: "image/png", size: 12,
  path: ".superagent/uploads/u1/shot.png", sha256: "x",
};

function overlayOf(dom) {
  return dom.window.document.querySelector(".lightbox-overlay");
}

test("lightbox: message attachment click opens overlay, no new-tab navigation", async t => {
  const dom = domGlobals(t);
  const { renderMessageAttachments } = await import("../dist/web-static/attachments.js");
  const { document } = dom.window;

  const node = renderMessageAttachments([imageAttachment]);
  document.body.append(node);
  const link = node.querySelector("a.message-attachment-image");
  assert.ok(link, "thumbnail is wrapped in a link (keeps native right-click menu)");
  assert.equal(link.getAttribute("target"), null, "lightbox: no target=_blank new-tab open");

  // Left click on the thumbnail image is intercepted: bubbling past the
  // link the event already carries defaultPrevented, so no navigation occurs.
  const img = link.querySelector("img");
  let defaultPrevented = null;
  node.addEventListener("click", event => { defaultPrevented = event.defaultPrevented; });
  img.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.equal(defaultPrevented, true, "click default (navigation) is prevented at the link");

  const overlay = overlayOf(dom);
  assert.ok(overlay, "overlay is in the DOM after the click");
  assert.equal(overlay.parentElement, document.body, "overlay is appended to <body>");
  const zoomed = overlay.querySelector("img.lightbox-image");
  assert.ok(zoomed, "overlay shows the original image");
  assert.match(zoomed.getAttribute("src"), /\/console\/files\/center\?path=/);
  assert.equal(zoomed.getAttribute("alt"), "shot.png");
  const closeBtn = overlay.querySelector("button.lightbox-close");
  assert.ok(closeBtn, "overlay has a close button");
  assert.equal(closeBtn.textContent, "×");

  // Clicking the image itself does NOT close the overlay.
  zoomed.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.ok(overlayOf(dom), "clicking the image keeps the overlay open");

  // Clicking the dimmed area (the overlay itself) closes it.
  overlay.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.equal(overlayOf(dom), null, "clicking the dimmed area closes the overlay");
});

test("lightbox: closes via × button and Escape; right click untouched", async t => {
  const dom = domGlobals(t);
  const { renderMessageAttachments } = await import("../dist/web-static/attachments.js");
  const { document } = dom.window;

  const node = renderMessageAttachments([imageAttachment]);
  document.body.append(node);
  const img = node.querySelector("a.message-attachment-image img");

  // Right click is never intercepted: no contextmenu listener cancels it.
  const ctxEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  img.dispatchEvent(ctxEvent);
  assert.equal(ctxEvent.defaultPrevented, false, "contextmenu event must not be prevented");
  assert.equal(overlayOf(dom), null, "right click does not open the overlay");

  // Open, then close via the × button.
  img.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const overlay = overlayOf(dom);
  assert.ok(overlay);
  overlay.querySelector("button.lightbox-close")
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.equal(overlayOf(dom), null, "× button closes the overlay");

  // Open again, then close via Escape — and verify keydown listener count returns to baseline.
  let keydownAdded = 0;
  let keydownRemoved = 0;
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  document.addEventListener = (type, fn, opts) => { if (type === "keydown") keydownAdded++; return origAdd(type, fn, opts); };
  document.removeEventListener = (type, fn, opts) => { if (type === "keydown") keydownRemoved++; return origRemove(type, fn, opts); };
  img.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.ok(overlayOf(dom), "overlay reopens on a second thumbnail click");
  assert.equal(keydownAdded, 1, "one keydown listener added while open");
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(overlayOf(dom), null, "Escape closes the overlay");
  assert.equal(keydownRemoved, 1, "keydown listener is removed when closed");
});

test("lightbox: markdown inline images open the overlay too", async t => {
  const dom = domGlobals(t);
  const { renderMarkdown } = await import("../dist/web-static/markdown.js");
  const { document } = dom.window;

  const fragment = renderMarkdown("![chart](sa-file://center/tmp/chart.png)");
  const host = document.createElement("div");
  host.append(fragment);
  document.body.append(host);

  const link = host.querySelector("a.md-image-link");
  assert.ok(link, "markdown image renders as a link");
  assert.equal(link.getAttribute("target"), null, "lightbox: no target=_blank new-tab open");
  link.querySelector("img").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const overlay = overlayOf(dom);
  assert.ok(overlay, "markdown image click opens the lightbox");
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(overlayOf(dom), null);
});

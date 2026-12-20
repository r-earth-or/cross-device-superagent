/* Cross-module indirection point. Feature modules (stream, tasks) need to
   open the task detail drawer, and the drawer needs the task rows — wiring
   those directly would create import cycles. The concrete implementations
   are registered once at boot. */

import type { PreviewTarget } from "./core.js";

let taskOpener: (taskId: string) => void = () => {};
let previewOpener: (target: PreviewTarget) => void = () => {};

export function registerTaskOpener(openTask: (taskId: string) => void): void {
  taskOpener = openTask;
}

/** Open the task detail drawer for a task. */
export function openTaskDetail(taskId: string): void {
  taskOpener(taskId);
}

export function registerPreviewOpener(open: (target: PreviewTarget) => void): void {
  previewOpener = open;
}

/** Open the Codex-style right split pane to preview a file, web port, or diagram. */
export function openPreview(target: PreviewTarget): void {
  previewOpener(target);
}

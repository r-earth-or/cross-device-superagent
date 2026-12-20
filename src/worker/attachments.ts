import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from "node:fs";
import path from "node:path";
import type { Dispatch, DispatchAttachment } from "../protocol/index.js";
import type { CenterMessage, WorkerMessage } from "../protocol/worker-ws.js";

/**
 * Center -> worker file delivery for dispatches the watcher attached user
 * files to. The worker pulls each attachment over its socket before running
 * the harness, verifies size and sha256, and saves it inside the run
 * workspace under `.superagent/attachments/<dispatchId>/`, where the harness
 * can read (and copy) it like any project file.
 */
export const ATTACHMENTS_SUBDIR = path.join(".superagent", "attachments");
const IDLE_TIMEOUT_MS = 60_000;

type AttachmentFrame = Extract<CenterMessage, { type: "attachment_head" | "attachment_chunk" | "attachment_end" | "attachment_error" }>;

interface Pending {
  attachment: DispatchAttachment;
  part: string;
  out: WriteStream;
  hash: ReturnType<typeof createHash>;
  received: number;
  nextSeq: number;
  head: boolean;
  timer: NodeJS.Timeout;
  resolve(): void;
  reject(error: Error): void;
}

export interface DeliveredAttachment {
  name: string;
  mime: string;
  size: number;
  path: string;
}

export function createAttachmentFetcher(send: (message: WorkerMessage) => void) {
  const pending = new Map<string, Pending>();

  function fail(requestId: string, error: Error, notifyCenter = false): void {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.out.destroy();
    rmSync(entry.part, { force: true });
    if (notifyCenter) send({ type: "attachment_abort", requestId });
    entry.reject(error);
  }

  /** Download one attachment of `dispatchId` to `dest` (atomic rename on success). */
  function fetch(dispatchId: string, attachment: DispatchAttachment, dest: string, signal?: AbortSignal): Promise<void> {
    const requestId = randomUUID();
    const part = `${dest}.${requestId}.part`;
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("cancelled by user"));
        return;
      }
      const entry: Pending = {
        attachment, part, out: createWriteStream(part, { flags: "wx" }), hash: createHash("sha256"),
        received: 0, nextSeq: 0, head: false,
        timer: setTimeout(() => fail(requestId, new Error(`timed out receiving attachment ${attachment.name}`), true), IDLE_TIMEOUT_MS),
        resolve: () => {
          try {
            renameSync(part, dest);
            resolve();
          } catch (error) {
            rmSync(part, { force: true });
            reject(error as Error);
          }
        },
        reject,
      };
      entry.out.on("error", error => fail(requestId, error, true));
      signal?.addEventListener("abort", () => fail(requestId, new Error("cancelled by user"), true), { once: true });
      pending.set(requestId, entry);
      send({ type: "attachment_read", requestId, dispatchId, attachmentId: attachment.id });
    });
  }

  function handle(message: AttachmentFrame): void {
    const entry = pending.get(message.requestId);
    if (!entry) return;
    entry.timer.refresh();
    const { attachment } = entry;
    switch (message.type) {
      case "attachment_head":
        if (entry.head || message.size !== attachment.size) {
          fail(message.requestId, new Error(`attachment ${attachment.name} has an unexpected size`), true);
          return;
        }
        entry.head = true;
        return;
      case "attachment_chunk": {
        if (!entry.head || message.seq !== entry.nextSeq) {
          fail(message.requestId, new Error(`attachment ${attachment.name} arrived out of order`), true);
          return;
        }
        entry.nextSeq++;
        const chunk = Buffer.from(message.data, "base64");
        entry.received += chunk.length;
        if (entry.received > attachment.size) {
          fail(message.requestId, new Error(`attachment ${attachment.name} exceeds its declared size`), true);
          return;
        }
        entry.hash.update(chunk);
        entry.out.write(chunk);
        return;
      }
      case "attachment_end": {
        pending.delete(message.requestId);
        clearTimeout(entry.timer);
        const digest = entry.hash.digest("hex");
        entry.out.end(() => {
          if (!entry.head || entry.received !== attachment.size || digest !== attachment.sha256) {
            rmSync(entry.part, { force: true });
            entry.reject(new Error(`attachment ${attachment.name} failed verification`));
            return;
          }
          entry.resolve();
        });
        return;
      }
      case "attachment_error":
        fail(message.requestId, new Error(`center refused attachment ${attachment.name}: ${message.message}`));
        return;
    }
  }

  function closeAll(): void {
    for (const requestId of [...pending.keys()]) fail(requestId, new Error("worker is stopping"));
  }

  return { fetch, handle, closeAll };
}

export type AttachmentFetcher = ReturnType<typeof createAttachmentFetcher>;

async function matches(file: string, attachment: DispatchAttachment): Promise<boolean> {
  try {
    if (statSync(file).size !== attachment.size) return false;
  } catch {
    return false;
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex") === attachment.sha256;
}

/**
 * Make every attachment of a dispatch present and verified inside the run
 * workspace. Idempotent: a replayed dispatch reuses files already verified.
 */
export async function deliverAttachments(fetcher: AttachmentFetcher, dispatch: Dispatch, workspace: string, signal?: AbortSignal):
  Promise<DeliveredAttachment[]> {
  if (!dispatch.attachments?.length) return [];
  const root = path.join(workspace, ".superagent");
  const dir = path.join(workspace, ATTACHMENTS_SUBDIR, dispatch.dispatchId);
  mkdirSync(dir, { recursive: true });
  // Keep delivered files out of the user's version control.
  const ignore = path.join(root, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const delivered: DeliveredAttachment[] = [];
  const used = new Set<string>();
  for (const attachment of dispatch.attachments) {
    // Two attachments may share a display name; keep both.
    let name = attachment.name;
    if (used.has(name)) name = `${attachment.id.slice(0, 8)}-${name}`;
    used.add(name);
    const dest = path.join(dir, name);
    if (!await matches(dest, attachment)) {
      rmSync(dest, { force: true });
      await fetcher.fetch(dispatch.dispatchId, attachment, dest, signal);
    }
    delivered.push({ name: attachment.name, mime: attachment.mime, size: attachment.size, path: dest });
  }
  return delivered;
}

/** The goal the harness sees: the watcher's goal plus where the delivered files are. */
export function goalWithAttachments(goal: string, delivered: DeliveredAttachment[]): string {
  if (!delivered.length) return goal;
  const lines = delivered.map(file => `- ${file.path} (${file.name}, ${file.mime}, ${file.size} bytes)`);
  return `${goal}\n\nFiles the user provided for this work, saved locally:\n${lines.join("\n")}`;
}

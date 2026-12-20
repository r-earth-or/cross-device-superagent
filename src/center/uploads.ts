import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { ReadStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { UPLOAD_MAX_BYTES, type MessageAttachment } from "../protocol/console.js";
import { mimeForPath } from "../shared/mime.js";
import { logError } from "../shared/diagnostics.js";

/**
 * User attachments live in the main agent's own workspace under
 * `uploads/<id>/<name>`: the main agent reads them with its ordinary tools,
 * and the web workbench previews them through the center file route. The
 * sidecar `.meta.json` is the only source of truth for an upload id, so a
 * message can reference attachments by id and never by a client-chosen path.
 */
export const UPLOADS_DIR = "uploads";
const META_FILE = ".meta.json";

/** Image types the model accepts inline; everything else is a file reference. */
const MODEL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Larger images stay file references so one message cannot blow up the prompt. */
export const MODEL_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class UploadError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
  }
}

/** A display-safe single path component; never empty, never "." or "..". */
export function sanitizeUploadName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  // eslint-disable-next-line no-control-regex
  let name = base.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (/^\.+$/.test(name)) name = "";
  if (name.length > 180) {
    const ext = path.extname(name).slice(0, 16);
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name || "file";
}

/** Stream one request body into a fresh upload directory. */
export function saveUpload(workspaceDir: string, req: IncomingMessage, rawName: string): Promise<MessageAttachment> {
  const name = sanitizeUploadName(rawName);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) {
    req.resume();
    return Promise.reject(new UploadError(413, `file exceeds ${UPLOAD_MAX_BYTES} byte limit`));
  }
  const id = randomUUID();
  const dir = path.join(workspaceDir, UPLOADS_DIR, id);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  return new Promise((resolve, reject) => {
    const out = createWriteStream(target, { flags: "wx" });
    const hash = createHash("sha256");
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      // Drain the rest so the client can still read the error response.
      req.resume();
      rmSync(dir, { recursive: true, force: true });
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > UPLOAD_MAX_BYTES) {
        fail(new UploadError(413, `file exceeds ${UPLOAD_MAX_BYTES} byte limit`));
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });
    req.on("aborted", () => fail(new UploadError(400, "upload aborted")));
    req.on("error", fail);
    out.on("error", fail);
    req.on("end", () => {
      if (settled) return;
      if (size === 0) {
        fail(new UploadError(400, "empty upload"));
        return;
      }
      out.end(() => {
        if (settled) return;
        settled = true;
        const attachment: MessageAttachment = {
          id, name, mime: mimeForPath(name), size, path: `${UPLOADS_DIR}/${id}/${name}`, sha256: hash.digest("hex"),
        };
        try {
          writeFileSync(path.join(dir, META_FILE), JSON.stringify({ ...attachment, createdAt: new Date().toISOString() }));
        } catch (error) {
          rmSync(dir, { recursive: true, force: true });
          reject(error);
          return;
        }
        resolve(attachment);
      });
    });
  });
}

/** Resolve an upload id to its attachment, or null when it does not exist. */
export function resolveUpload(workspaceDir: string, id: string): MessageAttachment | null {
  if (!UPLOAD_ID.test(id)) return null;
  const dir = path.join(workspaceDir, UPLOADS_DIR, id);
  try {
    const meta = JSON.parse(readFileSync(path.join(dir, META_FILE), "utf8")) as MessageAttachment;
    if (meta.id !== id || sanitizeUploadName(meta.name) !== meta.name) return null;
    const stat = statSync(path.join(dir, meta.name));
    if (!stat.isFile() || stat.size !== meta.size || !/^[0-9a-f]{64}$/.test(meta.sha256 ?? "")) return null;
    return { id, name: meta.name, mime: meta.mime, size: meta.size, path: `${UPLOADS_DIR}/${id}/${meta.name}`, sha256: meta.sha256 };
  } catch {
    return null;
  }
}

/** The images of a message the model can see inline, in attachment order. */
export function modelImages(workspaceDir: string, attachments: readonly MessageAttachment[] | undefined):
  { type: "image"; data: string; mimeType: string }[] {
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  for (const attachment of attachments ?? []) {
    if (!isModelImage(attachment)) continue;
    const file = path.join(workspaceDir, attachment.path);
    try {
      if (!existsSync(file)) continue;
      images.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType: attachment.mime });
    } catch (error) {
      logError(`reading attachment ${attachment.id}`, error);
    }
  }
  return images;
}

export function isModelImage(attachment: MessageAttachment): boolean {
  return MODEL_IMAGE_MIMES.has(attachment.mime) && attachment.size <= MODEL_IMAGE_MAX_BYTES;
}

/** Open an upload's bytes for delivery to a worker; null when it is gone. */
export function openUpload(workspaceDir: string, id: string): { attachment: MessageAttachment; stream: ReadStream } | null {
  const attachment = resolveUpload(workspaceDir, id);
  if (!attachment) return null;
  return { attachment, stream: createReadStream(path.join(workspaceDir, attachment.path)) };
}

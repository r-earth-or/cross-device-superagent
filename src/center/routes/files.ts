import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";
import mammoth from "mammoth";
import { nameSchema } from "../../protocol/index.js";
import { FILE_TRANSFER_MAX_BYTES } from "../../protocol/worker-ws.js";
import { FS_QUERY_MAX_CHARS, FsListError, listDirectory, searchFiles, type FsListing } from "../../shared/fs-list.js";
import { mimeForPath } from "../../shared/mime.js";
import { logError } from "../../shared/diagnostics.js";
import { json } from "../http-helpers.js";
import { TunnelError, type OpenedFileStream } from "../worker-ws.js";

const DOCX_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

export interface FileRouteContext {
  workspaceDir: string;
  openFileStream(workerId: string, filePath: string, maxBytes?: number): Promise<OpenedFileStream>;
  listFiles?(workerId: string, dirPath: string, query?: string): Promise<FsListing>;
  /** Project folders a device declared; the file tree starts from them. */
  workerRoots?(workerId: string): string[] | null;
  onFileNotFound?(workerId: string, filePath: string): void;
}

function isInsideRoot(targetPath: string, rootPath: string, followSymlink: boolean): boolean {
  if (!existsSync(rootPath)) return false;
  try {
    const root = followSymlink ? realpathSync(rootPath) : path.resolve(rootPath);
    return targetPath === root || targetPath.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

function openCenterWorkspaceFile(workspaceDir: string, requestedPath: string): OpenedFileStream {
  if (!requestedPath || requestedPath.includes("\0")) {
    throw new TunnelError(400, "invalid file path");
  }
  const cleanRel = requestedPath.startsWith("/") ? requestedPath : path.resolve(workspaceDir, requestedPath);
  const lexicalTarget = path.resolve(cleanRel);
  if (!isInsideRoot(lexicalTarget, workspaceDir, false)) {
    throw new TunnelError(403, "center file access is restricted to workspaceDir");
  }
  let real: string;
  try {
    real = realpathSync(cleanRel);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new TunnelError(code === "ENOENT" || code === "ENOTDIR" ? 404 : 403, `cannot access file: ${requestedPath}`);
  }
  if (!isInsideRoot(real, workspaceDir, true)) {
    throw new TunnelError(403, "center file access is restricted to workspaceDir");
  }
  const stat = statSync(real);
  if (!stat.isFile()) {
    throw new TunnelError(400, "path is not a regular file");
  }
  if (stat.size > FILE_TRANSFER_MAX_BYTES) {
    throw new TunnelError(413, `file exceeds ${FILE_TRANSFER_MAX_BYTES} byte limit`);
  }
  const stream = createReadStream(real);
  return {
    head: { size: stat.size, name: path.basename(real), mime: mimeForPath(real) },
    stream: stream as unknown as OpenedFileStream["stream"],
    abort: () => stream.destroy(),
  };
}

/** The center's own tree: strictly confined to workspaceDir, matching file reads. */
async function listCenterWorkspace(workspaceDir: string, requested: string, query?: string): Promise<FsListing> {
  if (requested.includes("\0")) throw new TunnelError(400, "invalid path");
  const cleanRel = requested.startsWith("/") ? requested : path.resolve(workspaceDir, requested);
  if (!isInsideRoot(path.resolve(cleanRel), workspaceDir, false)) {
    throw new TunnelError(403, "center file access is restricted to workspaceDir");
  }
  let real: string;
  try {
    real = realpathSync(cleanRel);
  } catch {
    throw new TunnelError(404, `cannot access directory: ${requested}`);
  }
  if (!isInsideRoot(real, workspaceDir, true)) {
    throw new TunnelError(403, "center file access is restricted to workspaceDir");
  }
  try {
    return query ? await searchFiles(real, query) : await listDirectory(real);
  } catch (err) {
    if (err instanceof FsListError) throw new TunnelError(err.status, err.message);
    throw err;
  }
}

/**
 * GET /console/fs/:workerId            the tree's roots
 * GET /console/fs/:workerId?path=P     one directory
 * GET /console/fs/:workerId?path=P&q=Q files below P matching Q
 */
async function handleFsRoute(ctx: FileRouteContext, res: ServerResponse, workerId: string, url: URL): Promise<void> {
  const dirPath = url.searchParams.get("path") ?? "";
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, FS_QUERY_MAX_CHARS) || undefined;
  if (!dirPath) {
    if (workerId === "center") {
      json(res, 200, { workerId, roots: [{ path: ctx.workspaceDir, label: "主工作区" }] });
      return;
    }
    const declared = ctx.workerRoots?.(workerId);
    if (!declared) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return;
    }
    json(res, 200, { workerId, roots: [...declared.map(root => ({ path: root })), { path: "~", label: "主目录" }] });
    return;
  }
  if (dirPath.length > 4096) {
    json(res, 400, { error: "path too long" });
    return;
  }
  try {
    const listing = workerId === "center"
      ? await listCenterWorkspace(ctx.workspaceDir, dirPath, query)
      : ctx.listFiles ? await ctx.listFiles(workerId, dirPath, query) : null;
    if (!listing) {
      json(res, 501, { error: "directory listing is not available" });
      return;
    }
    json(res, 200, { workerId, ...(query ? { query } : {}), listing });
  } catch (err) {
    if (err instanceof TunnelError) {
      json(res, err.status, { error: err.message });
      return;
    }
    logError("console fs list", err);
    json(res, 502, { error: "failed to list the directory" });
  }
}

async function readStreamToBuffer(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new TunnelError(413, `file exceeds ${maxBytes} byte preview limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function contentDisposition(disposition: "inline" | "attachment", filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Serve files from Center's own workspace (`workerId === "center"`) or from
 * any online Worker over the `/worker/ws` tunnel.
 *
 * Route:
 *   GET /console/files/:workerId?path=... [&download=1] [&preview=docx]
 */
export async function handleFileRoute(
  ctx: FileRouteContext,
  _req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  url: URL,
): Promise<boolean> {
  if (segments[0] !== "console" || (segments[1] !== "files" && segments[1] !== "fs") || segments.length < 3) return false;
  if (segments[1] === "files" && segments.length !== 3) return false;
  if (method !== "GET") {
    json(res, 405, { error: "method not allowed" });
    return true;
  }
  if (segments[1] === "fs") {
    const target = decodeURIComponent(segments[2]);
    if (segments.length !== 3 || (target !== "center" && !nameSchema.safeParse(target).success)) {
      json(res, 400, { error: "invalid workerId" });
      return true;
    }
    await handleFsRoute(ctx, res, target, url);
    return true;
  }

  const workerId = decodeURIComponent(segments[2]);
  if (workerId !== "center" && !nameSchema.safeParse(workerId).success) {
    json(res, 400, { error: "invalid workerId" });
    return true;
  }

  const filePath = url.searchParams.get("path") ?? "";
  if (!filePath) {
    json(res, 400, { error: "missing path parameter" });
    return true;
  }

  let opened: OpenedFileStream;
  try {
    opened = workerId === "center"
      ? openCenterWorkspaceFile(ctx.workspaceDir, filePath)
      : await ctx.openFileStream(workerId, filePath);
  } catch (err) {
    if (err instanceof TunnelError) {
      if (err.status === 404) ctx.onFileNotFound?.(workerId, filePath);
      json(res, err.status, { error: err.message });
      return true;
    }
    logError("console file open", err);
    json(res, 502, { error: "failed to open worker file" });
    return true;
  }

  const preview = url.searchParams.get("preview");
  const download = url.searchParams.get("download") === "1";

  if (preview === "docx") {
    res.on("close", () => {
      if (!res.writableEnded) opened.abort();
    });
    try {
      if (opened.head.size > DOCX_PREVIEW_MAX_BYTES) {
        opened.abort();
        json(res, 413, { error: `docx exceeds ${DOCX_PREVIEW_MAX_BYTES} byte preview limit` });
        return true;
      }
      const buffer = await readStreamToBuffer(opened.stream, DOCX_PREVIEW_MAX_BYTES);
      const result = await mammoth.convertToHtml({ buffer });
      json(res, 200, {
        name: opened.head.name,
        size: opened.head.size,
        html: result.value,
        warnings: result.messages.map(m => m.message),
      });
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof TunnelError) json(res, err.status, { error: err.message });
        else json(res, 422, { error: err instanceof Error ? `DOCX 解析失败：${err.message}` : "DOCX 解析失败" });
      }
    }
    return true;
  }

  const headers: Record<string, string | number> = {
    "content-type": download ? "application/octet-stream" : opened.head.mime,
    "content-length": opened.head.size,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  if (download) {
    headers["content-disposition"] = contentDisposition("attachment", opened.head.name);
  } else {
    headers["content-disposition"] = contentDisposition("inline", opened.head.name);
    if (opened.head.mime.startsWith("image/svg+xml")) {
      headers["content-security-policy"] = "sandbox";
    }
  }

  res.writeHead(200, headers);
  res.on("close", () => {
    if (!res.writableEnded) opened.abort();
  });
  opened.stream.on("error", err => {
    logError("console file stream", err);
    if (!res.destroyed) res.destroy();
  });
  opened.stream.pipe(res);
  return true;
}

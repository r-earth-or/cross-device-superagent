import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY = 128 * 1024;

/**
 * A client-facing HTTP body failure. Only errors of this exact type are ever
 * surfaced to the caller with their status and message; everything else stays
 * behind the generic sanitized 500 so internals never leak.
 */
export class HttpBodyError extends Error {
  readonly status: number;
  constructor(status: 400 | 413, message: string) {
    super(message);
    this.name = "HttpBodyError";
    this.status = status;
  }
}

/** A malformed percent-encoding is a client error, never a 500. */
export function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpBodyError(400, "invalid percent-encoding in request path");
  }
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

export async function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let oversized = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const done = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled || oversized) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        oversized = true;
        chunks.length = 0;
        // Drain and discard the rest of the body instead of destroying the
        // socket, so the client can still read our 413 response. Chunks stop
        // being buffered from here on.
        req.resume();
        fail(new HttpBodyError(413, "request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled || oversized) return;
      if (chunks.length === 0) {
        done({});
        return;
      }
      try {
        done(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        fail(new HttpBodyError(400, "invalid JSON body"));
      }
    });
    req.on("error", err => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

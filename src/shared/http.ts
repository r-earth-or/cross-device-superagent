import { errorMessage, sanitizeSecrets } from "./diagnostics.js";

export function safeWsCloseCode(code: number | undefined): number | undefined {
  if (code === undefined) return undefined;
  if (!Number.isInteger(code) || code < 1000 || code > 4999) return undefined;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return undefined;
  return code;
}

/** RFC 6455 close reason limit is 123 UTF-8 bytes, never splitting multi-byte chars. */
export function truncateWsCloseReason(reason: string, maxBytes = 123): string {
  if (!reason || Buffer.byteLength(reason, "utf8") <= maxBytes) return reason;
  const buf = Buffer.from(reason, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

export class CenterError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(sanitizeSecrets(message));
    this.status = status;
  }
}

const FETCH_TIMEOUT_MS = 15_000;

export async function request(
  config: { baseUrl: string; token: string },
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A practical upper bound: no center round-trip may hang forever. The
      // report socket handler relies on this to answer its caller in time.
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (err) {
    throw new CenterError(0, `center unreachable: ${errorMessage(err)}`);
  }
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!response.ok) {
    const detail = typeof json === "object" && json !== null && "error" in json
      ? String((json as { error: unknown }).error)
      : text.slice(0, 300);
    throw new CenterError(response.status, `center ${method} ${path} failed with ${response.status}: ${detail}`);
  }
  return { status: response.status, json };
}

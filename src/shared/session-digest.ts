import { createHash } from "node:crypto";
import type { SessionListResult } from "../protocol/worker-ws.js";

/**
 * Order-independent digest of one workspace's session list. The worker
 * reports it periodically; the center computes the same digest over the list
 * it fetched, so an unchanged workspace costs one hash comparison instead of
 * a full list transfer.
 */
export function sessionListDigest(sessions: SessionListResult["sessions"]): string {
  const lines = sessions
    .map(entry => [entry.pluginId, entry.sessionId, entry.updatedAt, entry.sizeBytes, entry.title ?? "", entry.resumable ? 1 : 0].join("\u001f"))
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

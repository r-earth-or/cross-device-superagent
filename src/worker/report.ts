import { randomUUID } from "node:crypto";
import { uuidSchema, receiptSchema, reportBodySchema, reportKindSchema } from "../protocol/index.js";
import { openState, loadBinding } from "./state.js";
import { sendReportToSocket } from "./report-socket.js";

const MAX_STDIN = 48 * 1024;

async function readStdinBounded(limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on("data", chunk => {
      total += (chunk as Buffer).length;
      if (total > limit) {
        reject(new Error("report body exceeds payload limit"));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks)));
    process.stdin.on("error", reject);
  });
}

function fail(message: string): never {
  throw new Error(`report: ${message}`);
}

/**
 * Trusted report helper. Usage:
 *   report [--state-dir <dir>] <bindingId> new-id
 *   report [--state-dir <dir>] <bindingId> <reportId> <kind> [--text <text>]
 * Omit --text to read {text, workDone?, refs?} from stdin.
 */
export async function reportMain(args: string[]): Promise<number> {
  const rest = [...args];
  let stateDir: string | undefined;
  if (rest[0] === "--state-dir") {
    if (rest.length < 2 || !rest[1]) {
      fail("--state-dir requires a directory argument");
    }
    stateDir = rest[1];
    rest.splice(0, 2);
  }
  if (rest.length === 2 && rest[1] === "new-id") {
    const [bindingId] = rest;
    if (!uuidSchema.safeParse(bindingId).success) {
      fail("binding id must be a uuid");
    }
    // Generating a report id works offline, before the binding is opened.
    process.stdout.write(`${randomUUID()}\n`);
    return 0;
  }
  const [bindingId, reportId, kind, ...extra] = rest;
  if (!bindingId || !reportId || !kind) {
    fail("usage: report [--state-dir <dir>] <bindingId> <reportId> <kind> [--text <text>]");
  }
  if (extra.length !== 0 && !(extra.length === 2 && extra[0] === "--text")) {
    fail("unexpected extra arguments: use either stdin JSON or exactly --text <text>");
  }
  const kindParsed = reportKindSchema.safeParse(kind);
  if (!kindParsed.success) {
    fail(`invalid kind: ${kind}`);
  }
  if (!uuidSchema.safeParse(reportId).success) {
    fail("report id must be a uuid");
  }

  if (!stateDir) {
    stateDir = process.env.SUPERAGENT_STATE_DIR;
  }
  if (!stateDir) {
    fail("state directory missing: pass --state-dir <dir>");
  }
  const state = openState(stateDir);
  const binding = loadBinding(state, bindingId);
  if (!binding) {
    fail("unknown binding");
  }

  let bodyJson: unknown;
  if (extra.length === 2) {
    bodyJson = { text: extra[1] };
  } else {
    try {
      const raw = await readStdinBounded(MAX_STDIN);
      bodyJson = JSON.parse(raw.toString("utf8"));
    } catch (err) {
      fail(err instanceof Error ? err.message : "invalid body on stdin");
    }
  }
  const bodyParsed = reportBodySchema.safeParse(bodyJson);
  if (!bodyParsed.success) {
    fail("body does not match {text, workDone?, refs?}");
  }

  let reply: unknown;
  try {
    reply = await sendReportToSocket(state.reportSocketPath, {
      bindingId: binding.bindingId,
      capability: binding.capability,
      reportId,
      kind: kindParsed.data,
      body: bodyParsed.data,
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : "worker socket unavailable");
  }

  const receipt = receiptSchema.safeParse(reply);
  if (!receipt.success) {
    const message = typeof reply === "object" && reply !== null && "error" in reply
      ? String((reply as { error: unknown }).error)
      : "report rejected by worker";
    fail(message);
  }
  process.stdout.write(`${JSON.stringify(receipt.data)}\n`);
  return 0;
}

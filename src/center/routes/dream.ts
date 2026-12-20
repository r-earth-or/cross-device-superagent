import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { json, readBody } from "../http-helpers.js";
import type { DreamManager } from "../dream.js";
import { validateTopicSlug } from "../dream/memory-store.js";
import { logError } from "../../shared/diagnostics.js";

const dreamSettingsPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  minIntervalHours: z.number().int().min(1).max(720).optional(),
  startTime: z.union([
    z.literal(""),
    z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
    z.null(),
  ]).optional(),
  minIdleMinutes: z.number().min(0).max(1440).optional(),
  minNewSessions: z.number().int().min(1).max(500).optional(),
  devices: z.record(
    z.string().min(1).max(128),
    z.strictObject({ allowDream: z.boolean().optional() }),
  ).optional(),
});

const dreamRunBodySchema = z.strictObject({
  reason: z.string().trim().min(1).max(300).optional(),
  wait: z.boolean().optional(),
});

export async function handleDreamRoute(
  dream: DreamManager,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  url: URL,
): Promise<boolean> {
  if (segments[0] !== "console" || segments[1] !== "dream") return false;

  if (method === "GET" && segments.length === 2) {
    json(res, 200, {
      settings: dream.settings(),
      nextScheduledAt: dream.nextScheduledAt(),
      watermark: dream.watermark(),
      running: dream.isRunning(),
      currentRun: dream.currentRun(),
      pendingSignals: dream.pendingSignals(),
      runs: dream.listRuns(20),
      memoryPreview: dream.memoryStore.readIndex(),
      topics: dream.memoryStore.listTopics(),
      diaryPreview: dream.memoryStore.readDiary(),
    });
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "settings") {
    const parsed = dreamSettingsPatchSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid dream settings", issues: parsed.error.issues });
      return true;
    }
    const patch = {
      ...parsed.data,
      ...("startTime" in parsed.data && { startTime: parsed.data.startTime ? parsed.data.startTime : null }),
    };
    try {
      const settings = dream.updateSettings(patch);
      json(res, 200, { settings, nextScheduledAt: dream.nextScheduledAt() });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && segments.length === 3 && segments[2] === "run") {
    const raw = await readBody(req);
    const parsed = dreamRunBodySchema.safeParse(raw && typeof raw === "object" ? raw : {});
    if (!parsed.success) {
      json(res, 400, { error: "invalid dream run body", issues: parsed.error.issues });
      return true;
    }
    try {
      const done = dream.startRun("manual", parsed.data.reason);
      if (parsed.data.wait || url.searchParams.get("wait") === "1") {
        const record = await done;
        json(res, 200, { run: record });
        return true;
      }
      void done.catch(err => logError("manual dream run", err));
      json(res, 202, { run: dream.currentRun() ?? dream.listRuns(1)[0] });
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      json(res, status, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  if (method === "GET" && segments.length === 3 && segments[2] === "memory") {
    const diary = url.searchParams.get("diary") === "1";
    const topic = url.searchParams.get("topic");
    if (diary) {
      json(res, 200, { diary: dream.memoryStore.readDiary() });
      return true;
    }
    if (topic) {
      try {
        const slug = validateTopicSlug(topic);
        const content = dream.memoryStore.readTopic(slug);
        if (content === null) {
          json(res, 404, { error: `unknown topic ${slug}` });
          return true;
        }
        json(res, 200, { slug, content });
        return true;
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
    json(res, 200, {
      index: dream.memoryStore.readIndex(),
      topics: dream.memoryStore.listTopics(),
      diary: dream.memoryStore.readDiary(),
    });
    return true;
  }

  if (method === "POST" && segments.length === 5 && segments[2] === "runs" && segments[4] === "rollback") {
    const runId = segments[3];
    try {
      const run = dream.rollback(runId);
      json(res, 200, { run });
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      json(res, status, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  return false;
}

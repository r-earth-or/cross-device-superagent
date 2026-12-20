import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { nameSchema } from "../../protocol/index.js";
import { logError } from "../../shared/diagnostics.js";
import { json, readBody } from "../http-helpers.js";
import type { PortForwardPool } from "../port-pool.js";
import { WebAuth } from "../web-auth.js";
import { TunnelError } from "../worker-ws.js";

const openProxySchema = z.strictObject({
  workerId: z.union([z.literal("center"), nameSchema]),
  port: z.number().int().min(1).max(65535),
  path: z.string().max(4096).optional(),
});

export interface ProxyRouteContext {
  portPool: PortForwardPool;
  bearerToken(req: IncomingMessage): string | null;
}

function trustProxy(): boolean {
  const raw = process.env.SUPERAGENT_TRUST_PROXY?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function requestOriginInfo(req: IncomingMessage): { protocol: "http" | "https"; hostHeader?: string } {
  const trusted = trustProxy();
  const forwardedProto = trusted ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() : "";
  const protocol: "http" | "https" = (forwardedProto === "https" || forwardedProto === "http")
    ? forwardedProto
    : (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  const forwardedHost = trusted ? String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim() : "";
  const directHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
  return { protocol, hostHeader: forwardedHost || directHost };
}

/**
 * Port-forwarding control route:
 *   POST /console/proxy/open  -> allocates dynamic origin port (or subdomain slot) & returns ticket URL
 */
export async function handleProxyRoute(
  ctx: ProxyRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (segments[0] !== "console" || segments[1] !== "proxy") return false;

  if (method === "POST" && segments.length === 3 && segments[2] === "open") {
    const parsed = openProxySchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid proxy open request" });
      return true;
    }
    const sessionToken = ctx.bearerToken(req) ?? WebAuth.tokenFromRequest(req) ?? "";
    const { protocol, hostHeader } = requestOriginInfo(req);
    try {
      const slot = await ctx.portPool.openSlot({
        workerId: parsed.data.workerId,
        port: parsed.data.port,
        path: parsed.data.path,
        protocol,
        hostHeader,
        sessionToken,
      });
      json(res, 200, slot);
    } catch (err) {
      if (err instanceof TunnelError) {
        json(res, err.status, { error: err.message });
      } else {
        logError("open proxy slot", err);
        json(res, 500, { error: "failed to allocate proxy port" });
      }
    }
    return true;
  }

  return false;
}

import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { connect, getCACertificates } from "node:tls";

export function localProxyLocation(location: string, authority: string): string {
  const upstream = /^https?:\/\/([^/?#]+)(.*)$/i.exec(location);
  if (upstream?.[1] !== authority) return location;
  const target = upstream[2] ?? "";
  if (target.startsWith("//")) return location;
  return target.startsWith("/") ? target : `/${target}`;
}

function localAddresses(): string[] {
  const interfaces = Object.values(networkInterfaces()).flatMap(entries => entries ?? []);
  return [...new Set(["127.0.0.1", "::1",
    ...interfaces.filter(entry => !entry.internal && entry.family === "IPv4").map(entry => entry.address),
    ...interfaces.filter(entry => !entry.internal && entry.family === "IPv6" && !entry.scopeid).map(entry => entry.address),
  ])];
}

function probe(hostname: string, port: number): Promise<"http" | "https" | null> {
  return new Promise(resolve => {
    let connected = false;
    // Inspect only the handshake. The actual request authenticates the
    // certificate and sends user data only after validation succeeds.
    const socket = connect({ host: hostname, port, rejectUnauthorized: false });
    const finish = (protocol: "http" | "https" | null) => {
      socket.destroy();
      resolve(protocol);
    };
    socket.once("connect", () => { connected = true; });
    socket.once("secureConnect", () => finish("https"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code?.startsWith("ERR_SSL_") && ![
        "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_HTTP_REQUEST", "ERR_SSL_PACKET_LENGTH_TOO_LONG",
      ].includes(error.code) ? "https" : connected ? "http" : null));
    socket.once("close", () => resolve(connected ? "http" : null));
    socket.setTimeout(650, () => finish(connected ? "http" : null));
  });
}

export function createProxyUpstreamResolver(caFile = process.env.SUPERAGENT_PROXY_CA_FILE) {
  const ca = caFile ? [...getCACertificates("default"), readFileSync(caFile, "utf8")] : undefined;
  const cache = new Map<number, { expires: number; target: ReturnType<typeof discover> }>();
  async function discover(port: number) {
    for (const hostname of localAddresses()) {
      const protocol = await probe(hostname, port);
      if (!protocol) continue;
      const host = hostname.includes(":") ? `[${hostname}]` : hostname;
      return { hostname, secure: protocol === "https", authority: `${host}:${port}`, ca };
    }
    throw new Error(`No local service is listening on port ${port}.`);
  }
  return {
    resolve(port: number) {
      const now = Date.now();
      const cached = cache.get(port);
      if (cached && cached.expires > now) return cached.target;
      if (cache.size >= 128) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      const target = discover(port);
      cache.set(port, { expires: now + 30_000, target });
      return target.catch(error => {
        if (cache.get(port)?.target === target) cache.delete(port);
        throw error;
      });
    },
    forget(port: number) { cache.delete(port); },
  };
}

/**
 * Security policy helpers for port forwarding and capability gates.
 *
 * Possible future hardening:
 * - Ed25519 device identity keys + mTLS on /worker/ws
 * - Center-signed short-lived capability tokens per sensitive operation
 */

export const BLOCKED_PROXY_PORTS: ReadonlySet<number> = new Set([
  22, // SSH
  3389, // RDP
  5900, 5901, 5902, 5903, 5904, 5905, 5906, 5907, 5908, 5909, 5910, // VNC
  5985, 5986, // WinRM
]);

function blockedPortLabel(port: number): string {
  if (port === 22) return " (SSH)";
  if (port === 3389) return " (RDP)";
  if (port >= 5900 && port <= 5910) return " (VNC)";
  if (port === 5985 || port === 5986) return " (WinRM)";
  return "";
}

export function isBlockedProxyPort(
  port: number,
  extraBlocked?: Iterable<number>,
): { blocked: boolean; reason?: string } {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { blocked: true, reason: "invalid port" };
  }
  if (BLOCKED_PROXY_PORTS.has(port)) {
    return { blocked: true, reason: `port ${port}${blockedPortLabel(port)} forwarding is prohibited` };
  }
  if (extraBlocked) {
    for (const p of extraBlocked) {
      if (p === port) return { blocked: true, reason: `port ${port} (center internal port) forwarding is prohibited` };
    }
  }
  return { blocked: false };
}

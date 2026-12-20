export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sanitizeSecrets(text: string): string {
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 12 && /(?:TOKEN|PASSWORD|SECRET|ACCESS_KEY|API_?KEY)$/i.test(name)) {
      text = text.replaceAll(value, () => "[redacted]");
    }
  }
  return text
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, "$1[redacted]")
    .replace(/(\b(?:api[_-]?key|password|passwd|credential|(?:access|refresh|auth|api|bearer|session|secret|client|id|oauth|csrf|worker|cli|web|bot|private|public)[_-]?token|token(?![s\w])|secret)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@");
}

export function logError(context: string, error: unknown): void {
  let detail = error instanceof Error ? error.stack ?? error.message : String(error);
  if (error instanceof Error && error.cause !== undefined) {
    detail += "\nCaused by: " + errorMessage(error.cause);
  }
  process.stderr.write(sanitizeSecrets(context + ": " + detail).slice(0, 16384) + "\n");
}

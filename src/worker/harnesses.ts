import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

function findOnPath(binary: string): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? [`${binary}.exe`, `${binary}.cmd`, binary] : [binary];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * Where a harness executable is: the configured command (absolute, or a
 * name looked up on PATH), else `binary` on PATH. Null when not installed.
 */
export function locateBinary(binary: string, configured?: string): string | null {
  if (configured) return path.isAbsolute(configured) ? configured : findOnPath(configured);
  return findOnPath(binary);
}

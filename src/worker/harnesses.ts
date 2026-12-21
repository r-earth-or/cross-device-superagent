import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

function pathEnvValue(env: NodeJS.ProcessEnv): string {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
  return entry?.[1] ?? "";
}

function findOnPath(binary: string): string | null {
  const dirs = pathEnvValue(process.env).split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32"
    ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`, binary]
    : [binary];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, mode);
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

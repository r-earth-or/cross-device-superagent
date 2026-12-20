// Stamp the compiled build mode into dist/shared/build-mode.js and omit the
// dev-only Center plugin registry module from production builds.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dev = process.env.SUPERAGENT_DEV_BUILD === "1";

const buildModeFile = resolve(root, "dist/shared/build-mode.js");
mkdirSync(dirname(buildModeFile), { recursive: true });
writeFileSync(buildModeFile, `export const DEV_BUILD = ${dev};\n`);

if (!dev) {
  rmSync(resolve(root, "dist/center/dev-plugin-registry.js"), { force: true });
  rmSync(resolve(root, "dist/center/dev-plugin-registry.d.ts"), { force: true });
}

console.log(`build mode: ${dev ? "dev" : "prod"}${dev ? " (dev plugin registry enabled)" : " (dev plugin registry omitted)"}`);

// Copy the web static shells (HTML/CSS) into dist alongside the browser
// client that tsc -p tsconfig.web.json compiles there. Stale shells from
// earlier builds are removed first so deleted sources never linger.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const from = resolve(root, "src/web/static");
const to = resolve(root, "dist/web-static");
mkdirSync(to, { recursive: true });
for (const name of ["login.html", "workbench.html", "style.css"]) {
  rmSync(resolve(to, name), { force: true });
  cpSync(resolve(from, name), resolve(to, name));
}
const vendorDir = resolve(to, "vendor");
mkdirSync(vendorDir, { recursive: true });
const mermaidSrc = resolve(root, "node_modules/mermaid/dist/mermaid.min.js");
const mermaidDst = resolve(vendorDir, "mermaid.min.js");
rmSync(mermaidDst, { force: true });
cpSync(mermaidSrc, mermaidDst);
console.log(`copied web static assets: ${from} -> ${to}`);

import { errorMessage, sanitizeSecrets } from "../shared/diagnostics.js";
import { runMain } from "./run.js";
import { reportMain } from "./report.js";
import { attachMain } from "./attach.js";
import { workerVersion } from "./build-info.js";


async function main(): Promise<number> {
  const [command = "run", ...rest] = process.argv.slice(2);
  switch (command) {
    case "run":
      return runMain();
    case "report":
      return reportMain(rest);
    case "attach":
      return attachMain(rest);
    case "version":
      process.stdout.write(`${JSON.stringify({ version: workerVersion(), node: process.versions.node })}\n`);
      return 0;
    default:
      process.stderr.write(`worker: unknown command ${command}; expected run, report, attach or version\n`);
      return 1;
  }
}

main()
  .then(code => {
    process.exitCode = code;
  })
  .catch(err => {
    const message = errorMessage(err);
    process.stderr.write(`worker: ${sanitizeSecrets(message)}\n`);
    process.exitCode = 1;
  });

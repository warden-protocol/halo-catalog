// Runs the smoke test (test/smoke.mjs) in Electron with a temp folder of its own, and removes
// that folder once Electron has really exited. Electron keeps writing to its profile while it
// quits, so the test can't clean up after itself from the inside; this wrapper can.
//   node test/run-smoke.mjs      (after `npm run build`; `npm run smoke` does both)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const electron = createRequire(import.meta.url)("electron"); // the path of the Electron binary
const work = mkdtempSync(join(tmpdir(), "halo-models-smoke-"));
const cleanup = () => {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
};

const child = spawn(electron, [join(here, "smoke.mjs")], { cwd: join(here, ".."), stdio: "inherit", env: { ...process.env, SMOKE_WORK: work } });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => {
  // Give Electron's helper processes a moment to let go of the profile.
  setTimeout(() => {
    cleanup();
    process.exit(code ?? (signal ? 1 : 0));
  }, 500);
});
child.on("error", (err) => {
  console.error(`could not start Electron: ${err.message}`);
  cleanup();
  process.exit(1);
});

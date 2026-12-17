/**
 * Loaded before every test file (see the "test" script). Two jobs:
 *
 *  1. Every temp folder a test makes goes under one folder for this process, removed when the
 *     process exits, whether the test passed, failed or threw. Tests keep calling mkdtemp(tmpdir())
 *     as they always did; os.tmpdir() reads TMPDIR, which is pointed at that folder here.
 *  2. Once an hour at most, folders that earlier runs (before this existed, or killed outright)
 *     left behind in the real temp folder are removed when they are more than an hour old.
 *
 * It also keeps test runs away from a real Hugging Face token, real indexers and the real gas sponsor.
 */
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LEAKED = /^(halo-|mesh-ollama-|halo_)/;
const HOUR = 60 * 60 * 1000;

/** Remove this project's test folders older than an hour from `dir`. Returns how many went. */
export function sweepLeakedTempDirs(dir: string, olderThanMs = HOUR, now = Date.now()): number {
  let removed = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!LEAKED.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (!st.isDirectory() || now - st.mtimeMs < olderThanMs) continue;
      rmSync(path, { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch {
      // Someone else's, or already gone.
    }
  }
  return removed;
}

function sweepOncePerHour(dir: string): void {
  const stamp = join(dir, ".halo-models-test-sweep");
  try {
    if (Date.now() - statSync(stamp).mtimeMs < HOUR) return;
  } catch {
    // No stamp yet.
  }
  try {
    writeFileSync(stamp, "");
    utimesSync(stamp, new Date(), new Date());
  } catch {
    return; // can't write here: leave it alone
  }
  sweepLeakedTempDirs(dir);
}

if (!process.env.HALO_MODELS_TEST_TMP) {
  const real = realpathSync(tmpdir());
  sweepOncePerHour(real);
  const mine = mkdtempSync(join(real, "halo-test-run-"));
  process.env.HALO_MODELS_TEST_TMP = mine;
  process.env.TMPDIR = mine;
  // The test runner starts one process per file; they inherit TMPDIR and this marker, so only
  // the process that made the folder removes it, after all of them are done.
  process.on("exit", () => {
    try {
      rmSync(mine, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Swept next time.
    }
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, () => process.exit(130));
}

delete process.env.HF_TOKEN;
delete process.env.HUGGING_FACE_HUB_TOKEN;
delete process.env.HALO_MODELS_INDEXERS;
// No test reaches the real gas sponsor; tests that need one start their own.
process.env.HALO_MODELS_GAS_SPONSOR = "";

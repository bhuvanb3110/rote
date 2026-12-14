// CI's evidence credential gate (step-13.md reviewer decision 11, D67): fails if any ROTE_CRED_* value from
// .env.example appears, as a whole token, in NEWLY WRITTEN evidence. Prints the file and the key, never the value.
//
//   npm run check:evidence-creds -- --base <git ref>   files under evidence/ added or modified since <ref>
//                                                      (merge-base with HEAD; default origin/main)
//   npm run check:evidence-creds -- --dir <folder>     every file under <folder> (a report CI just wrote)
//
// Evidence committed before the fix is not rewritten (36 worker-inspect.json files with the public fakes: past
// evidence stays as recorded), so the git mode reads only what a branch adds or changes; a file moved unchanged
// (a pure rename, as in the repo tidy, D90) is not newly written.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { describeHits, envExampleCredentials, filesUnder, scanFilesForCredentials, writtenEvidenceFromNameStatus } from "./lib/evidenceRedaction.js";

const run = promisify(execFile);

/** --name value / --name=value (not scripts/lib/compose.ts's: that module loads the mock bank). */
function argValue(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function git(args: string[]): Promise<string> {
  return (await run("git", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/** Files under evidence/ added, copied, modified, or renamed with a change, between merge-base(base, HEAD) and HEAD. */
async function changedEvidence(base: string): Promise<string[]> {
  const mergeBase = (await git(["merge-base", base, "HEAD"])).trim();
  const out = await git(["diff", "--name-status", "-M", "--diff-filter=ACMR", "-z", `${mergeBase}`, "HEAD", "--", "evidence"]);
  return writtenEvidenceFromNameStatus(out).filter((f) => existsSync(f));
}

async function main(): Promise<void> {
  const dir = argValue("dir");
  const credentials = await envExampleCredentials();
  if (Object.keys(credentials).length === 0) throw new Error(".env.example has no ROTE_CRED_* values: nothing to search for (the gate would pass vacuously)");
  let files: string[];
  let scope: string;
  if (dir) {
    files = existsSync(dir) ? await filesUnder(dir) : [];
    scope = `every file under ${dir}`;
  } else {
    const raw = argValue("base")?.trim();
    // A push that creates a branch has an all-zero "before"; fall back to main.
    const base = !raw || /^0+$/.test(raw) ? "origin/main" : raw;
    files = await changedEvidence(base);
    scope = `evidence/ files added or modified since merge-base(${base}, HEAD), pure renames excluded`;
  }
  const hits = await scanFilesForCredentials(files, credentials);
  console.log(`evidence credential gate: ${files.length} file(s) scanned (${scope}); ${Object.keys(credentials).length} ROTE_CRED_* values from .env.example`);
  if (hits.length === 0) {
    console.log("evidence credential gate: PASS (no credential value found)");
    return;
  }
  for (const line of describeHits(hits)) console.log(`  LEAK ${line}`);
  console.log(`evidence credential gate: FAIL (${hits.length} file(s))`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`evidence credential gate: ERROR ${(err as Error).message}`);
  process.exitCode = 1;
});

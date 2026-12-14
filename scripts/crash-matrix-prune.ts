// npm run crash-matrix:prune -- <dir>: applies the screenshot rule (scripts/lib/screenshotRule.ts, D88) to a crash
// matrix run that is already on disk, reading each scenario's verdict from <dir>/matrix.md. The same code
// scripts/crash-matrix.ts runs at the end of every run. Refuses a folder with no matrix.md or a scenario folder that is
// missing; prints the report it writes to <dir>/screenshots-pruned.txt.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pruneCrashMatrixScreenshots, scenarioDirName, verdictsFromMatrixMd } from "./lib/screenshotRule.js";

async function main(): Promise<void> {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: npm run crash-matrix:prune -- <crash-matrix run folder>");
  const verdicts = verdictsFromMatrixMd(await readFile(path.join(dir, "matrix.md"), "utf8"));
  const missing = verdicts.filter((v) => !existsSync(path.join(dir, scenarioDirName(v.name))));
  if (missing.length > 0) throw new Error(`scenario folder(s) missing under ${dir}: ${missing.map((v) => scenarioDirName(v.name)).join(", ")}`);
  const { report } = await pruneCrashMatrixScreenshots(dir, verdicts);
  console.log(report);
}

main().catch((err) => {
  console.error(`crash-matrix:prune: ${(err as Error).message}`);
  process.exitCode = 1;
});

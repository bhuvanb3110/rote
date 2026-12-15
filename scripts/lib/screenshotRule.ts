// The screenshot rule for committed crash-matrix evidence (13a's review rule, applied by hand in 12c; enforced by the
// script since Step 17, D88): keep the PNGs of every FAILING scenario, plus one canonical passing scenario's, and
// delete the rest. Every run.jsonl, worker log and JSON file is kept. The canonical scenario is `after-submit` (the
// crash-after-Submit path the fleet exists for); when a run did not include it, or it failed, the first passing
// scenario in run order.
//
// Pure planning (planScreenshotPrune, verdictsFromMatrixMd, pruneReport) is tested in screenshotRule.test.ts; the
// file-system part (pruneCrashMatrixScreenshots) lists and deletes.
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const CANONICAL_SCENARIO = "after-submit";
export const PRUNE_REPORT_FILE = "screenshots-pruned.txt";

/** One scenario of a run: its name as the matrix prints it, whether it passed, and its PNGs (paths under the run). */
export interface ScenarioShots {
  name: string;
  passed: boolean;
  pngs: string[];
}

export interface PrunePlan {
  /** The passing scenario whose PNGs are kept, or null when none passed. */
  canonical: string | null;
  keep: string[];
  remove: string[];
}

/** The folder a scenario writes to (scripts/crash-matrix.ts): a two-fault scenario's `>` becomes `__`. */
export function scenarioDirName(name: string): string {
  return name.replace(">", "__");
}

export function planScreenshotPrune(scenarios: readonly ScenarioShots[]): PrunePlan {
  const passing = scenarios.filter((s) => s.passed);
  const canonical = (passing.find((s) => s.name === CANONICAL_SCENARIO) ?? passing[0])?.name ?? null;
  const keep: string[] = [];
  const remove: string[] = [];
  for (const s of scenarios) (s.passed && s.name !== canonical ? remove : keep).push(...s.pngs);
  return { canonical, keep, remove };
}

/**
 * Each scenario's verdict from a run's matrix.md, in run order: the first cell is the scenario in backticks, the last
 * is `ok` or the failure in bold. Throws when the table has no scenario row.
 */
export function verdictsFromMatrixMd(md: string): Array<{ name: string; passed: boolean }> {
  const rows: Array<{ name: string; passed: boolean }> = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*`([^`]+)`\s*\|.*\|\s*([^|]*?)\s*\|\s*$/.exec(line);
    if (m) rows.push({ name: m[1]!, passed: m[2] === "ok" });
  }
  if (rows.length === 0) throw new Error("matrix.md has no scenario rows");
  return rows;
}

/** The report written next to matrix.md (12c's format, evidence/history/step-12c/crash-matrix-pruned.txt). */
export function pruneReport(scenarios: readonly ScenarioShots[], plan: PrunePlan): string {
  const width = Math.max(...scenarios.map((s) => scenarioDirName(s.name).length)) + 4;
  const failing = scenarios.filter((s) => !s.passed).length;
  const lines = [
    "Screenshots pruned from the crash matrix (the screenshot rule: PNGs only for failing scenarios plus one canonical run;",
    "scripts/lib/screenshotRule.ts). Every run.jsonl, worker log and JSON file is kept. Counts are PNGs per scenario before",
    "pruning.",
    "",
    `${scenarios.length - failing}/${scenarios.length} scenarios passed; canonical: ${plan.canonical ?? "none (no scenario passed)"}.`,
    "",
    ...scenarios.map((s) => {
      const what = !s.passed ? "kept (failing)" : s.name === plan.canonical ? "kept (canonical)" : "deleted";
      return `${scenarioDirName(s.name).padEnd(width)}${String(s.pngs.length).padStart(3)} ${what}`;
    }),
    "",
    `total before: ${plan.keep.length + plan.remove.length}; kept: ${plan.keep.length}`,
    "",
  ];
  return lines.join("\n");
}

async function pngsUnder(dir: string, root: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw err;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await pngsUnder(full, root)));
    else if (e.isFile() && e.name.toLowerCase().endsWith(".png")) out.push(path.relative(root, full));
  }
  return out.sort();
}

/**
 * Applies the rule to a finished run in `outDir`: lists each scenario's PNGs, deletes those the plan removes, and
 * writes PRUNE_REPORT_FILE. `verdicts` in run order.
 */
export async function pruneCrashMatrixScreenshots(
  outDir: string,
  verdicts: ReadonlyArray<{ name: string; passed: boolean }>,
): Promise<{ plan: PrunePlan; report: string }> {
  const scenarios: ScenarioShots[] = [];
  for (const v of verdicts) scenarios.push({ ...v, pngs: await pngsUnder(path.join(outDir, scenarioDirName(v.name)), outDir) });
  const plan = planScreenshotPrune(scenarios);
  for (const file of plan.remove) await rm(path.join(outDir, file));
  const report = pruneReport(scenarios, plan);
  await writeFile(path.join(outDir, PRUNE_REPORT_FILE), report);
  return { plan, report };
}

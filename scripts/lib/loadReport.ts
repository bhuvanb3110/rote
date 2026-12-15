// The load test's report files (docs/history/plans/step-15.md; D79), from a matrix folder alone: <out>/plan.json and every
// <out>/<run>/run.json -> <out>/summary.json, <out>/summary.md and <out>/throughput.svg. Used by scripts/load-test.ts
// after every run (so a partial summary always exists) and by scripts/load-report.ts on its own.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderChartSvg, renderMarkdown, summarize, type LoadSummary, type PlannedRun, type RunRecord } from "./load.js";

export interface MatrixPlan {
  version: 1;
  createdAt: string;
  command: string;
  config: { workers: number[]; reps: number; jobs: number; cap: number; drainTimeoutMs: number; warmup: { workers: number; jobs: number } | null };
  runs: PlannedRun[];
  /** The Docker VM's CPUs, read when the plan was made. */
  vmCpus: number | null;
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readRecords(outDir: string, plan: MatrixPlan): Promise<Map<string, RunRecord>> {
  const records = new Map<string, RunRecord>();
  for (const p of plan.runs) {
    const r = await readJson<RunRecord>(path.join(outDir, p.id, "run.json"));
    if (r) records.set(p.id, r);
  }
  return records;
}

export async function writeReport(outDir: string): Promise<LoadSummary> {
  const plan = await readJson<MatrixPlan>(path.join(outDir, "plan.json"));
  if (!plan) throw new Error(`${outDir}/plan.json not found: not a load-test folder`);
  const summary = summarize(plan.runs, await readRecords(outDir, plan), new Date().toISOString(), { vmCpus: plan.vmCpus });
  await writeFile(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  await writeFile(
    path.join(outDir, "summary.md"),
    renderMarkdown(summary, { runLink: (id) => `${id}/check.txt`, capSet: plan.config.cap, vmCpus: plan.vmCpus }) +
      "\n![Throughput against workers](throughput.svg)\n",
  );
  await writeFile(
    path.join(outDir, "throughput.svg"),
    renderChartSvg(summary, {
      title: "Throughput against workers",
      subtitle: `${plan.config.jobs} transfers per run, no faults; ${plan.config.reps} runs per worker count; one laptop (Docker: ${plan.vmCpus ?? "?"} CPUs)`,
    }),
  );
  return summary;
}

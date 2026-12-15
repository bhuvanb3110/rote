// Rewrites a load-test folder's summary.json, summary.md and throughput.svg from its run folders alone
// (scripts/lib/loadReport.ts). scripts/load-test.ts does this after every run; this is for a re-render.
//
//   npm run load-report -- --out evidence/runs/load-test/<name>
import path from "node:path";
import { argValue } from "./lib/compose.js";
import { writeReport } from "./lib/loadReport.js";

const out = argValue("out");
if (!out) {
  console.error("load-report: --out <dir> is required (the load test's folder)");
  process.exit(2);
}
const summary = await writeReport(path.resolve(out));
console.log(`${out}: RESULT ${summary.result}, ${summary.finished}/${summary.planned} runs; summary.md, summary.json, throughput.svg written`);
for (const w of summary.byWorkers) {
  console.log(`  ${w.workers} worker(s): ${w.jobsPerMin.median?.toFixed(1) ?? "-"} jobs/min (${w.jobsPerMin.values.map((v) => v.toFixed(1)).join(", ")}); oracle PASS ${w.oraclePass}/${w.runs.length}`);
}

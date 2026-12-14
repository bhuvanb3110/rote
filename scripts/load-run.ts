// One load-test run (docs/history/plans/step-15.md; D79). scripts/load-test.ts runs the whole matrix with it, one child
// process per run; it can also be run alone:
//
//   npm run load-run -- --workers 4 --jobs 200 --out <dir> [--cap 8] [--drain-timeout 30m] [--warmup] [--keep-up]
//
// No chaos: no kills, no pauses, every bank fault knob off. The observability stack is stopped (reviewer decision 9).
//   1. Postgres, the bank and the API up; the queue tables truncated; the bank's ledger reset, its knobs off.
//   2. The per-bank cap: tenants.max_concurrent set to --cap (default 8) for every bank, so it never binds; the
//      values found are restored at the end, whatever happens.
//   3. N workers up and healthy BEFORE the first enqueue (browser start-up is not timed).
//   4. Samples every ~3 s: docker stats (CPU, memory per container), the Docker VM's CPU busy share and available
//      memory (/proc/stat and /proc/meminfo read inside the Postgres container: the VM kernel's), the host's free
//      memory and CPU.
//   5. --jobs transfers enqueued through the API (tenants in turn), then a drain until every job is settled.
//   6. The ledger oracle (D32), OOMKilled on every container, the metrics (scripts/lib/load.ts), the evidence.
//      run.json is written LAST: its presence is what marks the run finished (load-test.ts resumes on it).
// The worker, API and bank containers are stopped at the end (unless --keep-up), so the next run gets a fresh bank.
// Exit 0 when the run completed and its oracle passed; 1 otherwise (the run is still recorded).
import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { jobSettled } from "../src/fleet/stateMachine.js";
import { checkLedger, fetchLedger, readJobs } from "../src/oracle/index.js";
import { createPool, databaseUrlFromEnv, redactDatabaseUrl, type Pool } from "../src/queue/index.js";
import { argFlag, argValue, createDocker, dockerEnv, FAKE_CREDS, http, parseDuration, toMiB } from "./lib/compose.js";
import { describeHits, evidenceCredentialGate } from "./lib/evidenceRedaction.js";
import { gitCommitStamp } from "./lib/git.js";
import {
  cpuBusyPct,
  parseCpuPerc,
  parseMeminfo,
  parseProcStat,
  resourceStats,
  runMetrics,
  type CpuTicks,
  type RunRecord,
  type Sample,
} from "./lib/load.js";

const API = "http://127.0.0.1:8080";
const BANK = "http://127.0.0.1:4100";
const TENANTS = ["tenant-a", "tenant-b", "tenant-c"];
const POSTGRES_CONTAINER = "rote-postgres-1";
const OBSERVABILITY_SERVICES = ["jaeger", "prometheus", "grafana"];
/** Pause between two samples; a `docker stats --no-stream` call itself takes about 2 s. */
const SAMPLE_PAUSE_MS = 1000;

const WORKERS = Number(argValue("workers"));
const JOBS = Number(argValue("jobs") ?? 200);
const CAP = Number(argValue("cap") ?? 8);
const DRAIN_TIMEOUT_MS = parseDuration(argValue("drain-timeout") ?? "30m");
const OUT = argValue("out");
const ID = argValue("id") ?? `adhoc-w${WORKERS}`;
const INDEX = Number(argValue("index") ?? 0);
const REP = argValue("rep") !== undefined ? Number(argValue("rep")) : null;
const WARMUP = argFlag("warmup");
const KEEP_UP = argFlag("keep-up");
if (!(Number.isInteger(WORKERS) && WORKERS >= 1 && WORKERS <= 32)) throw new Error("--workers must be an integer in 1..32");
if (!(Number.isInteger(JOBS) && JOBS >= 1)) throw new Error("--jobs must be a positive integer");
if (!(Number.isInteger(CAP) && CAP >= 1 && CAP <= 100)) throw new Error("--cap must be an integer in 1..100 (the column's CHECK)");
if (!OUT) throw new Error("--out <dir> is required");

const { docker, dockerJson, waitHealthy } = createDocker(dockerEnv(WORKERS));
const lines: string[] = [];
function log(line: string): void {
  console.log(line);
  lines.push(line);
}

const started = new Date();
const record: RunRecord = {
  version: 1,
  id: ID,
  index: INDEX,
  workers: WORKERS,
  jobs: JOBS,
  warmup: WARMUP,
  rep: REP,
  commit: "unknown",
  startedAt: started.toISOString(),
  wallMs: 0,
  completed: false,
  error: null,
  cap: { set: CAP, found: {}, restored: false },
  drainTimedOut: false,
  oracle: { pass: false, duplicates: 0, lost: 0, counts: {}, ledgerRows: 0 },
  breakerOpens: 0,
  oom: [],
  workersNotRunning: [],
  metrics: null,
  resources: null,
  problems: [],
};

// --- The sampler ------------------------------------------------------------------------------------------------

const samples: Sample[] = [];
let sampling = false;
let sampler: Promise<void> = Promise.resolve();

function hostCpuTicks(): CpuTicks {
  let total = 0;
  let idle = 0;
  for (const c of os.cpus()) {
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    idle += c.times.idle;
  }
  return { total, idle };
}

function startSampler(): void {
  sampling = true;
  sampler = (async () => {
    let prevVm: CpuTicks | null = null;
    let prevHost = hostCpuTicks();
    while (sampling) {
      const [stats, proc] = await Promise.all([
        dockerJson<{ Name: string; MemUsage: string; CPUPerc: string }>(["stats", "--no-stream", "--format", "json"]).catch(() => []),
        docker(["exec", POSTGRES_CONTAINER, "cat", "/proc/stat", "/proc/meminfo"], 30_000).catch(() => ""),
      ]);
      const atMs = Date.now();
      const vmTicks = parseProcStat(proc);
      const mem = parseMeminfo(proc);
      const hostTicks = hostCpuTicks();
      samples.push({
        at: new Date(atMs).toISOString(),
        atMs,
        containers: stats
          .filter((r) => r.Name.startsWith("rote-"))
          .map((r) => ({ name: r.Name, cpuPct: parseCpuPerc(r.CPUPerc), memMiB: toMiB(r.MemUsage.split("/")[0]!.trim()) })),
        vm: { busyPct: cpuBusyPct(prevVm, vmTicks), availableMiB: mem?.availableMiB ?? null, totalMiB: mem?.totalMiB ?? null },
        host: { freeMiB: os.freemem() / 1024 / 1024, busyPct: cpuBusyPct(prevHost, hostTicks) },
      });
      prevVm = vmTicks;
      prevHost = hostTicks;
      await new Promise((resolve) => setTimeout(resolve, SAMPLE_PAUSE_MS));
    }
  })();
}

async function stopSampler(): Promise<void> {
  sampling = false;
  await sampler;
}

// --- The run ----------------------------------------------------------------------------------------------------

let pool: Pool | null = null;
let capChanged = false;
let t0 = 0;
let workEnd = 0;

async function bankControl(control: string): Promise<string> {
  const res = await fetch(`${BANK}/control/${control}`);
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`GET /control/${control} -> HTTP ${res.status}: ${text}`);
  return text;
}

async function run(): Promise<void> {
  const dir = OUT!;
  log(`Load run ${ID}${WARMUP ? " (WARM-UP: discarded from every figure)" : ""}, started ${started.toISOString()} (code ${record.commit})`);
  log(`workers: ${WORKERS}, jobs: ${JOBS}, no chaos (no kills, no pauses, no bank faults); per-bank cap set to ${CAP}; drain timeout ${DRAIN_TIMEOUT_MS} ms`);

  // Observability off (reviewer decision 9): stopped if a previous run or a demo left it up.
  await docker(["compose", "stop", ...OBSERVABILITY_SERVICES], 120_000).catch(() => undefined);
  await docker(["compose", "up", "-d", "--build", "postgres", "bank", "api"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1 }, 180_000);
  const dbUrl = databaseUrlFromEnv();
  pool = createPool({ connectionString: dbUrl, max: 4 });
  log(`database: ${redactDatabaseUrl(dbUrl)}`);

  // The per-bank cap, raised (it is a column, not an env variable: D18's tenants.max_concurrent).
  const found = (await pool.query<{ id: string; max_concurrent: number }>("SELECT id, max_concurrent FROM tenants ORDER BY id")).rows;
  record.cap.found = Object.fromEntries(found.map((r) => [r.id, r.max_concurrent]));
  await pool.query("UPDATE tenants SET max_concurrent = $1", [CAP]);
  capChanged = true;
  log(`per-bank cap: tenants.max_concurrent was ${found.map((r) => `${r.id}=${r.max_concurrent}`).join(", ")}; set to ${CAP} for this run`);

  await pool.query("TRUNCATE jobs, job_attempts, job_verifications, breakers, breaker_events RESTART IDENTITY CASCADE");
  const reset = await fetch(`${BANK}/control/ledger/reset`);
  if (!reset.ok) throw new Error(`ledger reset -> HTTP ${reset.status}`);
  const knobs = [await bankControl("errors/off"), await bankControl("latency/0"), await bankControl("history-lag/0"), await bankControl("ui-break/off")];
  log(`reset: queue tables truncated; bank ledger rows: ${(await fetchLedger(BANK)).length}; bank knobs: ${knobs.join(", ")}`);

  await docker(["compose", "up", "-d", "--no-deps", "--scale", `worker=${WORKERS}`, "worker"]);
  startSampler(); // from here, so an OOM while the workers start is in the samples too
  await waitHealthy({ postgres: 1, bank: 1, api: 1, worker: WORKERS }, 240_000);
  await writeFile(path.join(dir, "compose-ps-up.txt"), await docker(["compose", "ps", "--all"]));
  log(`${WORKERS} worker(s) healthy; observability stack stopped`);

  // Enqueue: the clock starts here.
  t0 = Date.now();
  let created = 0;
  const statuses: Record<string, number> = {};
  for (let i = 0; i < JOBS; i += 1) {
    const tenant = TENANTS[i % TENANTS.length]!;
    const res = await http(
      "POST",
      `${API}/capabilities/transfer/invoke?mode=async`,
      { tenant, params: { memberId: "10001", toMemberId: "10002", amount: "1.00" } },
      `load-${ID}-${started.getTime()}-${String(i).padStart(3, "0")}`,
    );
    statuses[res.status] = (statuses[res.status] ?? 0) + 1;
    if (res.status === 201) created += 1;
  }
  log(`enqueued: ${created}/${JOBS} x 201 in ${Date.now() - t0} ms (statuses: ${JSON.stringify(statuses)})`);
  if (created !== JOBS) record.problems.push(`only ${created}/${JOBS} enqueues answered 201 (${JSON.stringify(statuses)})`);

  // Drain until every job is settled (terminal, no reconcile due), or the timeout.
  for (;;) {
    const { rows } = await pool.query<{ state: string; reconcile_after: Date | null; reconciled_at: Date | null; reconcile_abandoned_at: Date | null }>(
      "SELECT state, reconcile_after, reconciled_at, reconcile_abandoned_at FROM jobs",
    );
    if (rows.length > 0 && rows.every((r) => jobSettled(r))) break;
    if (Date.now() - t0 > DRAIN_TIMEOUT_MS) {
      record.drainTimedOut = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  workEnd = Date.now();
  await stopSampler();
  log(`drain: ${record.drainTimedOut ? "TIMED OUT" : "every job settled"} ${Math.round((workEnd - t0) / 1000)} s after the first enqueue`);

  // The oracle, then the rows the metrics come from.
  const jobs = await readJobs(pool);
  const attempts = (await pool.query("SELECT * FROM job_attempts ORDER BY id")).rows;
  const verifications = (await pool.query("SELECT * FROM job_verifications ORDER BY id")).rows;
  const ledger = await fetchLedger(BANK);
  const report = checkLedger({ jobs, ledger, drainTimedOut: record.drainTimedOut });
  record.oracle = { pass: report.pass, duplicates: report.counts.DUPLICATE, lost: report.counts.LOST, counts: report.counts, ledgerRows: ledger.length };
  record.breakerOpens = Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM breaker_events WHERE to_state = 'open'")).rows[0]!.n);

  record.metrics = runMetrics({ jobs, attempts, phases: verifications });
  record.resources = resourceStats(samples, t0, workEnd);
  const m = record.metrics;
  log("");
  log(`final job states: ${Object.entries(m.byState).sort().map(([k, n]) => `${k} x${n}`).join(", ")}`);
  log(
    `throughput: ${m.terminal} terminal jobs in ${((m.windowMs ?? 0) / 1000).toFixed(1)} s (first attempt start ${m.firstStartAt} .. last end ${m.lastEndAt}) = ` +
      `${m.jobsPerMin?.toFixed(2) ?? "?"} jobs/min`,
  );
  log(
    `job duration: p50 ${m.durationMs.p50} ms, p95 ${m.durationMs.p95} ms (min ${m.durationMs.min}, max ${m.durationMs.max}); ` +
      `enqueue-to-end latency p50 ${m.latencyMs.p50} ms, p95 ${m.latencyMs.p95} ms`,
  );
  log(`attempts: ${m.attempts} (at most ${m.maxAttemptsOnOneJob} on one job); per worker: ${Object.values(m.attemptsPerWorker).join(", ")}`);
  log(`worker idle gap (attempt end -> same worker's next start): p50 ${m.idleGapMs.p50} ms, p95 ${m.idleGapMs.p95} ms, max ${m.idleGapMs.max} ms over ${m.idleGapMs.count} gaps`);
  log(`circuit breaker opens: ${record.breakerOpens}`);
  const r = record.resources;
  const f = (x: number | null, d = 0) => (x === null ? "?" : x.toFixed(d));
  log(`resources over the busy window (${r.samples} samples, ~${Math.round((workEnd - t0) / Math.max(1, r.samples) / 1000)} s apart):`);
  log(`  Docker VM: busy ${f(r.vm.meanBusyPct)} % of all CPUs (peak ${f(r.vm.peakBusyPct)} %); available memory min ${f(r.vm.minAvailableMiB)} of ${f(r.vm.totalMiB)} MiB`);
  log(`  bank: CPU mean ${f(r.bank.meanCpuPct)} % (peak ${f(r.bank.peakCpuPct)} %), memory peak ${f(r.bank.peakMemMiB)} MiB`);
  log(`  postgres: CPU mean ${f(r.postgres.meanCpuPct)} % (peak ${f(r.postgres.peakCpuPct)} %), memory peak ${f(r.postgres.peakMemMiB)} MiB`);
  log(`  api: CPU mean ${f(r.api.meanCpuPct)} % (peak ${f(r.api.peakCpuPct)} %), memory peak ${f(r.api.peakMemMiB)} MiB`);
  for (const [name, w] of Object.entries(r.workers)) {
    log(`  ${name}: CPU mean ${f(w.meanCpuPct)} % (peak ${f(w.peakCpuPct)} %), memory mean ${f(w.meanMemMiB)} MiB, peak ${f(w.peakMemMiB)} MiB`);
  }
  log(`  whole stack (sum over rote-* containers): peak ${f(r.stackPeakMiB)} MiB; host: free memory min ${f(r.host.minFreeMiB)} MiB, CPU busy mean ${f(r.host.meanBusyPct)} %`);

  // Evidence (the run's raw numbers), then the credential gate over the folder.
  const composeLogs = await docker(["compose", "logs", "--no-color", "--timestamps", "--since", started.toISOString()]);
  const { text: oracleText, ...oracleJson } = report;
  await writeFile(path.join(dir, "oracle.json"), JSON.stringify(oracleJson, null, 2));
  await writeFile(path.join(dir, "jobs.json"), JSON.stringify(jobs, null, 2));
  await writeFile(path.join(dir, "attempts.json"), JSON.stringify(attempts, null, 2));
  await writeFile(path.join(dir, "verifications.json"), JSON.stringify(verifications, null, 2));
  await writeFile(path.join(dir, "ledger.json"), JSON.stringify({ entries: ledger }, null, 2));
  await writeFile(path.join(dir, "compose-logs.txt.gz"), gzipSync(composeLogs));
  log("");
  for (const line of oracleText.split("\n")) if (line.trim()) log(line);
  const leaks = Object.entries(FAKE_CREDS).filter(([, v]) => composeLogs.includes(v)).map(([k]) => k);
  if (leaks.length) record.problems.push(`credential values in the container logs: ${leaks.join(", ")}`);
  if (!report.pass) record.problems.push(`the ledger oracle FAILED: duplicates ${report.counts.DUPLICATE}, lost ${report.counts.LOST}`);
  if (record.drainTimedOut) record.problems.push(`the drain timed out after ${DRAIN_TIMEOUT_MS} ms`);
  const notSucceeded = Object.entries(m.byState).filter(([s]) => s !== "succeeded");
  if (notSucceeded.length) record.problems.push(`jobs not succeeded: ${notSucceeded.map(([s, n]) => `${s} x${n}`).join(", ")}`);
  if (record.breakerOpens > 0) record.problems.push(`the circuit breaker opened ${record.breakerOpens} time(s) with nothing broken`);
  record.completed = true;
}

/** OOMKilled on every rote-* container, and the worker containers not running: also after a failed start. */
async function inspectContainers(): Promise<void> {
  try {
    const names = (await dockerJson<{ Name: string }>(["compose", "ps", "--all", "--format", "json"])).map((r) => r.Name).filter((n) => n.startsWith("rote-"));
    const all = await dockerJson<{ Name: string; State: { Status: string; OOMKilled: boolean; ExitCode: number } }>(["inspect", ...names]);
    record.oom = all.filter((c) => c.State.OOMKilled).map((c) => c.Name.replace(/^\//, ""));
    record.workersNotRunning = all
      .filter((c) => /^\/?rote-worker-\d+$/.test(c.Name) && Number(c.Name.split("-").at(-1)) <= WORKERS && c.State.Status !== "running")
      .map((c) => `${c.Name.replace(/^\//, "")}:${c.State.Status}(${c.State.ExitCode})`);
    log(`OOMKilled on the ${all.length} rote-* containers: ${record.oom.length ? record.oom.join(", ") : "none"}; workers not running: ${record.workersNotRunning.join(", ") || "none"}`);
    if (record.oom.length) record.problems.push(`OOM-killed: ${record.oom.join(", ")}`);
    if (record.workersNotRunning.length) record.problems.push(`worker containers not running at the end: ${record.workersNotRunning.join(", ")}`);
  } catch (err) {
    log(`docker inspect failed: ${(err as Error).message.split("\n")[0]}`);
  }
}

async function main(): Promise<void> {
  await mkdir(OUT!, { recursive: true });
  record.commit = await gitCommitStamp();
  try {
    await run();
  } catch (err) {
    record.error = (err as Error).message.split("\n").slice(0, 3).join(" | ");
    record.problems.push(`the run did not complete: ${record.error}`);
    log(`ERROR: ${(err as Error).stack ?? String(err)}`);
    await stopSampler();
    if (samples.length && t0) record.resources = resourceStats(samples, t0, Date.now());
  }
  await inspectContainers();
  if (pool && capChanged) {
    try {
      for (const [id, n] of Object.entries(record.cap.found)) await pool.query("UPDATE tenants SET max_concurrent = $1 WHERE id = $2", [n, id]);
      record.cap.restored = true;
      log(`per-bank cap restored: ${Object.entries(record.cap.found).map(([id, n]) => `${id}=${n}`).join(", ")}`);
    } catch (err) {
      log(`per-bank cap NOT restored: ${(err as Error).message}`);
      record.problems.push("the per-bank cap was not restored");
    }
  }
  await pool?.end().catch(() => undefined);
  if (!KEEP_UP) {
    await docker(["compose", "stop", "worker", "api", "bank"], 5 * 60_000).catch((err) => log(`docker compose stop failed: ${(err as Error).message.split("\n")[0]}`));
  }
  await writeFile(path.join(OUT!, "samples.jsonl"), samples.map((s) => JSON.stringify(s)).join("\n") + "\n");
  record.wallMs = Date.now() - started.getTime();
  const pass = record.completed && record.oracle.pass;
  log("");
  log(`RUN: ${!record.completed ? "INCOMPLETE" : pass ? "ORACLE PASS" : "ORACLE FAIL"}${record.problems.length ? ` (${record.problems.join("; ")})` : ""}`);
  await writeFile(path.join(OUT!, "check.txt"), lines.join("\n") + "\n");
  const gate = await evidenceCredentialGate(OUT!, FAKE_CREDS, new Set(["run.json"]));
  if (gate.hits.length > 0) {
    record.problems.push(`credential values in the evidence written: ${describeHits(gate.hits).join("; ")}`);
    console.log(`evidence credential gate: FOUND ${describeHits(gate.hits).join("; ")}`);
  }
  await writeFile(path.join(OUT!, "run.json"), JSON.stringify(record, null, 2) + "\n");
  process.exitCode = pass && gate.hits.length === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`load-run: ${(err as Error).stack ?? String(err)}`);
  process.exitCode = 2;
});

// The load test's pure parts (docs/history/plans/step-15.md; D79): the run plan, one run's metrics from its job and attempt
// rows, the /proc parsers for the Docker VM, the resource statistics over a run's samples, the summary across runs,
// and the chart. No I/O here: scripts/load-run.ts, scripts/load-test.ts and scripts/load-report.ts do that.
import { TERMINAL_STATES } from "../../src/queue/types.js";

// ---------------------------------------------------------------------------------------------------------------
// The run plan
// ---------------------------------------------------------------------------------------------------------------

export interface PlannedRun {
  /** The run's folder name: "warmup-w4", "run-01-w1", ... */
  id: string;
  /** 0 for the warm-up, 1.. for the measured runs, in the order they run. */
  index: number;
  workers: number;
  jobs: number;
  warmup: boolean;
  /** 1..reps for a measured run; null for the warm-up. */
  rep: number | null;
}

export interface PlanOptions {
  workerCounts: readonly number[];
  reps: number;
  jobs: number;
  /** One short run first, discarded from every number; null for none. */
  warmup: { workers: number; jobs: number } | null;
}

/**
 * The warm-up, then `reps` passes over the worker counts in the order given, so slow drift on the laptop falls on
 * every count alike instead of on one.
 */
export function buildRunPlan(o: PlanOptions): PlannedRun[] {
  if (!(Number.isInteger(o.reps) && o.reps >= 1)) throw new RangeError(`reps must be a positive integer (got ${o.reps})`);
  if (!(Number.isInteger(o.jobs) && o.jobs >= 1)) throw new RangeError(`jobs must be a positive integer (got ${o.jobs})`);
  if (o.workerCounts.length === 0) throw new RangeError("at least one worker count");
  for (const w of [...o.workerCounts, ...(o.warmup ? [o.warmup.workers] : [])]) {
    if (!(Number.isInteger(w) && w >= 1 && w <= 32)) throw new RangeError(`a worker count must be an integer in 1..32 (got ${w})`);
  }
  if (new Set(o.workerCounts).size !== o.workerCounts.length) throw new RangeError("worker counts must be distinct");
  const runs: PlannedRun[] = [];
  if (o.warmup) runs.push({ id: `warmup-w${o.warmup.workers}`, index: 0, workers: o.warmup.workers, jobs: o.warmup.jobs, warmup: true, rep: null });
  let index = 0;
  for (let rep = 1; rep <= o.reps; rep += 1) {
    for (const workers of o.workerCounts) {
      index += 1;
      runs.push({ id: `run-${String(index).padStart(2, "0")}-w${workers}`, index, workers, jobs: o.jobs, warmup: false, rep });
    }
  }
  return runs;
}

/**
 * One matrix, one commit (as chaos-seeds, D56): null when every finished run in the folder was stamped with `head`;
 * otherwise the refusal to print, naming both.
 */
export function commitConflict(finished: ReadonlyArray<{ id: string; commit: string }>, head: string, outRel: string): string | null {
  const others = finished.filter((f) => f.commit !== head);
  if (others.length === 0) return null;
  const byCommit = new Map<string, string[]>();
  for (const f of others) byCommit.set(f.commit, [...(byCommit.get(f.commit) ?? []), f.id]);
  return (
    `${outRel} holds runs finished on another commit: ${[...byCommit].map(([c, ids]) => `${c} (${ids.join(", ")})`).join(", ")}; this tree is ${head}. ` +
    "One matrix, one commit: nothing was written. Use a new --out, or check out that commit."
  );
}

/**
 * The matrix's stamp checks (found by the first matrix, D79): every measured run's evidence must name one clean commit.
 * Before the matrix: null, or why it must not start. After each run: null, or why the matrix must stop (a tracked
 * file was edited while it ran, so this run's stamp differs from the one the matrix started with).
 */
export function stampProblem(head: string, runCommit?: string): string | null {
  if (runCommit === undefined) {
    return head.endsWith("+dirty") || head === "unknown"
      ? `the tree is ${head}: commit (or stash) every tracked change first, so every run's evidence names one clean commit`
      : null;
  }
  return runCommit === head
    ? null
    : `this run was stamped ${runCommit}, but the matrix started on ${head}: a tracked file changed while it ran. The matrix stops; ` +
        "restore the tree (or commit and start a new --out) and run the same command to go on";
}

/** A planned configuration against the saved one: the keys that differ, as "--key saved -> asked". */
export function planChanges(saved: Record<string, unknown>, asked: Record<string, unknown>): string[] {
  return Object.keys(asked)
    .filter((k) => JSON.stringify(saved[k]) !== JSON.stringify(asked[k]))
    .map((k) => `--${k} ${JSON.stringify(saved[k])} -> ${JSON.stringify(asked[k])}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Small statistics
// ---------------------------------------------------------------------------------------------------------------

/** Nearest-rank percentile (p in (0, 100]); null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) throw new RangeError(`percentile: p must be in (0, 100] (got ${p})`);
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1]!;
}

/** The middle value (the mean of the two middle ones for an even count); null for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
const max = (values: readonly number[]): number | null => (values.length === 0 ? null : Math.max(...values));
const min = (values: readonly number[]): number | null => (values.length === 0 ? null : Math.min(...values));

export interface Spread {
  median: number | null;
  min: number | null;
  max: number | null;
  values: number[];
}

export function spread(values: readonly (number | null | undefined)[]): Spread {
  const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return { median: median(v), min: min(v), max: max(v), values: v };
}

// ---------------------------------------------------------------------------------------------------------------
// One run's metrics, from the database's own timestamps
// ---------------------------------------------------------------------------------------------------------------

export interface JobTimesRow {
  id: string;
  state: string;
  created_at: Date;
}
export interface AttemptTimesRow {
  job_id: string;
  worker_id: string;
  started_at: Date;
  ended_at: Date | null;
}
export interface PhaseTimesRow {
  job_id: string;
  started_at: Date;
  ended_at: Date | null;
}

export interface RunMetrics {
  jobs: number;
  terminal: number;
  byState: Record<string, number>;
  /** The first attempt's start and the last recorded end, over every job (the database clock). */
  firstStartAt: string | null;
  lastEndAt: string | null;
  windowMs: number | null;
  /** Terminal jobs per minute over [firstStartAt, lastEndAt]. */
  jobsPerMin: number | null;
  /** Per job: its first attempt's start to its last recorded end (attempts and verify phases). */
  durationMs: { p50: number | null; p95: number | null; min: number | null; max: number | null };
  /** Per job: enqueued (created_at) to its last recorded end; mostly time spent queued. */
  latencyMs: { p50: number | null; p95: number | null };
  attempts: number;
  maxAttemptsOnOneJob: number;
  /** Per worker: one attempt's end to the same worker's next attempt start (context close, poll, dequeue). */
  idleGapMs: { p50: number | null; p95: number | null; max: number | null; count: number };
  /** Attempts per worker id (fairness between workers). */
  attemptsPerWorker: Record<string, number>;
}

const t = (d: Date) => d.getTime();

export function runMetrics(input: { jobs: readonly JobTimesRow[]; attempts: readonly AttemptTimesRow[]; phases: readonly PhaseTimesRow[] }): RunMetrics {
  const terminalSet = new Set<string>(TERMINAL_STATES as readonly string[]);
  const byState: Record<string, number> = {};
  for (const j of input.jobs) byState[j.state] = (byState[j.state] ?? 0) + 1;
  const terminalJobs = input.jobs.filter((j) => terminalSet.has(j.state));

  const firstStart = new Map<string, number>();
  const lastEnd = new Map<string, number>();
  for (const a of input.attempts) {
    firstStart.set(a.job_id, Math.min(firstStart.get(a.job_id) ?? Infinity, t(a.started_at)));
    if (a.ended_at) lastEnd.set(a.job_id, Math.max(lastEnd.get(a.job_id) ?? -Infinity, t(a.ended_at)));
  }
  for (const p of input.phases) {
    if (p.ended_at) lastEnd.set(p.job_id, Math.max(lastEnd.get(p.job_id) ?? -Infinity, t(p.ended_at)));
  }

  const durations: number[] = [];
  const latencies: number[] = [];
  for (const j of terminalJobs) {
    const s = firstStart.get(j.id);
    const e = lastEnd.get(j.id);
    if (s === undefined || e === undefined) continue;
    durations.push(e - s);
    latencies.push(e - t(j.created_at));
  }
  const starts = [...firstStart.values()];
  const ends = terminalJobs.map((j) => lastEnd.get(j.id)).filter((x): x is number => x !== undefined);
  const first = starts.length ? Math.min(...starts) : null;
  const last = ends.length ? Math.max(...ends) : null;
  const windowMs = first !== null && last !== null && last > first ? last - first : null;

  const perWorker = new Map<string, AttemptTimesRow[]>();
  for (const a of input.attempts) perWorker.set(a.worker_id, [...(perWorker.get(a.worker_id) ?? []), a]);
  const gaps: number[] = [];
  for (const rows of perWorker.values()) {
    const sorted = [...rows].sort((a, b) => t(a.started_at) - t(b.started_at));
    for (let i = 1; i < sorted.length; i += 1) {
      const prevEnd = sorted[i - 1]!.ended_at;
      if (prevEnd) gaps.push(Math.max(0, t(sorted[i]!.started_at) - t(prevEnd)));
    }
  }
  const attemptsPerJob = new Map<string, number>();
  for (const a of input.attempts) attemptsPerJob.set(a.job_id, (attemptsPerJob.get(a.job_id) ?? 0) + 1);

  return {
    jobs: input.jobs.length,
    terminal: terminalJobs.length,
    byState,
    firstStartAt: first === null ? null : new Date(first).toISOString(),
    lastEndAt: last === null ? null : new Date(last).toISOString(),
    windowMs,
    jobsPerMin: windowMs ? (terminalJobs.length / windowMs) * 60_000 : null,
    durationMs: { p50: percentile(durations, 50), p95: percentile(durations, 95), min: min(durations), max: max(durations) },
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    attempts: input.attempts.length,
    maxAttemptsOnOneJob: max([...attemptsPerJob.values()]) ?? 0,
    idleGapMs: { p50: percentile(gaps, 50), p95: percentile(gaps, 95), max: max(gaps), count: gaps.length },
    attemptsPerWorker: Object.fromEntries([...perWorker].map(([w, rows]) => [w, rows.length]).sort()),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The Docker VM, read from /proc inside a container (the VM kernel's own figures)
// ---------------------------------------------------------------------------------------------------------------

export interface CpuTicks {
  /** Every tick of the aggregate "cpu" line's first 8 fields (user .. steal). */
  total: number;
  /** idle + iowait. */
  idle: number;
}

/** The aggregate "cpu " line of /proc/stat; null when absent or malformed. */
export function parseProcStat(text: string): CpuTicks | null {
  const line = text.split(/\r?\n/).find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const f = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (f.length < 5 || f.some((n) => !Number.isFinite(n))) return null;
  const total = f.reduce((a, b) => a + b, 0);
  return { total, idle: f[3]! + f[4]! };
}

/** Busy share (0..100 %) of all the VM's CPUs between two readings; null if the counters did not move forward. */
export function cpuBusyPct(prev: CpuTicks | null, cur: CpuTicks | null): number | null {
  if (!prev || !cur) return null;
  const dt = cur.total - prev.total;
  const di = cur.idle - prev.idle;
  if (!(dt > 0) || di < 0 || di > dt) return null;
  return (1 - di / dt) * 100;
}

/** MemTotal and MemAvailable of /proc/meminfo, in MiB; null when either is missing. */
export function parseMeminfo(text: string): { totalMiB: number; availableMiB: number } | null {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  if (total === null || available === null) return null;
  return { totalMiB: total / 1024, availableMiB: available / 1024 };
}

/** "123.45%" -> 123.45; NaN for anything else ("--" while a container starts). */
export function parseCpuPerc(s: string): number {
  const m = /^\s*([\d.]+)\s*%\s*$/.exec(s);
  return m ? Number(m[1]) : NaN;
}

// ---------------------------------------------------------------------------------------------------------------
// Resource statistics over a run's samples
// ---------------------------------------------------------------------------------------------------------------

export interface ContainerSample {
  name: string;
  /** docker stats CPUPerc: 100 = one full CPU. */
  cpuPct: number;
  memMiB: number;
}

export interface Sample {
  at: string;
  /** Host ms since the epoch. */
  atMs: number;
  containers: ContainerSample[];
  /** The Docker VM: busy share of all its CPUs since the previous sample, and its available memory. */
  vm: { busyPct: number | null; availableMiB: number | null; totalMiB: number | null };
  /** The Windows (or other) host: free memory, and busy share of all its CPUs since the previous sample. */
  host: { freeMiB: number; busyPct: number | null };
}

export type Role = "worker" | "bank" | "api" | "postgres" | "other";

export function roleOf(container: string): Role {
  if (/^rote-worker-\d+$/.test(container)) return "worker";
  if (/^rote-bank-\d+$/.test(container)) return "bank";
  if (/^rote-api-\d+$/.test(container)) return "api";
  if (/^rote-postgres-\d+$/.test(container)) return "postgres";
  return "other";
}

export interface CpuMem {
  meanCpuPct: number | null;
  peakCpuPct: number | null;
  meanMemMiB: number | null;
  peakMemMiB: number | null;
}

export interface ResourceStats {
  /** Samples inside the busy window (the ones every figure below is computed from). */
  samples: number;
  bank: CpuMem;
  api: CpuMem;
  postgres: CpuMem;
  /** Per worker container. */
  workers: Record<string, CpuMem>;
  /** Over the worker containers: the mean of their mean CPU, the highest peak memory, the median peak memory. */
  workerMeanCpuPct: number | null;
  workerPeakMemMiB: number | null;
  workerMedianPeakMemMiB: number | null;
  /** The sum over every rote-* container's memory, at its highest sample. */
  stackPeakMiB: number | null;
  vm: { meanBusyPct: number | null; peakBusyPct: number | null; minAvailableMiB: number | null; totalMiB: number | null };
  host: { minFreeMiB: number | null; meanBusyPct: number | null };
}

function cpuMem(rows: readonly ContainerSample[]): CpuMem {
  const cpu = rows.map((r) => r.cpuPct).filter(Number.isFinite);
  const mem = rows.map((r) => r.memMiB).filter(Number.isFinite);
  return { meanCpuPct: mean(cpu), peakCpuPct: max(cpu), meanMemMiB: mean(mem), peakMemMiB: max(mem) };
}

/** The statistics of the samples taken in [fromMs, toMs] (host clock). */
export function resourceStats(all: readonly Sample[], fromMs: number, toMs: number): ResourceStats {
  const samples = all.filter((s) => s.atMs >= fromMs && s.atMs <= toMs);
  const rowsOf = (role: Role) => samples.flatMap((s) => s.containers.filter((c) => roleOf(c.name) === role));
  const workerNames = [...new Set(rowsOf("worker").map((c) => c.name))].sort((a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)));
  const workers = Object.fromEntries(workerNames.map((n) => [n, cpuMem(samples.flatMap((s) => s.containers.filter((c) => c.name === n)))]));
  const ws = Object.values(workers);
  const stackTotals = samples.map((s) => s.containers.filter((c) => c.name.startsWith("rote-")).reduce((a, c) => a + (Number.isFinite(c.memMiB) ? c.memMiB : 0), 0));
  const vmBusy = samples.map((s) => s.vm.busyPct).filter((x): x is number => x !== null);
  const vmAvail = samples.map((s) => s.vm.availableMiB).filter((x): x is number => x !== null);
  const hostBusy = samples.map((s) => s.host.busyPct).filter((x): x is number => x !== null);
  return {
    samples: samples.length,
    bank: cpuMem(rowsOf("bank")),
    api: cpuMem(rowsOf("api")),
    postgres: cpuMem(rowsOf("postgres")),
    workers,
    workerMeanCpuPct: mean(ws.map((w) => w.meanCpuPct).filter((x): x is number => x !== null)),
    workerPeakMemMiB: max(ws.map((w) => w.peakMemMiB).filter((x): x is number => x !== null)),
    workerMedianPeakMemMiB: median(ws.map((w) => w.peakMemMiB).filter((x): x is number => x !== null)),
    stackPeakMiB: max(stackTotals),
    vm: {
      meanBusyPct: mean(vmBusy),
      peakBusyPct: max(vmBusy),
      minAvailableMiB: min(vmAvail),
      totalMiB: samples.map((s) => s.vm.totalMiB).find((x): x is number => x !== null) ?? null,
    },
    host: { minFreeMiB: min(samples.map((s) => s.host.freeMiB)), meanBusyPct: mean(hostBusy) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// One run's record (run.json) and the summary across runs
// ---------------------------------------------------------------------------------------------------------------

export interface RunRecord {
  version: 1;
  id: string;
  index: number;
  workers: number;
  jobs: number;
  warmup: boolean;
  rep: number | null;
  /** scripts/lib/git.ts: the short HEAD, "+dirty" when a tracked file differed. */
  commit: string;
  startedAt: string;
  wallMs: number;
  /** false: the run stopped before its oracle (error says why). It is still a run of the matrix, reported. */
  completed: boolean;
  error: string | null;
  /** tenants.max_concurrent during the run, and the values found (restored at the end). */
  cap: { set: number; found: Record<string, number>; restored: boolean };
  drainTimedOut: boolean;
  oracle: { pass: boolean; duplicates: number; lost: number; counts: Record<string, number>; ledgerRows: number };
  breakerOpens: number;
  /** Containers docker inspect reported OOMKilled at the end. */
  oom: string[];
  /** Worker containers not running at the end (an OOM or a crash; nothing in this test kills one). */
  workersNotRunning: string[];
  metrics: RunMetrics | null;
  resources: ResourceStats | null;
  /** Lines that make the run not a clean measurement (the oracle, an OOM, a timeout...). Empty = clean. */
  problems: string[];
}

export interface WorkerCountSummary {
  workers: number;
  runs: string[];
  /** Runs that finished with their oracle (completed). */
  completed: number;
  oraclePass: number;
  oracleFail: string[];
  incomplete: string[];
  jobsPerMin: Spread;
  p50DurationMs: Spread;
  p95DurationMs: Spread;
  idleGapP50Ms: Spread;
  vmBusyPct: Spread;
  vmMinAvailableMiB: Spread;
  bankCpuPct: Spread;
  bankPeakCpuPct: Spread;
  postgresCpuPct: Spread;
  apiCpuPct: Spread;
  workerCpuPct: Spread;
  workerPeakMemMiB: Spread;
  stackPeakMiB: Spread;
  hostMinFreeMiB: Spread;
  /** cpuSecondsPerJob per run; empty without the VM's CPU count. */
  cpuSecPerJob: Spread;
  oom: string[];
  /** The median jobs/min over the 1-worker median; null without a 1-worker median. */
  speedup: number | null;
  /** The ideal speed-up: this many workers. */
  idealSpeedup: number;
  /** speedup / workers. */
  efficiency: number | null;
  /** The median's change against the previous (smaller) worker count, in %. */
  gainVsPrevPct: number | null;
}

export interface LoadSummary {
  generatedAt: string;
  commit: string | null;
  planned: number;
  finished: number;
  warmup: { id: string; finished: boolean; jobsPerMin: number | null } | null;
  byWorkers: WorkerCountSummary[];
  /** Every finished run, the warm-up included, in the order the plan ran them: drift over the matrix shows here. */
  runsInOrder: RunInOrder[];
  /** Every measured run's oracle passed and every planned run finished. */
  result: "PASS" | "INCOMPLETE" | "FAIL";
  problems: string[];
}

export interface RunInOrder {
  id: string;
  workers: number;
  warmup: boolean;
  rep: number | null;
  startedAt: string;
  completed: boolean;
  oraclePass: boolean;
  jobsPerMin: number | null;
  p50DurationMs: number | null;
  vmBusyPct: number | null;
  hostBusyPct: number | null;
  workerCpuPct: number | null;
  cpuSecPerJob: number | null;
}

/**
 * The Docker VM's CPU time spent per job: its busy share × its CPUs × 60 s ÷ jobs per minute. An approximation (the
 * busy share is a mean over the host clock's busy window, jobs/min is from the database's timestamps), but the same
 * one for every run, so runs compare: at equal work per job, a rise means each CPU-second did less.
 */
export function cpuSecondsPerJob(vmBusyPct: number | null | undefined, vmCpus: number | null | undefined, jobsPerMin: number | null | undefined): number | null {
  if (vmBusyPct == null || !vmCpus || !jobsPerMin) return null;
  return ((vmBusyPct / 100) * vmCpus * 60) / jobsPerMin;
}

export function summarize(
  plan: readonly PlannedRun[],
  records: ReadonlyMap<string, RunRecord>,
  generatedAt: string,
  opts: { vmCpus?: number | null } = {},
): LoadSummary {
  const cpuSec = (r: RunRecord) => cpuSecondsPerJob(r.resources?.vm.meanBusyPct, opts.vmCpus, r.metrics?.jobsPerMin);
  const measured = plan.filter((p) => !p.warmup);
  const counts = [...new Set(measured.map((p) => p.workers))].sort((a, b) => a - b);
  const done = (p: PlannedRun) => records.get(p.id);
  const byWorkers: WorkerCountSummary[] = [];
  for (const workers of counts) {
    const runs = measured.filter((p) => p.workers === workers);
    const recs = runs.map(done).filter((r): r is RunRecord => r !== undefined);
    const ok = recs.filter((r) => r.completed);
    const pick = (f: (r: RunRecord) => number | null | undefined) => spread(ok.map(f));
    byWorkers.push({
      workers,
      runs: runs.map((r) => r.id),
      completed: ok.length,
      oraclePass: ok.filter((r) => r.oracle.pass).length,
      oracleFail: ok.filter((r) => !r.oracle.pass).map((r) => r.id),
      incomplete: recs.filter((r) => !r.completed).map((r) => r.id),
      jobsPerMin: pick((r) => r.metrics?.jobsPerMin),
      p50DurationMs: pick((r) => r.metrics?.durationMs.p50),
      p95DurationMs: pick((r) => r.metrics?.durationMs.p95),
      idleGapP50Ms: pick((r) => r.metrics?.idleGapMs.p50),
      vmBusyPct: pick((r) => r.resources?.vm.meanBusyPct),
      vmMinAvailableMiB: pick((r) => r.resources?.vm.minAvailableMiB),
      bankCpuPct: pick((r) => r.resources?.bank.meanCpuPct),
      bankPeakCpuPct: pick((r) => r.resources?.bank.peakCpuPct),
      postgresCpuPct: pick((r) => r.resources?.postgres.meanCpuPct),
      apiCpuPct: pick((r) => r.resources?.api.meanCpuPct),
      workerCpuPct: pick((r) => r.resources?.workerMeanCpuPct),
      workerPeakMemMiB: pick((r) => r.resources?.workerPeakMemMiB),
      stackPeakMiB: pick((r) => r.resources?.stackPeakMiB),
      hostMinFreeMiB: pick((r) => r.resources?.host.minFreeMiB),
      cpuSecPerJob: pick(cpuSec),
      oom: recs.flatMap((r) => r.oom.map((c) => `${r.id}:${c}`)),
      speedup: null,
      idealSpeedup: workers,
      efficiency: null,
      gainVsPrevPct: null,
    });
  }
  const base = byWorkers.find((w) => w.workers === 1)?.jobsPerMin.median ?? null;
  for (let i = 0; i < byWorkers.length; i += 1) {
    const w = byWorkers[i]!;
    const m = w.jobsPerMin.median;
    if (base && m !== null) {
      w.speedup = m / base;
      w.efficiency = w.speedup / w.workers;
    }
    const prev = i > 0 ? byWorkers[i - 1]!.jobsPerMin.median : null;
    if (prev && m !== null) w.gainVsPrevPct = (m / prev - 1) * 100;
  }
  const finished = plan.filter((p) => done(p) !== undefined).length;
  const problems: string[] = [];
  // Every measured run's own problem lines (load-run.ts names the oracle, an OOM, a timeout...): reported, never dropped.
  for (const p of measured) {
    const r = done(p);
    if (!r) continue;
    const lines = r.problems.length > 0 ? r.problems : r.completed ? [] : [`did not complete (${r.error ?? "no error recorded"})`];
    for (const line of lines) problems.push(`${p.id}: ${line}`);
  }
  const anyOracleFail = byWorkers.some((w) => w.oracleFail.length > 0);
  const allMeasuredDone = measured.every((p) => done(p)?.completed);
  const warm = plan.find((p) => p.warmup);
  const commits = [...new Set([...records.values()].map((r) => r.commit))];
  return {
    generatedAt,
    commit: commits.length === 1 ? commits[0]! : commits.length === 0 ? null : commits.join(", "),
    planned: plan.length,
    finished,
    warmup: warm ? { id: warm.id, finished: done(warm) !== undefined, jobsPerMin: done(warm)?.metrics?.jobsPerMin ?? null } : null,
    byWorkers,
    runsInOrder: plan
      .map((p) => done(p))
      .filter((r): r is RunRecord => r !== undefined)
      .map((r) => ({
        id: r.id,
        workers: r.workers,
        warmup: r.warmup,
        rep: r.rep,
        startedAt: r.startedAt,
        completed: r.completed,
        oraclePass: r.completed && r.oracle.pass,
        jobsPerMin: r.metrics?.jobsPerMin ?? null,
        p50DurationMs: r.metrics?.durationMs.p50 ?? null,
        vmBusyPct: r.resources?.vm.meanBusyPct ?? null,
        hostBusyPct: r.resources?.host.meanBusyPct ?? null,
        workerCpuPct: r.resources?.workerMeanCpuPct ?? null,
        cpuSecPerJob: cpuSec(r),
      })),
    result: anyOracleFail ? "FAIL" : allMeasuredDone ? "PASS" : "INCOMPLETE",
    problems,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// summary.md
// ---------------------------------------------------------------------------------------------------------------

const f0 = (x: number | null) => (x === null ? "–" : x.toFixed(0));
const f1 = (x: number | null) => (x === null ? "–" : x.toFixed(1));
const f2 = (x: number | null) => (x === null ? "–" : x.toFixed(2));
const sec = (ms: number | null) => (ms === null ? "–" : (ms / 1000).toFixed(1));
const range = (s: Spread, fmt: (x: number | null) => string) => (s.median === null ? "–" : `${fmt(s.median)} (${fmt(s.min)}–${fmt(s.max)})`);

export function renderMarkdown(s: LoadSummary, opts: { runLink: (id: string) => string; capSet: number | null; vmCpus: number | null }): string {
  const L: string[] = [];
  L.push("# Load test: throughput from 1 to 8 workers");
  L.push("");
  L.push(`Written by \`scripts/load-report.ts\` from the run folders here (${s.generatedAt}). Code: \`${s.commit ?? "?"}\`.`);
  L.push(
    `Each measured run: 200 transfers, no chaos (no kills, no pauses, no bank faults), the observability stack off, the per-bank cap ` +
      `(\`tenants.max_concurrent\`) set to ${opts.capSet ?? "?"} for every bank. Figures: the median of the repetitions, with the min–max in brackets.`,
  );
  L.push("");
  L.push(`**RESULT: ${s.result}**: ${s.finished}/${s.planned} runs finished (the warm-up included).`);
  if (s.problems.length) for (const p of s.problems) L.push(`- ${p}`);
  L.push("");
  L.push("## Throughput and job duration");
  L.push("");
  L.push("| Workers | Runs (oracle PASS) | Jobs/min | Speed-up vs 1 (ideal) | Efficiency | Gain vs previous count | p50 job (s) | p95 job (s) | Worker idle gap p50 (ms) |");
  L.push("| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const w of s.byWorkers) {
    L.push(
      `| ${w.workers} | ${w.runs.map((id) => `[${id}](${opts.runLink(id)})`).join(", ")} (${w.oraclePass}/${w.runs.length}) | ${range(w.jobsPerMin, f1)} | ` +
        `${f2(w.speedup)}× (${w.idealSpeedup}×) | ${w.efficiency === null ? "–" : `${(w.efficiency * 100).toFixed(0)} %`} | ` +
        `${w.gainVsPrevPct === null ? "–" : `${w.gainVsPrevPct >= 0 ? "+" : ""}${w.gainVsPrevPct.toFixed(0)} %`} | ` +
        `${range(w.p50DurationMs, sec)} | ${range(w.p95DurationMs, sec)} | ${range(w.idleGapP50Ms, f0)} |`,
    );
  }
  L.push("");
  L.push("## Where the time and memory go (means over each run's busy window)");
  L.push("");
  L.push(
    `CPU: \`docker stats\`, 100 % = one CPU. The Docker VM has ${opts.vmCpus ?? "?"} CPUs. "VM busy" is the share of all of them, read from the VM ` +
      "kernel's `/proc/stat`. The bank is one Node process, so about 100 % is its ceiling.",
  );
  L.push("");
  L.push("| Workers | VM busy (all CPUs) | VM CPU-seconds per job | Per worker CPU | Bank CPU (peak) | Postgres CPU | API CPU | Peak memory per worker (MiB) | Whole stack peak (MiB) | VM min available (MiB) | Host min free (MiB) | OOM |");
  L.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const w of s.byWorkers) {
    L.push(
      `| ${w.workers} | ${range(w.vmBusyPct, f0)} % | ${range(w.cpuSecPerJob, f2)} | ${range(w.workerCpuPct, f0)} % | ${range(w.bankCpuPct, f0)} % (${f0(w.bankPeakCpuPct.max)} %) | ` +
        `${range(w.postgresCpuPct, f0)} % | ${range(w.apiCpuPct, f0)} % | ${range(w.workerPeakMemMiB, f0)} | ${range(w.stackPeakMiB, f0)} | ` +
        `${range(w.vmMinAvailableMiB, f0)} | ${range(w.hostMinFreeMiB, f0)} | ${w.oom.length ? w.oom.join(", ") : "none"} |`,
    );
  }
  L.push("");
  if (s.warmup) {
    L.push(
      `The warm-up (\`${s.warmup.id}\`, ${s.warmup.finished ? `${f1(s.warmup.jobsPerMin)} jobs/min` : "not finished"}) is discarded: it is in no figure above.`,
    );
    L.push("");
  }
  if (s.runsInOrder.length) {
    L.push("## Every run, in the order it ran");
    L.push("");
    L.push("Drift over the matrix shows here: compare a worker count's runs across the passes.");
    L.push("");
    L.push("| Run | Pass | Workers | Started (UTC) | Jobs/min | p50 job (s) | VM busy | Per worker CPU | Host CPU busy | VM CPU-seconds per job | Oracle |");
    L.push("| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const r of s.runsInOrder) {
      L.push(
        `| [${r.id}](${opts.runLink(r.id)}) | ${r.warmup ? "warm-up" : (r.rep ?? "–")} | ${r.workers} | ${r.startedAt.slice(11, 19)} | ${f1(r.jobsPerMin)} | ` +
          `${sec(r.p50DurationMs)} | ${f0(r.vmBusyPct)} % | ${f0(r.workerCpuPct)} % | ${f0(r.hostBusyPct)} % | ${f2(r.cpuSecPerJob)} | ` +
          `${!r.completed ? "did not complete" : r.oraclePass ? "PASS" : "FAIL"} |`,
      );
    }
    L.push("");
  }
  L.push("Definitions (scripts/lib/load.ts):");
  L.push("- Jobs/min: terminal jobs ÷ (the last job's end − the first attempt's start), from the database's timestamps.");
  L.push("- Job duration: a job's first attempt start to its last recorded end. p50 and p95 are nearest-rank.");
  L.push("- Worker idle gap: one attempt's end to the same worker's next attempt start (closing the context, the poll, the dequeue).");
  L.push("- The busy window for the resource figures: from the first enqueue to the moment every job was settled (host clock).");
  L.push(
    "- VM CPU-seconds per job: VM busy × the VM's CPUs × 60 ÷ jobs/min. Every job does the same work, so a rise means each CPU-second did less " +
      "(CPUs shared by more processes, hyperthreads, or a slower clock).",
  );
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------------------------
// The chart: throughput against workers, every run's point, the min–max, the median line and ideal scaling
// ---------------------------------------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A "nice" axis maximum and step for [0, top]. */
export function niceAxis(top: number): { max: number; step: number } {
  if (!(top > 0)) return { max: 1, step: 0.2 };
  const raw = top / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return { max: Math.ceil(top / step) * step, step };
}

export function renderChartSvg(s: LoadSummary, opts: { title: string; subtitle: string }): string {
  const W = 720;
  const H = 440;
  const m = { top: 100, right: 36, bottom: 56, left: 64 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const pts = s.byWorkers.filter((w) => w.jobsPerMin.median !== null);
  const xMax = Math.max(8, ...s.byWorkers.map((w) => w.workers));
  const base = s.byWorkers.find((w) => w.workers === 1)?.jobsPerMin.median ?? null;
  const top = Math.max(...pts.map((w) => w.jobsPerMin.max ?? 0), base ? base * xMax : 0, 1);
  const ax = niceAxis(top * 1.02);
  const x = (n: number) => m.left + (n / xMax) * pw;
  const y = (v: number) => m.top + ph - (v / ax.max) * ph;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const o: string[] = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">`);
  o.push(`<title id="t">${esc(opts.title)}</title>`);
  const desc = pts.map((w) => `${w.workers} worker${w.workers > 1 ? "s" : ""}: median ${w.jobsPerMin.median!.toFixed(1)} jobs/min (min ${w.jobsPerMin.min!.toFixed(1)}, max ${w.jobsPerMin.max!.toFixed(1)})`).join("; ");
  o.push(`<desc id="d">${esc(`${opts.subtitle}. ${desc}.`)}</desc>`);
  o.push(
    "<style>" +
      ".bg{fill:#ffffff}.ink{fill:#191919}.ink2{fill:#666666}.grid{stroke:#e7e7e7}.axis{stroke:#c2c2c2}" +
      ".ideal{stroke:#666666}.s1{stroke:#257de0}.f1{fill:#257de0}.ring{stroke:#ffffff}" +
      "text{font-family:system-ui,-apple-system,'Segoe UI',sans-serif}" +
      "@media (prefers-color-scheme:dark){.bg{fill:#191919}.ink{fill:#efefef}.ink2{fill:#9c9c9c}.grid{stroke:#303030}.axis{stroke:#474747}" +
      ".ideal{stroke:#9c9c9c}.s1{stroke:#338ced}.f1{fill:#338ced}.ring{stroke:#191919}}" +
      "</style>",
  );
  o.push(`<rect class="bg" x="0" y="0" width="${W}" height="${H}" rx="8"/>`);
  o.push(`<text class="ink" x="${m.left}" y="30" font-size="17" font-weight="600">${esc(opts.title)}</text>`);
  o.push(`<text class="ink2" x="${m.left}" y="52" font-size="12.5">${esc(opts.subtitle)}</text>`);
  // The key: one row, each mark drawn as it is in the plot.
  const ky = 76;
  let kx = m.left;
  o.push(`<circle class="f1 ring" cx="${kx + 5}" cy="${ky}" r="5" stroke-width="2"/>`);
  o.push(`<text class="ink2" x="${kx + 16}" y="${ky + 4}" font-size="12">median of the runs</text>`);
  kx += 140;
  o.push(`<circle class="f1" cx="${kx + 4}" cy="${ky}" r="3" opacity="0.6"/>`);
  o.push(`<text class="ink2" x="${kx + 13}" y="${ky + 4}" font-size="12">each run</text>`);
  kx += 80;
  o.push(`<line class="s1" x1="${kx + 4}" x2="${kx + 4}" y1="${ky - 7}" y2="${ky + 7}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`);
  o.push(`<text class="ink2" x="${kx + 13}" y="${ky + 4}" font-size="12">min–max</text>`);
  kx += 80;
  o.push(`<line class="ideal" x1="${kx}" x2="${kx + 24}" y1="${ky}" y2="${ky}" stroke-width="1.5" stroke-dasharray="5 4"/>`);
  o.push(`<text class="ink2" x="${kx + 32}" y="${ky + 4}" font-size="12">ideal: N × the 1-worker median</text>`);
  // Grid and y ticks.
  for (let v = 0; v <= ax.max + 1e-9; v += ax.step) {
    const yy = r1(y(v));
    o.push(`<line class="${v === 0 ? "axis" : "grid"}" x1="${m.left}" x2="${m.left + pw}" y1="${yy}" y2="${yy}" stroke-width="1"/>`);
    o.push(`<text class="ink2" x="${m.left - 8}" y="${yy + 4}" font-size="12" text-anchor="end" style="font-variant-numeric:tabular-nums">${Number(v.toFixed(2))}</text>`);
  }
  // X ticks: the measured worker counts.
  for (const w of s.byWorkers) {
    o.push(`<text class="ink2" x="${r1(x(w.workers))}" y="${m.top + ph + 20}" font-size="12" text-anchor="middle">${w.workers}</text>`);
  }
  o.push(`<text class="ink2" x="${m.left + pw / 2}" y="${H - 14}" font-size="12.5" text-anchor="middle">Workers</text>`);
  o.push(`<text class="ink2" transform="translate(18 ${m.top + ph / 2}) rotate(-90)" font-size="12.5" text-anchor="middle">Jobs per minute</text>`);
  // Ideal scaling: N × the 1-worker median, a dashed reference line.
  if (base) {
    o.push(`<line class="ideal" x1="${r1(x(1))}" y1="${r1(y(base))}" x2="${r1(x(xMax))}" y2="${r1(y(base * xMax))}" stroke-width="1.5" stroke-dasharray="5 4"/>`);
  }
  // Min–max whiskers, then the median line, every run's point, the medians.
  for (const w of pts) {
    o.push(`<line class="s1" x1="${r1(x(w.workers))}" x2="${r1(x(w.workers))}" y1="${r1(y(w.jobsPerMin.min!))}" y2="${r1(y(w.jobsPerMin.max!))}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`);
  }
  if (pts.length > 1) {
    o.push(`<polyline class="s1" fill="none" stroke-width="2" stroke-linejoin="round" points="${pts.map((w) => `${r1(x(w.workers))},${r1(y(w.jobsPerMin.median!))}`).join(" ")}"/>`);
  }
  for (const w of pts) {
    for (const v of w.jobsPerMin.values) o.push(`<circle class="f1" cx="${r1(x(w.workers) + 9)}" cy="${r1(y(v))}" r="3" opacity="0.6"/>`);
  }
  for (const w of pts) {
    o.push(`<circle class="f1 ring" cx="${r1(x(w.workers))}" cy="${r1(y(w.jobsPerMin.median!))}" r="5" stroke-width="2"/>`);
  }
  // Selective direct labels: each median's value, below the lowest of its point and its whisker
  // (the ideal line runs above; a label on the whisker would be struck through).
  for (const w of pts) {
    const below = Math.max(y(w.jobsPerMin.median!) + 6, y(w.jobsPerMin.min!));
    o.push(`<text class="ink" x="${r1(x(w.workers))}" y="${r1(below + 16)}" font-size="12" text-anchor="middle" style="font-variant-numeric:tabular-nums">${w.jobsPerMin.median!.toFixed(1)}</text>`);
  }
  o.push("</svg>");
  return o.join("\n") + "\n";
}

// The load test's pure parts (scripts/lib/load.ts; D79).
import { describe, expect, it } from "vitest";
import {
  buildRunPlan,
  commitConflict,
  cpuBusyPct,
  cpuSecondsPerJob,
  median,
  niceAxis,
  parseCpuPerc,
  parseMeminfo,
  parseProcStat,
  percentile,
  planChanges,
  renderChartSvg,
  renderMarkdown,
  resourceStats,
  roleOf,
  runMetrics,
  spread,
  stampProblem,
  summarize,
  type RunMetrics,
  type RunRecord,
  type Sample,
} from "./load.js";

const at = (s: number) => new Date(Date.UTC(2026, 11, 13, 12, 0, 0) + s * 1000);

describe("buildRunPlan", () => {
  it("puts the warm-up first, then each pass over the worker counts in order (interleaved)", () => {
    const plan = buildRunPlan({ workerCounts: [1, 2, 4, 6, 8], reps: 3, jobs: 200, warmup: { workers: 4, jobs: 40 } });
    expect(plan).toHaveLength(16);
    expect(plan[0]).toEqual({ id: "warmup-w4", index: 0, workers: 4, jobs: 40, warmup: true, rep: null });
    expect(plan.slice(1).map((p) => p.workers)).toEqual([1, 2, 4, 6, 8, 1, 2, 4, 6, 8, 1, 2, 4, 6, 8]);
    expect(plan.slice(1).map((p) => p.rep)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3]);
    expect(plan[1]!.id).toBe("run-01-w1");
    expect(plan[15]!.id).toBe("run-15-w8");
    expect(new Set(plan.map((p) => p.id)).size).toBe(16);
    expect(plan.slice(1).every((p) => p.jobs === 200 && !p.warmup)).toBe(true);
  });

  it("has no warm-up when none is asked for, and refuses bad input", () => {
    expect(buildRunPlan({ workerCounts: [2], reps: 1, jobs: 5, warmup: null })).toEqual([{ id: "run-01-w2", index: 1, workers: 2, jobs: 5, warmup: false, rep: 1 }]);
    expect(() => buildRunPlan({ workerCounts: [1, 1], reps: 1, jobs: 5, warmup: null })).toThrow(/distinct/);
    expect(() => buildRunPlan({ workerCounts: [0], reps: 1, jobs: 5, warmup: null })).toThrow(/1\.\.32/);
    expect(() => buildRunPlan({ workerCounts: [1], reps: 0, jobs: 5, warmup: null })).toThrow(/reps/);
    expect(() => buildRunPlan({ workerCounts: [], reps: 1, jobs: 5, warmup: null })).toThrow(/at least one/);
  });
});

describe("commitConflict and planChanges", () => {
  it("allows a folder whose finished runs share this commit, refuses one that mixes commits", () => {
    expect(commitConflict([], "abc1234", "evidence/load-test")).toBeNull();
    expect(commitConflict([{ id: "run-01-w1", commit: "abc1234" }], "abc1234", "x")).toBeNull();
    const msg = commitConflict(
      [
        { id: "run-01-w1", commit: "abc1234" },
        { id: "run-02-w2", commit: "def5678" },
        { id: "run-03-w4", commit: "def5678" },
      ],
      "abc1234",
      "evidence/load-test",
    );
    expect(msg).toMatch(/def5678 \(run-02-w2, run-03-w4\)/);
    expect(msg).toMatch(/this tree is abc1234/);
    // A dirty tree never resumes a clean matrix.
    expect(commitConflict([{ id: "run-01-w1", commit: "abc1234" }], "abc1234+dirty", "x")).not.toBeNull();
  });

  it("refuses a dirty tree before the matrix, and a run stamped with another commit after it", () => {
    expect(stampProblem("abc1234")).toBeNull();
    expect(stampProblem("abc1234+dirty")).toMatch(/commit \(or stash\)/);
    expect(stampProblem("unknown")).not.toBeNull();
    expect(stampProblem("abc1234", "abc1234")).toBeNull();
    expect(stampProblem("abc1234", "abc1234+dirty")).toMatch(/stamped abc1234\+dirty, but the matrix started on abc1234/);
  });

  it("names every configuration key that changed", () => {
    expect(planChanges({ jobs: 200, workers: [1, 2] }, { jobs: 200, workers: [1, 2] })).toEqual([]);
    expect(planChanges({ jobs: 200, workers: [1, 2] }, { jobs: 100, workers: [1, 2, 4] })).toEqual(["--jobs 200 -> 100", "--workers [1,2] -> [1,2,4]"]);
  });
});

describe("percentile, median, spread", () => {
  it("nearest-rank percentiles", () => {
    const v = [5, 1, 4, 2, 3, 6, 7, 8, 9, 10];
    expect(percentile(v, 50)).toBe(5);
    expect(percentile(v, 95)).toBe(10);
    expect(percentile(v, 100)).toBe(10);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBeNull();
    expect(() => percentile(v, 0)).toThrow();
  });

  it("medians of odd and even counts; spread ignores missing values", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(spread([10, null, 12, undefined, 11, NaN])).toEqual({ median: 11, min: 10, max: 12, values: [10, 12, 11] });
  });
});

describe("runMetrics", () => {
  // Two workers, four jobs. w1: j1 0..10 s, j3 11..21 s. w2: j2 0..12 s, j4 12.5..20 s (with a verify phase to 24 s).
  const jobs = [
    { id: "j1", state: "succeeded", created_at: at(-1) },
    { id: "j2", state: "succeeded", created_at: at(-1) },
    { id: "j3", state: "succeeded", created_at: at(-1) },
    { id: "j4", state: "succeeded", created_at: at(-1) },
  ];
  const attempts = [
    { job_id: "j1", worker_id: "w1", started_at: at(0), ended_at: at(10) },
    { job_id: "j2", worker_id: "w2", started_at: at(0), ended_at: at(12) },
    { job_id: "j3", worker_id: "w1", started_at: at(11), ended_at: at(21) },
    { job_id: "j4", worker_id: "w2", started_at: at(12.5), ended_at: at(20) },
  ];
  const phases = [{ job_id: "j4", started_at: at(20), ended_at: at(24) }];

  it("throughput over the first attempt start .. last end, durations, latency, idle gaps", () => {
    const m = runMetrics({ jobs, attempts, phases });
    expect(m.terminal).toBe(4);
    expect(m.windowMs).toBe(24_000);
    expect(m.jobsPerMin).toBeCloseTo(10, 6); // 4 jobs in 24 s
    // Durations: 10, 12, 10, 11.5 s (j4 ends with its verify phase at 24 s).
    expect(m.durationMs).toEqual({ p50: 10_000, p95: 12_000, min: 10_000, max: 12_000 });
    // Latency adds the second each job waited after created_at: 11, 13, 22, 25 s.
    expect(m.latencyMs).toEqual({ p50: 13_000, p95: 25_000 });
    // Gaps: w1 10 -> 11 s, w2 12 -> 12.5 s.
    expect(m.idleGapMs).toEqual({ p50: 500, p95: 1000, max: 1000, count: 2 });
    expect(m.attemptsPerWorker).toEqual({ w1: 2, w2: 2 });
    expect(m.maxAttemptsOnOneJob).toBe(1);
    expect(m.byState).toEqual({ succeeded: 4 });
  });

  it("counts only terminal jobs, and survives a run with nothing done", () => {
    const m = runMetrics({ jobs: [...jobs.slice(0, 3), { id: "j4", state: "running", created_at: at(-1) }], attempts: attempts.map((a) => (a.job_id === "j4" ? { ...a, ended_at: null } : a)), phases: [] });
    expect(m.terminal).toBe(3);
    expect(m.windowMs).toBe(21_000);
    expect(m.jobsPerMin).toBeCloseTo((3 / 21) * 60, 6);
    const empty = runMetrics({ jobs: [], attempts: [], phases: [] });
    expect(empty.jobsPerMin).toBeNull();
    expect(empty.durationMs.p50).toBeNull();
  });
});

describe("the /proc parsers and docker stats", () => {
  const stat1 = "cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4 5 6 7 8\nintr 1 2 3\n";
  const stat2 = "cpu  400 0 150 1100 50 0 0 0 0 0\n";

  it("reads the aggregate cpu line and the busy share between two readings", () => {
    expect(parseProcStat(stat1)).toEqual({ total: 1000, idle: 850 });
    expect(parseProcStat("nothing here")).toBeNull();
    // Between them: 700 ticks, 300 idle -> 57.14 % busy.
    expect(cpuBusyPct(parseProcStat(stat1), parseProcStat(stat2))).toBeCloseTo((400 / 700) * 100, 6);
    expect(cpuBusyPct(null, parseProcStat(stat2))).toBeNull();
    expect(cpuBusyPct(parseProcStat(stat2), parseProcStat(stat1))).toBeNull(); // counters went backwards
  });

  it("reads MemTotal and MemAvailable in MiB, from the same text as /proc/stat", () => {
    const meminfo = "MemTotal:        4014156 kB\nMemFree:          100000 kB\nMemAvailable:    2048000 kB\n";
    expect(parseMeminfo(stat1 + meminfo)).toEqual({ totalMiB: 4014156 / 1024, availableMiB: 2000 });
    expect(parseMeminfo("MemTotal: 1 kB\n")).toBeNull();
  });

  it("parses CPUPerc and names each container's role", () => {
    expect(parseCpuPerc("123.45%")).toBe(123.45);
    expect(parseCpuPerc("--")).toBeNaN();
    expect(roleOf("rote-worker-12")).toBe("worker");
    expect(roleOf("rote-bank-1")).toBe("bank");
    expect(roleOf("rote-api-1")).toBe("api");
    expect(roleOf("rote-postgres-1")).toBe("postgres");
    expect(roleOf("rote-grafana-1")).toBe("other");
  });
});

describe("resourceStats", () => {
  const sample = (s: number, workerCpu: number, workerMem: number, vmBusy: number | null, avail: number): Sample => ({
    at: at(s).toISOString(),
    atMs: at(s).getTime(),
    containers: [
      { name: "rote-worker-1", cpuPct: workerCpu, memMiB: workerMem },
      { name: "rote-worker-2", cpuPct: workerCpu / 2, memMiB: workerMem - 10 },
      { name: "rote-bank-1", cpuPct: 80, memMiB: 100 },
      { name: "rote-postgres-1", cpuPct: 10, memMiB: 50 },
      { name: "rote-api-1", cpuPct: NaN, memMiB: 40 },
    ],
    vm: { busyPct: vmBusy, availableMiB: avail, totalMiB: 3920 },
    host: { freeMiB: 700 + s, busyPct: 50 },
  });

  it("keeps only the window's samples and summarizes each role", () => {
    const r = resourceStats([sample(-5, 999, 999, 99, 1), sample(0, 100, 200, null, 2000), sample(3, 200, 300, 80, 1500), sample(60, 999, 999, 99, 1)], at(0).getTime(), at(10).getTime());
    expect(r.samples).toBe(2);
    expect(r.workers["rote-worker-1"]).toEqual({ meanCpuPct: 150, peakCpuPct: 200, meanMemMiB: 250, peakMemMiB: 300 });
    expect(r.workers["rote-worker-2"]!.peakMemMiB).toBe(290);
    expect(r.workerMeanCpuPct).toBe((150 + 75) / 2);
    expect(r.workerPeakMemMiB).toBe(300);
    expect(r.workerMedianPeakMemMiB).toBe(295);
    expect(r.bank.meanCpuPct).toBe(80);
    expect(r.api.meanCpuPct).toBeNull(); // only NaN readings
    expect(r.stackPeakMiB).toBe(300 + 290 + 100 + 50 + 40);
    expect(r.vm).toEqual({ meanBusyPct: 80, peakBusyPct: 80, minAvailableMiB: 1500, totalMiB: 3920 });
    expect(r.host).toEqual({ minFreeMiB: 700, meanBusyPct: 50 });
  });
});

function rec(id: string, workers: number, jobsPerMin: number | null, extra: Partial<RunRecord> = {}): RunRecord {
  const metrics = jobsPerMin === null ? null : ({ jobsPerMin, durationMs: { p50: 4000, p95: 6000, min: 1, max: 1 }, idleGapMs: { p50: 300, p95: 1, max: 1, count: 1 } } as unknown as RunMetrics);
  return {
    version: 1,
    id,
    index: 1,
    workers,
    jobs: 200,
    warmup: id.startsWith("warmup"),
    rep: 1,
    commit: "abc1234",
    startedAt: "",
    wallMs: 0,
    completed: jobsPerMin !== null,
    error: jobsPerMin === null ? "containers exited while starting" : null,
    cap: { set: 8, found: {}, restored: true },
    drainTimedOut: false,
    oracle: { pass: jobsPerMin !== null, duplicates: 0, lost: 0, counts: {}, ledgerRows: 200 },
    breakerOpens: 0,
    oom: [],
    workersNotRunning: [],
    metrics,
    resources: null,
    problems: jobsPerMin === null ? ["the run did not complete: containers exited while starting"] : [],
    ...extra,
  };
}

describe("summarize, renderMarkdown, renderChartSvg", () => {
  const plan = buildRunPlan({ workerCounts: [1, 2, 4], reps: 3, jobs: 200, warmup: { workers: 4, jobs: 40 } });
  const values: Record<number, number[]> = { 1: [10, 12, 11], 2: [20, 22, 19], 4: [30, 33, 31] };
  const all = new Map<string, RunRecord>();
  all.set("warmup-w4", rec("warmup-w4", 4, 99));
  const reps = new Map<number, number>();
  for (const p of plan.filter((p) => !p.warmup)) {
    const i = reps.get(p.workers) ?? 0;
    reps.set(p.workers, i + 1);
    all.set(p.id, rec(p.id, p.workers, values[p.workers]![i]!));
  }

  it("median and min–max per worker count, the warm-up left out, the speed-up against ideal", () => {
    const s = summarize(plan, all, "now");
    expect(s.result).toBe("PASS");
    expect(s.finished).toBe(10);
    expect(s.warmup).toEqual({ id: "warmup-w4", finished: true, jobsPerMin: 99 });
    const [w1, w2, w4] = s.byWorkers;
    expect(w1!.jobsPerMin).toEqual({ median: 11, min: 10, max: 12, values: [10, 12, 11] });
    expect(w2!.speedup).toBeCloseTo(20 / 11, 9);
    expect(w4!.idealSpeedup).toBe(4);
    expect(w4!.efficiency).toBeCloseTo(31 / 11 / 4, 9);
    expect(w4!.gainVsPrevPct).toBeCloseTo((31 / 20 - 1) * 100, 9);
    expect(w4!.oraclePass).toBe(3);
    expect(w4!.jobsPerMin.values).not.toContain(99); // the warm-up's number is in no figure
  });

  it("an oracle failure is reported and fails the matrix; an unfinished matrix is INCOMPLETE; a failed start is kept", () => {
    const failed = new Map(all);
    failed.set("run-02-w2", rec("run-02-w2", 2, 20, { oracle: { pass: false, duplicates: 1, lost: 0, counts: {}, ledgerRows: 201 }, problems: ["the ledger oracle FAILED: duplicates 1, lost 0"] }));
    const s = summarize(plan, failed, "now");
    expect(s.result).toBe("FAIL");
    expect(s.byWorkers[1]!.oracleFail).toEqual(["run-02-w2"]);
    expect(s.problems).toContain("run-02-w2: the ledger oracle FAILED: duplicates 1, lost 0");
    // Its throughput is still in the spread: reported, never dropped.
    expect(s.byWorkers[1]!.jobsPerMin.values).toHaveLength(3);

    const partial = new Map(all);
    partial.delete("run-09-w4");
    expect(summarize(plan, partial, "now").result).toBe("INCOMPLETE");

    const oomStart = new Map(all);
    oomStart.set("run-03-w4", rec("run-03-w4", 4, null, { oom: ["rote-worker-4"] }));
    const o = summarize(plan, oomStart, "now");
    expect(o.result).toBe("INCOMPLETE");
    expect(o.byWorkers[2]!.incomplete).toEqual(["run-03-w4"]);
    expect(o.byWorkers[2]!.oom).toEqual(["run-03-w4:rote-worker-4"]);
    expect(o.problems[0]).toMatch(/run-03-w4: the run did not complete/);
  });

  it("renders a table with links and a chart with every run's point, the medians and the ideal line", () => {
    const s = summarize(plan, all, "now");
    const md = renderMarkdown(s, { runLink: (id) => `${id}/check.txt`, capSet: 8, vmCpus: 8 });
    expect(md).toContain("**RESULT: PASS**");
    expect(md).toContain("[run-01-w1](run-01-w1/check.txt)");
    expect(md).toMatch(/\| 1 \| .* \| 11\.0 \(10\.0–12\.0\) \| 1\.00× \(1×\)/);
    const svg = renderChartSvg(s, { title: "Throughput & <workers>", subtitle: "sub" });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("Throughput &amp; &lt;workers&gt;");
    expect(svg.match(/<circle class="f1" /g)).toHaveLength(9 + 1); // every run's point, and the key's
    expect(svg.match(/<circle class="f1 ring"/g)).toHaveLength(3 + 1); // the medians, and the key's
    expect(svg).toContain("ideal: N × the 1-worker median");
    expect(svg).toContain('stroke-dasharray="5 4"'); // ideal scaling
    expect(svg).toContain("prefers-color-scheme:dark");
    expect(svg).toContain("<desc");
  });

  it("CPU-seconds per job, and every run in the order it ran with its pass (the warm-up first and marked)", () => {
    expect(cpuSecondsPerJob(50, 8, 60)).toBeCloseTo(4, 9); // half of 8 CPUs for a minute, 60 jobs: 4 CPU-s each
    expect(cpuSecondsPerJob(50, null, 60)).toBeNull();
    expect(cpuSecondsPerJob(null, 8, 60)).toBeNull();
    expect(cpuSecondsPerJob(50, 8, 0)).toBeNull();

    const role = { meanCpuPct: 5, peakCpuPct: 9, meanMemMiB: 50, peakMemMiB: 60 };
    const busy = (pct: number) =>
      ({ bank: role, api: role, postgres: role, workers: {}, vm: { meanBusyPct: pct }, host: { meanBusyPct: pct + 10 }, workerMeanCpuPct: 100 }) as unknown as RunRecord["resources"];
    const withRes = new Map<string, RunRecord>();
    for (const [id, r] of all) withRes.set(id, { ...r, startedAt: "2026-12-14T03:00:00.000Z", resources: busy(25) });
    withRes.set("run-03-w4", { ...withRes.get("run-03-w4")!, rep: 1, resources: busy(75) });
    const s = summarize(plan, withRes, "now", { vmCpus: 8 });
    expect(s.runsInOrder.map((r) => r.id)).toEqual(plan.map((p) => p.id));
    expect(s.runsInOrder[0]).toMatchObject({ id: "warmup-w4", warmup: true, jobsPerMin: 99, oraclePass: true });
    const r3 = s.runsInOrder.find((r) => r.id === "run-03-w4")!;
    expect(r3.cpuSecPerJob).toBeCloseTo((0.75 * 8 * 60) / 30, 9); // run-03-w4 is the first 4-worker run: 30 jobs/min
    expect(s.byWorkers[2]!.cpuSecPerJob.values).toHaveLength(3);
    // Without the VM's CPU count there is no figure, never a guessed one.
    expect(summarize(plan, withRes, "now").runsInOrder[1]!.cpuSecPerJob).toBeNull();

    const md = renderMarkdown(s, { runLink: (id) => `${id}/check.txt`, capSet: 8, vmCpus: 8 });
    expect(md).toContain("## Every run, in the order it ran");
    expect(md).toMatch(/\| \[warmup-w4\]\(warmup-w4\/check\.txt\) \| warm-up \| 4 \|/);
    expect(md).toMatch(/\| \[run-03-w4\]\(run-03-w4\/check\.txt\) \| 1 \| 4 \| .* \| 75 % \| 100 % \| 85 % \| 12\.00 \| PASS \|/);
  });

  it("puts each median's label below the bottom of its whisker, never on it", () => {
    const wide = new Map(all);
    wide.set("run-03-w4", rec("run-03-w4", 4, 5)); // a low run: the 4-worker whisker reaches far below the median
    const svg = renderChartSvg(summarize(plan, wide, "now"), { title: "t", subtitle: "s" });
    const whisker = [...svg.matchAll(/<line class="s1" x1="([\d.]+)" x2="[\d.]+" y1="([\d.]+)" y2="([\d.]+)"/g)].map((m) => ({ x: m[1]!, yLow: Number(m[2]) }));
    const labels = [...svg.matchAll(/<text class="ink" x="([\d.]+)" y="([\d.]+)"[^>]*tabular-nums">[\d.]+<\/text>/g)].map((m) => ({ x: m[1]!, y: Number(m[2]) }));
    expect(labels).toHaveLength(3);
    for (const l of labels) {
      const w = whisker.find((w) => w.x === l.x)!;
      expect(l.y).toBeGreaterThan(w.yLow + 12); // the text (12 px) sits wholly below the whisker's lower end
    }
  });

  it("niceAxis picks a round maximum at or above the top", () => {
    expect(niceAxis(87)).toEqual({ max: 100, step: 20 });
    expect(niceAxis(12)).toEqual({ max: 12.5, step: 2.5 });
    expect(niceAxis(0)).toEqual({ max: 1, step: 0.2 });
  });
});

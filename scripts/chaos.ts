// The chaos harness (docs/history/plans/step-07.md section 2, reviewer decision B1, docs/DECISIONS.md D33; the
// families, bank faults and settle-drain of Step 10b, D56).
//
//   npm run chaos -- [--seed <n>] [--jobs 100] [--workers 4] [--duration 150s] [--pause 45s]
//                    [--bank-fault [--no-kills]] [--drain-timeout 10m] [--out <dir>] [--gzip-logs] [--keep-up]
//                    [--observability [--stop-telemetry-at 75s]]
//
// Families (src/chaos/families.ts; step-10 reviewer decision 7), each with its expected outcomes stated and
// judged exactly:
//   standard                         kills every 5-15 s + one 45 s pause
//   --bank-fault                     bank-fault-kills: the same plus the bank down 30 s and slow 60 s (seeded)
//   --bank-fault --no-kills          bank-fault-only: the bank events alone (no kills, no pause)
//
// Drives the Compose fleet through the Docker CLI (the same from PowerShell or Linux):
//   1. seeded schedule (src/chaos/schedule.ts): kills at a seeded victim, the pause (the cgroup freezer: the
//      real SIGSTOP/SIGCONT effect), the bank events; printed and saved first;
//   2. stack up, queue tables and bank ledger reset (and the bank's fault knobs cleared), N jobs enqueued
//      through the API;
//   3. the schedule executed: around each kill / pause the harness records which jobs the victim holds
//      (jobs.lease_owner starts with the container's hostname) BEFORE the docker call and AGAIN right after
//      it returns (Step 10b's snapshot fix: `docker kill` takes a second or two on Docker Desktop, and a dead
//      or frozen container cannot move its rows, while recovery needs a full lease); the post-call read is
//      the one that says what was orphaned. A bank event is a GET of the bank's /control/<control>;
//   4. the SUPERVISOR is this harness: `docker start` of the same replica after a short delay (Compose keeps
//      restart: "no", so every restart is logged and attributable). Postgres and the bank container are never
//      restarted (REPO_NOTES "disagrees" 8);
//   5. drain until every job is SETTLED (terminal, and its reconcile done if one was due: D50, D55) or
//      --drain-timeout passes, then the ledger oracle (D32) and the family judge;
//   6. evidence in --out (default evidence/runs/chaos/<UTC timestamp>[-<family>]-seed-<n>/, git-ignored: D93), including
//      summary.json (what scripts/chaos-seeds.ts tallies); exit 1 on FAIL.
// Workers, API and bank are stopped at the end (8 GB laptop) unless --keep-up.
//
// Step 13c (docs/history/plans/step-13c.md section 4; D70, D71), additive:
//   --observability          Jaeger, Prometheus and Grafana come up with the fleet (Jaeger's UI answers before the
//                            first enqueue) and stop with it. After the drain every job's trace is read back from
//                            Jaeger and its orphan spans measured (scripts/lib/jaeger.ts): each must be explained by
//                            the after-complete window (src/telemetry/orphans.ts) AND a kill of that worker's replica
//                            in [ended_at, ended_at + 3 s]; an unexplained orphan or a missing trace fails the run.
//   --stop-telemetry-at <d>  `docker compose stop jaeger prometheus` at t0 + d: telemetry dies mid-run, the oracle
//                            must still pass; the orphans are then "not measured" (Jaeger's memory store is gone).
// Every run also reports the whole-stack memory (the sum over the rote-* containers per docker stats sample) and
// checks OOMKilled on every rote-* container, not only the workers.
//
// Step 7 (before-day2): failed by design. Step 8: leases, heartbeat, recovery. Step 9: a job killed after its
// intent is verified in the bank's history. Step 10a: backoff (D49), the reconcile pass (D50). Step 10b:
// families, bank faults, drain until settled, the reconcile of failed / business_outcome jobs (D55).
import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  describeAttributed,
  judgeCrashLimitEscalation,
  type AttemptRowForDeaths,
  type ChaosEventForDeaths,
  type PhaseRowForDeaths,
} from "../src/chaos/attribution.js";
import { acceptedEscalations, FAMILY_SPECS, familyFromFlags, judgeFamily } from "../src/chaos/families.js";
import { buildSchedule, DEFAULT_CHAOS, drawSeed, type ChaosAction, type ChaosConfig } from "../src/chaos/schedule.js";
import { recoveryKinds, type SeedSummary } from "../src/chaos/tally.js";
import { jobSettled } from "../src/fleet/stateMachine.js";
import { checkLedger, fetchLedger, readJobs } from "../src/oracle/index.js";
import { createPool, databaseUrlFromEnv, redactDatabaseUrl } from "../src/queue/index.js";
import { defaultRunDir } from "../src/evidence/runs.js";
import { argFlag, argValue, createDocker, dockerEnv, FAKE_CREDS, http, parseDuration, toMiB } from "./lib/compose.js";
import { gitCommitStamp } from "./lib/git.js";
import { clockOffset, countLogLinesAfter, fetchJaegerTrace, measureOrphans, type JaegerSpan, type KillEventLike, type OrphanReport } from "./lib/jaeger.js";
import { describeHits, envExampleCredentials, evidenceCredentialGate, redactContainerInspect, scanFilesForCredentials } from "./lib/evidenceRedaction.js";

/** Written after the evidence credential gate's directory scan (they carry its result); scanned on their own. */
const GATE_WRITTEN_LAST: ReadonlySet<string> = new Set(["check.txt", "summary.json"]);

const API = "http://127.0.0.1:8080";
const BANK = "http://127.0.0.1:4100";
const TENANTS = ["tenant-a", "tenant-b", "tenant-c"];
const ACTIVE = ["running", "committing", "verifying"];

const seed = argValue("seed") !== undefined ? Number(argValue("seed")) : drawSeed();
if (!Number.isInteger(seed) || seed < 0) throw new Error(`--seed must be a non-negative integer`);
const family = familyFromFlags({ bankFault: argFlag("bank-fault"), noKills: argFlag("no-kills") });
const spec = FAMILY_SPECS[family];
const JOBS = Number(argValue("jobs") ?? 100);
const config: ChaosConfig = {
  ...DEFAULT_CHAOS,
  seed,
  workers: Number(argValue("workers") ?? DEFAULT_CHAOS.workers),
  durationMs: argValue("duration") ? parseDuration(argValue("duration")!) : DEFAULT_CHAOS.durationMs,
  pauseMs: spec.pause ? (argValue("pause") ? parseDuration(argValue("pause")!) : DEFAULT_CHAOS.pauseMs) : 0,
  kills: spec.kills,
  bankFaults: spec.bankFaults,
};
const DRAIN_TIMEOUT_MS = argValue("drain-timeout") ? parseDuration(argValue("drain-timeout")!) : 10 * 60_000;
const started = new Date();
const OUT =
  argValue("out") ?? defaultRunDir("chaos", `${started.toISOString().replace(/[:.]/g, "-")}${family === "standard" ? "" : `-${family}`}-seed-${seed}`);
const KEEP_UP = argFlag("keep-up");
const GZIP_LOGS = argFlag("gzip-logs");
const OBSERVABILITY = argFlag("observability");
const STOP_TELEMETRY_AT_MS = argValue("stop-telemetry-at") ? parseDuration(argValue("stop-telemetry-at")!) : null;
if (STOP_TELEMETRY_AT_MS !== null && !OBSERVABILITY) throw new Error("--stop-telemetry-at needs --observability");
const OBSERVABILITY_SERVICES = ["jaeger", "prometheus", "grafana"];
const JAEGER = "http://127.0.0.1:16686";
/** After the drain, before the traces are read: the exporters' 500 ms batches and Jaeger's own (D71). */
const TRACE_SETTLE_MS = 3000;
/** A trace missing or with orphans is read once more this much later, so a late batch is never counted as lost. */
const TRACE_REREAD_MS = 5000;
/** The after-complete window a kill must overlap (D71). */
const AFTER_COMPLETE_WINDOW_MS = 3000;
/** The services this run stops at the end (unless --keep-up). */
const STOP_AT_END = ["worker", "api", "bank", ...(OBSERVABILITY ? OBSERVABILITY_SERVICES : [])];

const { docker, dockerJson, waitHealthy } = createDocker(dockerEnv(config.workers));
const lines: string[] = [];
function log(line: string): void {
  console.log(line);
  lines.push(line);
}
const events: string[] = [];
let t0 = 0;
function event(e: Record<string, unknown>): void {
  const line = JSON.stringify({ tMs: t0 ? Date.now() - t0 : null, at: new Date().toISOString(), ...e });
  events.push(line);
  console.log(`  event ${line}`);
}

const replicaName = (i: number) => `rote-worker-${i}`;

/** The commit this run is stamped with (scripts/lib/git.ts; chaos-seeds compares the same stamp). */
const gitCommit = (): Promise<string> => gitCommitStamp();

async function waitHttpOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not answer 200 within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function bankControl(control: string): Promise<string> {
  const res = await fetch(`${BANK}/control/${control}`);
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`GET /control/${control} -> HTTP ${res.status}: ${text}`);
  return text;
}

/** The summary of a run that did not finish (scripts/chaos-seeds.ts counts it as a failed seed). */
function incompleteSummary(error: string, commit: string): SeedSummary {
  return {
    version: 1,
    completed: false,
    error,
    seed,
    family,
    jobs: JOBS,
    workers: config.workers,
    durationMs: config.durationMs,
    pauseMs: config.pauseMs,
    drainTimeoutMs: DRAIN_TIMEOUT_MS,
    commit,
    startedAt: started.toISOString(),
    wallMs: Date.now() - started.getTime(),
    workMs: null,
    drainMs: null,
    drainTimedOut: false,
    kills: 0,
    restarts: 0,
    actionErrors: 0,
    pause: null,
    bank: null,
    bankControlsApplied: 0,
    oracle: { pass: false, counts: {}, ledgerRows: 0 },
    finals: {},
    needsHuman: [],
    failed: [],
    notSettled: 0,
    recoveries: recoveryKinds([], []),
    workerProtections: {},
    leaks: [],
    oom: [],
    problems: [`the run did not complete: ${error}`],
    pass: false,
  };
}

let commit = "unknown";

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  commit = await gitCommit();
  const schedule = buildSchedule(config);
  const kills = schedule.actions.filter((a) => a.kind === "kill").length;
  log(`Chaos run, started ${started.toISOString()} (code ${commit})`);
  log(`family: ${family} -- ${spec.description}; expected final states: ${spec.allowedFinal.join(", ")} (src/chaos/families.ts)`);
  log(`seed: ${seed}  (reproduce: npm run chaos -- --seed ${seed}${family === "bank-fault-kills" ? " --bank-fault" : family === "bank-fault-only" ? " --bank-fault --no-kills" : ""} --jobs ${JOBS} --duration ${config.durationMs / 1000}s${OBSERVABILITY ? " --observability" : ""}${STOP_TELEMETRY_AT_MS !== null ? ` --stop-telemetry-at ${STOP_TELEMETRY_AT_MS / 1000}s` : ""})`);
  log(
    `jobs: ${JOBS}, workers: ${config.workers}, schedule ${config.durationMs} ms: ${kills} kills (gap ${config.minGapMs}-${config.maxGapMs} ms), ` +
      `pause ${schedule.pause ? `replica ${schedule.pause.replica} ${schedule.pause.fromMs}-${schedule.pause.toMs} ms` : "none"}, ` +
      `bank ${schedule.bank ? `down ${schedule.bank.outage.fromMs}-${schedule.bank.outage.toMs} ms, slow (${schedule.bank.slow.latencyMs} ms) ${schedule.bank.slow.fromMs}-${schedule.bank.slow.toMs} ms` : "no faults"}, ` +
      `restart after ${config.restartDelayMs} ms; drain (until settled) timeout ${DRAIN_TIMEOUT_MS} ms`,
  );
  await writeFile(path.join(OUT, "seed.txt"), `${seed}\n`);
  await writeFile(path.join(OUT, "schedule.json"), JSON.stringify(schedule, null, 2));

  // 1. Stack up, reset, workers up (recreated if the image changed; never the bank).
  await docker(["compose", "up", "-d", "--build", "postgres", "bank", "api"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1 }, 180_000);
  if (OBSERVABILITY) {
    // `--profile observability` is harmless while the three have no profile (D70 decides by the measurement).
    await docker(["compose", "--profile", "observability", "up", "-d", ...OBSERVABILITY_SERVICES]);
    await waitHealthy({ prometheus: 1, grafana: 1 }, 180_000);
    // Jaeger's image has no shell, so no healthcheck: its UI answering is the signal, before the first enqueue so the
    // API's root spans are not lost.
    await waitHttpOk(`${JAEGER}/`, 120_000);
    log(`observability: ${OBSERVABILITY_SERVICES.join(", ")} up (Jaeger UI ${JAEGER}, Prometheus http://127.0.0.1:9090, Grafana http://127.0.0.1:3000)${STOP_TELEMETRY_AT_MS !== null ? `; jaeger and prometheus stopped at ${STOP_TELEMETRY_AT_MS} ms` : ""}`);
  }
  const dbUrl = databaseUrlFromEnv();
  const pool = createPool({ connectionString: dbUrl, max: 4 });
  log(`database: ${redactDatabaseUrl(dbUrl)}`);
  // The database clock against the host's (D71): job rows' times are the database's, kill events the host's.
  const clockSamples: Array<{ hostBeforeMs: number; dbMs: number; hostAfterMs: number }> = [];
  for (let i = 0; i < 5; i += 1) {
    const hostBeforeMs = Date.now();
    const { rows } = await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    clockSamples.push({ hostBeforeMs, dbMs: rows[0]!.now.getTime(), hostAfterMs: Date.now() });
  }
  const clock = clockOffset(clockSamples);
  log(`database clock - host clock: ${clock.offsetMs.toFixed(1)} ms (+/- ${clock.errorMs} ms)`);
  await pool.query("TRUNCATE jobs, job_attempts, job_verifications, breakers, breaker_events RESTART IDENTITY CASCADE");
  const reset = await fetch(`${BANK}/control/ledger/reset`);
  if (!reset.ok) throw new Error(`ledger reset -> HTTP ${reset.status}`);
  // A run killed mid-way with --keep-up could have left a fault on.
  const knobs = [await bankControl("errors/off"), await bankControl("latency/0"), await bankControl("history-lag/0"), await bankControl("ui-break/off")];
  log(`reset: queue tables truncated; bank ledger rows: ${(await fetchLedger(BANK)).length}; bank knobs: ${knobs.join(", ")}`);
  await docker(["compose", "up", "-d", "--no-deps", "--scale", `worker=${config.workers}`, "worker"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1, worker: config.workers }, 180_000);
  await writeFile(path.join(OUT, "compose-ps-up.txt"), await docker(["compose", "ps", "--all"]));

  // Replica -> container hostname (the prefix of its workers' lease_owner; it survives docker start).
  const hostnames = new Map<number, string>();
  for (let i = 1; i <= config.workers; i += 1) {
    hostnames.set(i, (await docker(["inspect", "--format", "{{.Config.Hostname}}", replicaName(i)])).trim());
  }
  log(`replicas: ${[...hostnames].map(([i, h]) => `${replicaName(i)}=${h}`).join(", ")}`);

  const heldBy = async (replica: number) =>
    (
      await pool.query<{ id: string; state: string; attempt: number }>(
        "SELECT id, state, attempt FROM jobs WHERE lease_owner LIKE $1 AND state = ANY($2) ORDER BY id",
        [`${hostnames.get(replica)}-%`, ACTIVE],
      )
    ).rows;

  // docker stats sampler.
  let sampling = true;
  const statsLines: string[] = [];
  const peak = new Map<string, number>();
  // The whole stack (Step 13c, D70): the sum over every rote-* container at each sample; its peak is the number.
  const totals: Array<{ at: string; totalMiB: number; containers: number }> = [];
  const statsSampler = (async () => {
    while (sampling) {
      try {
        const rows = await dockerJson<{ Name: string; MemUsage: string; CPUPerc: string }>(["stats", "--no-stream", "--format", "json"]);
        const at = new Date().toISOString();
        let totalMiB = 0;
        let containers = 0;
        for (const r of rows) {
          if (!r.Name.startsWith("rote-")) continue;
          statsLines.push(JSON.stringify({ at, ...r }));
          const mib = toMiB(r.MemUsage.split("/")[0]!.trim());
          if (!(mib <= (peak.get(r.Name) ?? -1))) peak.set(r.Name, mib);
          if (Number.isFinite(mib)) {
            totalMiB += mib;
            containers += 1;
          }
        }
        totals.push({ at, totalMiB, containers });
      } catch (err) {
        statsLines.push(JSON.stringify({ error: (err as Error).message }));
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  })();

  // 2 + 3. Clock starts at the first enqueue; the schedule runs alongside the enqueue and the work.
  t0 = Date.now();
  event({ kind: "clock-start" });
  let pausedReplica: number | null = null;
  let bankControlsApplied = 0;
  const execute = async (a: ChaosAction) => {
    if (a.kind === "bank") {
      try {
        const answer = await bankControl(a.control);
        bankControlsApplied += 1;
        event({ kind: "bank", control: a.control, scheduledMs: a.atMs, answer });
      } catch (err) {
        event({ kind: "bank-error", control: a.control, scheduledMs: a.atMs, error: (err as Error).message.split("\n")[0] });
      }
      return;
    }
    const name = replicaName(a.replica);
    try {
      if (a.kind === "kill") {
        const before = await heldBy(a.replica);
        // Step 13c (D71): the host-clock bounds of the docker call, for the after-complete orphan check.
        const issuedAt = new Date().toISOString();
        await docker(["kill", "--signal=KILL", name], 30_000);
        const returnedAt = new Date().toISOString();
        // The snapshot fix (plan section 5): read again once the kill has returned; a dead container cannot
        // move its rows, and recovery needs a full lease, so this read is what the kill orphaned.
        const held = await heldBy(a.replica);
        event({ kind: "kill", replica: a.replica, container: name, scheduledMs: a.atMs, redirectedFrom: a.redirectedFrom, heldJobs: held, heldJobsBeforeKill: before, issuedAt, returnedAt });
      } else if (a.kind === "start") {
        await docker(["start", name], 60_000);
        event({ kind: "start", replica: a.replica, container: name, scheduledMs: a.atMs });
      } else if (a.kind === "pause") {
        const before = await heldBy(a.replica);
        await docker(["pause", name], 30_000);
        pausedReplica = a.replica;
        event({ kind: "pause", replica: a.replica, container: name, scheduledMs: a.atMs, heldJobs: await heldBy(a.replica), heldJobsBeforePause: before });
      } else {
        await docker(["unpause", name], 30_000);
        pausedReplica = null;
        event({ kind: "unpause", replica: a.replica, container: name, scheduledMs: a.atMs, heldJobs: await heldBy(a.replica) });
      }
    } catch (err) {
      event({ kind: `${a.kind}-error`, replica: a.replica, container: name, scheduledMs: a.atMs, error: (err as Error).message.split("\n")[0] });
    }
  };
  const scheduleRun = (async () => {
    for (const a of schedule.actions) {
      const wait = t0 + a.atMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await execute(a);
    }
    event({ kind: "schedule-done" });
  })();
  // --stop-telemetry-at (D71): the collector and the scraper go away mid-run; the jobs must not notice.
  let telemetryStoppedAtMs: number | null = null;
  let telemetryStoppedAtHost: number | null = null;
  const telemetryStop = (async () => {
    if (STOP_TELEMETRY_AT_MS === null) return;
    const wait = t0 + STOP_TELEMETRY_AT_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const issuedAt = new Date().toISOString();
    try {
      await docker(["compose", "stop", "jaeger", "prometheus"], 60_000);
      telemetryStoppedAtHost = Date.parse(issuedAt);
      telemetryStoppedAtMs = telemetryStoppedAtHost - t0;
      event({ kind: "telemetry-stop", services: ["jaeger", "prometheus"], scheduledMs: STOP_TELEMETRY_AT_MS, issuedAt, returnedAt: new Date().toISOString() });
    } catch (err) {
      event({ kind: "telemetry-stop-error", scheduledMs: STOP_TELEMETRY_AT_MS, error: (err as Error).message.split("\n")[0] });
    }
  })();

  const submitted: Array<{ key: string; tenant: string; jobId?: string; status: number }> = [];
  const apiResponses: string[] = [];
  for (let i = 0; i < JOBS; i += 1) {
    const tenant = TENANTS[i % TENANTS.length]!;
    const key = `chaos-${seed}-${started.getTime()}-${String(i).padStart(3, "0")}`;
    const res = await http("POST", `${API}/capabilities/transfer/invoke?mode=async`, {
      tenant,
      params: { memberId: "10001", toMemberId: "10002", amount: "1.00" },
    }, key);
    apiResponses.push(res.text);
    submitted.push({ key, tenant, jobId: res.json?.jobId, status: res.status });
  }
  const n201 = submitted.filter((s) => s.status === 201).length;
  event({ kind: "enqueue-done", created: n201, of: JOBS });
  log(`enqueued: ${n201}/${JOBS} x 201`);
  await scheduleRun;
  await telemetryStop;

  // 5. Drain until every job is SETTLED: terminal, and no reconcile due (jobSettled, D50 / D55). A job that
  // turned terminal after a [0, 0] verify is re-read lease + settle + margin later (60 s in Compose).
  const drainStart = Date.now();
  let drainTimedOut = false;
  let lastSettledAt = Date.now();
  for (;;) {
    const { rows } = await pool.query<{ state: string; reconcile_after: Date | null; reconciled_at: Date | null; reconcile_abandoned_at: Date | null }>(
      "SELECT state, reconcile_after, reconciled_at, reconcile_abandoned_at FROM jobs",
    );
    const unsettled = rows.filter((r) => !jobSettled(r)).length;
    if (unsettled === 0) {
      lastSettledAt = Date.now();
      break;
    }
    if (Date.now() - drainStart > DRAIN_TIMEOUT_MS) {
      drainTimedOut = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  event({ kind: "drain-done", timedOut: drainTimedOut, ms: Date.now() - drainStart });
  sampling = false;
  await statsSampler;

  // 6. Oracle + evidence.
  const jobs = await readJobs(pool);
  const attempts = (await pool.query("SELECT * FROM job_attempts ORDER BY id")).rows;
  const verifications = (await pool.query("SELECT * FROM job_verifications ORDER BY id")).rows;
  const ledger = await fetchLedger(BANK);
  const report = checkLedger({ jobs, ledger, drainTimedOut });
  // Clear the bank's knobs (the schedule turns them off itself; this covers an action that failed).
  await bankControl("errors/off").catch(() => undefined);
  await bankControl("latency/0").catch(() => undefined);
  const parsed = events.map((e) => JSON.parse(e) as Record<string, unknown>);

  // Step 13c: the orphan measurement (D71; step-13.md "Reviewer decisions on 13b", decision 2 as corrected).
  let orphanReport: OrphanReport | null = null;
  let orphansNotMeasured: string | null = null;
  const orphanTraces: Record<string, unknown> = {};
  const traceCredentialHits: string[] = [];
  if (!OBSERVABILITY) orphansNotMeasured = "the run had no --observability";
  else if (STOP_TELEMETRY_AT_MS !== null) orphansNotMeasured = "Jaeger was stopped mid-run (--stop-telemetry-at), and its in-memory store went with it";
  else {
    await new Promise((resolve) => setTimeout(resolve, TRACE_SETTLE_MS));
    const spansByJob = new Map<string, JaegerSpan[]>();
    const raws = new Map<string, unknown>();
    const readTraces = async (ids: readonly string[]) => {
      const queue = [...ids];
      const reader = async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          const job = jobs.find((j) => j.id === id)!;
          const got = await fetchJaegerTrace(JAEGER, job.trace_id);
          if (got) {
            spansByJob.set(id, got.spans);
            raws.set(id, got.raw);
          } else spansByJob.delete(id);
        }
      };
      await Promise.all(Array.from({ length: 8 }, reader));
    };
    const measure = () =>
      measureOrphans({
        jobs,
        attempts: attempts as Parameters<typeof measureOrphans>[0]["attempts"],
        phases: verifications as Parameters<typeof measureOrphans>[0]["phases"],
        spansByJob,
        events: parsed as unknown as KillEventLike[],
        hostnameOfReplica: hostnames,
        offsetMs: clock.offsetMs,
        toleranceMs: clock.errorMs,
        windowMs: AFTER_COMPLETE_WINDOW_MS,
      });
    await readTraces(jobs.map((j) => j.id));
    const firstRead = measure();
    // A late batch is never counted as lost: a trace that was missing or had orphans is read once more.
    const again = [...new Set([...firstRead.tracesMissing, ...firstRead.orphanJobs])];
    if (again.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, TRACE_REREAD_MS));
      await readTraces(again);
    }
    orphanReport = measure();
    for (const id of orphanReport.orphanJobs) orphanTraces[id] = raws.get(id);
    // Spans never show credentials: every trace read back, checked for the fake ROTE_CRED_* values.
    for (const [id, raw] of raws) {
      const body = JSON.stringify(raw);
      if (Object.values(FAKE_CREDS).some((v) => body.includes(v))) traceCredentialHits.push(id);
    }
    log(`credential values in the ${raws.size} Jaeger traces read back: ${traceCredentialHits.length === 0 ? "none" : `FOUND in ${traceCredentialHits.join(", ")}`}`);
    log(
      `trace read-back (Jaeger): ${spansByJob.size}/${jobs.length} job traces, ${orphanReport.spans} spans; ` +
        `${again.length} trace(s) read a second time after ${TRACE_REREAD_MS} ms (first read: ${firstRead.tracesMissing.length} missing, ${firstRead.count} orphan(s))`,
    );
  }
  if (orphanReport) {
    log(
      `orphan spans (D71, D92: the export window of the worker that emits the missing parent): ${orphanReport.count} on ${orphanReport.orphanJobs.length} job(s)` +
        `${orphanReport.orphanJobs.length ? ` (${orphanReport.orphanJobs.join(", ")})` : ""}; explained ${orphanReport.explained}, UNEXPLAINED ${orphanReport.unexplained}; ` +
        `traces missing ${orphanReport.tracesMissing.length}; roots missing ${orphanReport.rootsMissing.length}`,
    );
    for (const f of orphanReport.findings) log(`  ${f.explained ? "explained" : "UNEXPLAINED"} ${f.jobId} ${f.span} (${f.spanId}, parent ${f.parentSpanId}, from ${f.instanceId ?? "?"}): ${f.explanation}`);
  } else log(`orphan spans: NOT MEASURED (${orphansNotMeasured})`);

  const killEvents = parsed.filter((e) => e.kind === "kill" || e.kind === "pause");
  // The FIRST kill/pause whose POST-call read found the job leased is the one that orphaned it. A restarted
  // replica keeps its hostname, so later kills of it still see an unrecovered orphan "held" (lease_owner
  // prefix); they are counted, not blamed.
  const orphanedBy = (jobId: string) => {
    const hits = killEvents.filter((e) => (e.heldJobs as Array<{ id: string }>).some((h) => h.id === jobId));
    if (hits.length === 0) return [];
    const first = hits[0]!;
    return [`${first.kind} of ${first.container} at ${first.tMs} ms${hits.length > 1 ? ` (still leased at ${hits.length - 1} later event(s) of that replica)` : ""}`];
  };
  const snapshotDiffs = killEvents.filter((e) => {
    const before = (e.heldJobsBeforeKill ?? e.heldJobsBeforePause) as Array<{ id: string; state: string }> | undefined;
    const after = e.heldJobs as Array<{ id: string; state: string }>;
    return before !== undefined && JSON.stringify(before) !== JSON.stringify(after);
  }).length;

  const executedKills = parsed.filter((e) => e.kind === "kill").length;
  const restarts = parsed.filter((e) => e.kind === "start").length;
  const actionErrors = parsed.filter((e) => typeof e.kind === "string" && e.kind.endsWith("-error")).length;
  log("");
  log(`kills executed: ${executedKills}; restarts: ${restarts}; errors: ${actionErrors}; kills/pauses whose post-call snapshot differed from the pre-call one: ${snapshotDiffs}`);
  if (spec.bankFaults) {
    log(`bank controls applied: ${bankControlsApplied} of 4 (${parsed.filter((e) => e.kind === "bank").map((e) => `${e.control} at ${e.tMs} ms`).join(", ")})`);
  }
  const recoveries = recoveryKinds(
    attempts as Array<{ outcome: string | null; error: string | null }>,
    verifications as Array<{ reason: string; decision: string | null; error: string | null }>,
  );
  log(
    `recovery kinds (decision 8): ${Object.entries(recoveries)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} x${n}`)
      .join(", ") || "none"}`,
  );
  const decisions = new Map<string, number>();
  for (const v of verifications as Array<{ reason: string; decision: string | null; lookups: Array<number | null> | null }>) {
    const k = `${v.decision ?? "(open)"}${v.lookups ? JSON.stringify(v.lookups) : ""} (${v.reason})`;
    decisions.set(k, (decisions.get(k) ?? 0) + 1);
  }
  log(`verify and reconcile phases (job_verifications: decision[lookups] (reason)): ${[...decisions].sort().map(([k, n]) => `${k} x${n}`).join(", ") || "none"}`);
  const needsHuman = jobs.filter((j) => j.state === "needs_human");
  const failed = jobs.filter((j) => j.state === "failed");
  const attemptsOf = (id: string) =>
    (attempts as Array<{ job_id: string; attempt: number; outcome: string | null }>).filter((a) => a.job_id === id).map((a) => `${a.attempt}:${a.outcome ?? "open"}`);
  const attemptOutcomes = new Map<string, number>();
  for (const a of attempts as Array<{ outcome: string | null }>) attemptOutcomes.set(a.outcome ?? "(open)", (attemptOutcomes.get(a.outcome ?? "(open)") ?? 0) + 1);
  const finals: Record<string, number> = {};
  for (const j of jobs) finals[`${j.state}${j.outcome ? `/${j.outcome}` : ""}`] = (finals[`${j.state}${j.outcome ? `/${j.outcome}` : ""}`] ?? 0) + 1;
  const notSettled = jobs.filter((j) => !jobSettled(j)).length;
  log(`needs_human jobs: ${needsHuman.length}${needsHuman.length ? ` (${needsHuman.map((j) => `${j.id} ${j.outcome}`).join(", ")})` : ""} (the ${family} family allows none)`);
  log(`failed jobs: ${failed.length}${failed.length ? ` (${failed.map((j) => `${j.id} ${j.outcome} attempts ${attemptsOf(j.id).join(" ")}`).join("; ")})` : ""}`);
  // The two budgets (D57), read from jobs: how many jobs a worker died under before the intent, and how many
  // were leased past max_attempts -- possible only because those deaths did not use attempts.
  const budgetRows = (await pool.query<{ attempt: number; max_attempts: number; crashes: number; max_crashes: number }>("SELECT attempt, max_attempts, crashes, max_crashes FROM jobs")).rows;
  const crashBudget = {
    jobsWithCrashes: budgetRows.filter((r) => r.crashes > 0).length,
    totalCrashes: budgetRows.reduce((n, r) => n + r.crashes, 0),
    maxCrashesOnOneJob: budgetRows.reduce((n, r) => Math.max(n, r.crashes), 0),
    jobsLeasedPastMaxAttempts: budgetRows.filter((r) => r.attempt > r.max_attempts).length,
    crashLimit: budgetRows.filter((r) => r.crashes >= r.max_crashes).length,
  };
  log(
    `crash budget (D57): ${crashBudget.totalCrashes} crash(es) on ${crashBudget.jobsWithCrashes} job(s), at most ${crashBudget.maxCrashesOnOneJob} on one job; ` +
      `${crashBudget.jobsLeasedPastMaxAttempts} job(s) leased past max_attempts (crashes used no attempt); ${crashBudget.crashLimit} at the crash cap`,
  );
  // D59: reconciler deaths, counted apart from the job's crashes; a job the pass abandoned fails every family.
  const reconcileRows = (await pool.query<{ id: string; reconcile_crashes: number; abandoned: boolean }>(
    "SELECT id, reconcile_crashes, reconcile_abandoned_at IS NOT NULL AS abandoned FROM jobs WHERE reconcile_crashes > 0 OR reconcile_abandoned_at IS NOT NULL ORDER BY id",
  )).rows;
  const reconcileAbandoned = reconcileRows.filter((r) => r.abandoned).map((r) => r.id);
  log(
    `reconciler deaths (D59): ${reconcileRows.reduce((n, r) => n + r.reconcile_crashes, 0)} on ${reconcileRows.filter((r) => r.reconcile_crashes > 0).length} job(s); ` +
      `${reconcileAbandoned.length} reconcile(s) abandoned by the pass${reconcileAbandoned.length ? ` (${reconcileAbandoned.join(", ")})` : ""}`,
  );
  // Step 14 (D74): every breaker change of the run, and where each breaker ended (the family judge's breaker rules).
  const breakerEventRows = (await pool.query<{ at: Date; capability_id: string; tenant_id: string; from_state: string; to_state: string; reason: string; job_id: string | null; worker_id: string | null }>(
    "SELECT at, capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id FROM breaker_events ORDER BY id",
  )).rows;
  const breakerEvents = breakerEventRows.map((r) => ({
    at: r.at.toISOString(),
    capability: r.capability_id,
    tenant: r.tenant_id,
    from: r.from_state,
    to: r.to_state,
    reason: r.reason,
    jobId: r.job_id,
    workerId: r.worker_id,
  }));
  const breakerFinalStates = Object.fromEntries(
    (await pool.query<{ capability_id: string; tenant_id: string; state: string }>("SELECT capability_id, tenant_id, state FROM breakers ORDER BY capability_id, tenant_id")).rows.map((r) => [
      `${r.capability_id}/${r.tenant_id}`,
      r.state,
    ]),
  );
  const breakerOpens = breakerEvents.filter((e) => e.to === "open").length;
  log(
    `circuit breaker: ${breakerOpens} open(s); events: ${breakerEvents.map((e) => `${e.capability}/${e.tenant} ${e.from}->${e.to}:${e.reason}`).join(", ") || "none"}; ` +
      `final: ${Object.entries(breakerFinalStates).map(([k, s]) => `${k}=${s}`).join(", ") || "no breaker rows"}`,
  );
  log(`attempt outcomes: ${[...attemptOutcomes].sort().map(([k, n]) => `${k} x${n}`).join(", ")}`);
  log(`final job states: ${Object.entries(finals).sort().map(([k, n]) => `${k} x${n}`).join(", ")}`);
  log(`settled: ${jobs.length - notSettled}/${jobs.length}; drain ${Math.round((Date.now() - drainStart) / 1000)} s${drainTimedOut ? " (TIMED OUT)" : ""}`);
  const notTerminal = report.findings.filter((f) => f.verdict === "LOST" || f.verdict === "PENDING");
  if (notTerminal.length > 0) {
    log(`non-terminal jobs tied to the kill or pause that orphaned them:`);
    for (const f of notTerminal) {
      const by = orphanedBy(f.jobId);
      log(`  ${f.jobId} ${f.state} rows=${f.rows}: ${by.length ? by.join("; ") : f.state === "queued" ? "never dequeued (no free tenant slot)" : "not held by a victim after the kill"}`);
    }
  }
  const inspect = await dockerJson<{ Name: string; State: { Status: string; OOMKilled: boolean; ExitCode: number }; RestartCount: number }>([
    "inspect",
    ...[...hostnames.keys()].map(replicaName),
  ]);
  // Step 13c (D70): OOMKilled on every rote-* container of the project, not only the workers.
  const allNames = (await dockerJson<{ Name: string }>(["compose", "ps", "--all", "--format", "json"])).map((r) => r.Name).filter((n) => n.startsWith("rote-"));
  const allInspect = await dockerJson<{ Name: string; State: { Status: string; OOMKilled: boolean } }>(["inspect", ...allNames]);
  const oom = allInspect.filter((c) => c.State.OOMKilled).map((c) => c.Name.replace(/^\//, ""));
  log(`worker containers at the end: ${inspect.map((c) => `${c.Name.replace(/^\//, "")}:${c.State.Status}${c.State.OOMKilled ? ":OOM" : ""}`).join(", ")}`);
  log(`OOMKilled checked on all ${allInspect.length} rote-* containers: ${oom.length ? oom.join(", ") : "none"}`);
  if (oom.length) log(`OOM-killed (not a chaos kill, D9): ${oom.join(", ")}`);
  const peakTotal = totals.reduce<{ at: string | null; totalMiB: number }>((best, t) => (t.totalMiB > best.totalMiB ? t : best), { at: null, totalMiB: 0 });
  const vmMemTotalMiB = await docker(["info", "--format", "{{.MemTotal}}"])
    .then((s) => Math.round(Number(s.trim().split("\n")[0]) / 1024 / 1024))
    .catch(() => null);
  // This run's logs only: Compose reuses the containers between runs (same image), and `compose logs` would
  // otherwise return every earlier run's lines too (their protections and flags counted as this run's).
  const composeLogs = await docker(["compose", "logs", "--no-color", "--timestamps", "--since", started.toISOString()]);
  const logLines = composeLogs.split("\n");
  const count = (re: RegExp) => logLines.filter((l) => re.test(l)).length;
  const workerProtections = {
    heartbeatLeaseLost: count(/heartbeat: lease lost; aborting the job/),
    fencedCommitIntent: count(/FencingError: commit intent refused/),
    completionFencedOut: count(/lease lost; outcome NOT recorded on the job/),
    runAbortedOnLostLease: count(/lease lost; run aborted, outcome NOT recorded/),
    verifyPhaseAborted: count(/verify: lease lost; phase aborted/),
    verifyDecisionFencedOut: count(/verify: lease lost; decision NOT recorded/),
    reconcileDecisionFencedOut: count(/reconcile: lease lost; decision NOT recorded/),
    duplicatesDetected: count(/reconcile: DUPLICATE SUSPECTED/),
    unrecordedCommitsDetected: count(/reconcile: UNRECORDED COMMIT SUSPECTED/),
    reconcileAbandoned: count(/reconcile: ABANDONED/), // D59
  };
  log(`worker protections fired (container logs): ${Object.entries(workerProtections).map(([k, n]) => `${k} x${n}`).join(", ")}`);
  // --stop-telemetry-at: the workers and the API noticed the collector go (rate-limited, D63), and carried on.
  const degradedAfterStop = telemetryStoppedAtHost === null ? null : countLogLinesAfter(composeLogs, /telemetry: degraded/, telemetryStoppedAtHost);
  if (STOP_TELEMETRY_AT_MS !== null) {
    log(
      telemetryStoppedAtMs === null
        ? "telemetry stop: FAILED (see the telemetry-stop-error event)"
        : `telemetry stop: jaeger and prometheus stopped at ${telemetryStoppedAtMs} ms; "telemetry: degraded" lines logged after it: ${degradedAfterStop}`,
    );
  }
  const leaks = Object.entries(FAKE_CREDS)
    .filter(([, v]) => [JSON.stringify(jobs), JSON.stringify(attempts), apiResponses.join("\n"), composeLogs].some((t) => t.includes(v)))
    .map(([k]) => k);
  log(`credential values in jobs/attempts/API responses/container logs: ${leaks.length === 0 ? "none" : leaks.join(", ")}`);
  log("docker stats, peak memory per container:");
  for (const [name, mib] of [...peak].sort()) log(`  ${name}: ${mib.toFixed(1)} MiB`);
  log(
    `docker stats, whole stack (sum over the rote-* containers per sample, D70): peak ${peakTotal.totalMiB.toFixed(1)} MiB at ${peakTotal.at ?? "-"} ` +
      `over ${totals.length} samples; the Docker VM has ${vmMemTotalMiB ?? "?"} MiB`,
  );
  log("");
  // The oracle's report, then the family judge, then ONE final RESULT line.
  for (const line of report.text.split("\n").slice(0, -1)) log(line);
  const oracleBad = Object.fromEntries(Object.entries(report.counts).filter(([v, n]) => v !== "ok" && n > 0));
  // D58: every needs_human / crash_limit job, judged on its own history (src/chaos/attribution.ts): every death
  // matched to a scheduled kill or pause of its worker, and at most 1 ledger row for its memo_key.
  const capped = (await pool.query<{ id: string; memo_key: string; crashes: number }>("SELECT id, memo_key, crashes FROM jobs WHERE state = 'needs_human' AND outcome = 'crash_limit' ORDER BY id")).rows;
  const crashLimitEscalations = capped.map((j) =>
    judgeCrashLimitEscalation({
      jobId: j.id,
      crashes: j.crashes,
      ledgerRows: ledger.filter((r) => r.memo === j.memo_key).length,
      attempts: attempts as AttemptRowForDeaths[],
      phases: verifications as PhaseRowForDeaths[],
      events: parsed as unknown as ChaosEventForDeaths[],
      hostnameOfReplica: hostnames,
    }),
  );
  for (const v of crashLimitEscalations) {
    log(`crash-cap escalation ${v.jobId}: ${v.attributed ? "ATTRIBUTED" : "NOT attributed"}; ${v.crashes} crashes, ${v.ledgerRows} ledger row(s)${v.reasons.length ? `; ${v.reasons.join("; ")}` : ""}`);
    for (const d of v.deaths) {
      log(`  ${d.row} ${d.n} of ${d.holder} (${d.recovery}), held ${d.startedAt} .. ${d.endedAt ?? "open"}: ${d.event ? `${d.event.kind} of ${d.event.container} at ${d.event.tMs === null ? d.event.at : `${(d.event.tMs / 1000).toFixed(1)} s`}` : "NO scheduled kill or pause"}`);
    }
  }
  // The evidence files first, so the credential gate (D67) reads them as written. worker-inspect.json's Config.Env is
  // redacted by an allowlist (it held the fake ROTE_CRED_* values and the database URL since Day 1).
  await writeFile(path.join(OUT, "events.jsonl"), events.join("\n") + "\n");
  const { text: _text, ...reportJson } = report;
  await writeFile(path.join(OUT, "oracle.json"), JSON.stringify(reportJson, null, 2));
  await writeFile(path.join(OUT, "jobs.json"), JSON.stringify(jobs, null, 2));
  await writeFile(path.join(OUT, "attempts.json"), JSON.stringify(attempts, null, 2));
  await writeFile(path.join(OUT, "verifications.json"), JSON.stringify(verifications, null, 2));
  await writeFile(path.join(OUT, "ledger.json"), JSON.stringify({ entries: ledger }, null, 2));
  await writeFile(path.join(OUT, "submitted.json"), JSON.stringify(submitted, null, 2));
  await writeFile(path.join(OUT, "docker-stats.jsonl"), statsLines.join("\n") + "\n");
  if (OBSERVABILITY) {
    await writeFile(path.join(OUT, "memory-totals.jsonl"), totals.map((t) => JSON.stringify(t)).join("\n") + "\n");
    await writeFile(
      path.join(OUT, "orphans.json"),
      JSON.stringify(orphanReport ?? { measured: false, notMeasuredBecause: orphansNotMeasured }, null, 2),
    );
    // The Jaeger traces of the jobs with orphans (none with an unexplained one is a pass), as Jaeger returned them.
    if (Object.keys(orphanTraces).length > 0) await writeFile(path.join(OUT, "orphan-traces.json"), JSON.stringify(orphanTraces, null, 2));
  }
  if (GZIP_LOGS) await writeFile(path.join(OUT, "compose-logs.txt.gz"), gzipSync(composeLogs));
  else await writeFile(path.join(OUT, "compose-logs.txt"), composeLogs);
  await writeFile(path.join(OUT, "worker-inspect.json"), JSON.stringify(inspect.map((c) => redactContainerInspect(c)), null, 2));
  await writeFile(path.join(OUT, "compose-ps-end.txt"), await docker(["compose", "ps", "--all"]));
  const gate = await evidenceCredentialGate(OUT, FAKE_CREDS, GATE_WRITTEN_LAST);
  log(
    `evidence credential gate (D67): ${gate.scanned} file(s) in ${OUT} scanned for the .env.example ROTE_CRED_* values: ${gate.hits.length === 0 ? "none found" : `FOUND in ${describeHits(gate.hits).join("; ")}`}`,
  );
  const problems = judgeFamily(spec, {
    oraclePass: report.pass,
    oracleBad,
    finals,
    notSettled,
    drainTimedOut,
    leaks,
    oom,
    bankControlErrors: parsed.filter((e) => e.kind === "bank-error").length,
    bankControlsApplied,
    requeuedAfterFailure: recoveries.requeuedAfterFailure,
    deferrals: recoveries.deferred + recoveries.reconcile_deferred,
    crashLimitEscalations,
    reconcileAbandoned,
    breakerEvents,
    breakerFinalStates,
  });
  if (gate.hits.length > 0) problems.push(`credential values in the evidence written: ${gate.hits.length} file(s)`);
  // Step 13c (D71): the orphan measurement, and the mid-run stop really stopping something.
  if (orphanReport) problems.push(...orphanReport.problems.map((p) => `orphan measurement: ${p}`));
  if (traceCredentialHits.length > 0) problems.push(`credential values in ${traceCredentialHits.length} Jaeger trace(s)`);
  if (STOP_TELEMETRY_AT_MS !== null && telemetryStoppedAtMs === null) problems.push("--stop-telemetry-at: the stop failed");
  else if (STOP_TELEMETRY_AT_MS !== null && degradedAfterStop === 0) problems.push('--stop-telemetry-at: no "telemetry: degraded" line after the stop, so the collector going away was not observed');
  const accepted = acceptedEscalations(spec, { crashLimitEscalations });
  log("");
  log(`family judge (${family}; src/chaos/families.ts): ${problems.length === 0 ? "every expectation met" : problems.join("; ")}`);
  const pass = problems.length === 0;
  // Never a plain pass with an accepted escalation (the reviewer decision during 10b, decision 3).
  log(
    !pass
      ? `RESULT: FAIL (${problems.join("; ")})`
      : accepted.length > 0
        ? `RESULT: PASS WITH ${accepted.length} ESCALATION(S) BY CRASH CAP (ATTRIBUTED): ${accepted.map(describeAttributed).join("; ")}`
        : "RESULT: PASS",
  );

  const firstEnqueue = jobs.length ? Math.min(...jobs.map((j) => j.created_at.getTime())) : t0;
  const summary: SeedSummary = {
    version: 1,
    completed: true,
    seed,
    family,
    jobs: JOBS,
    workers: config.workers,
    durationMs: config.durationMs,
    pauseMs: config.pauseMs,
    drainTimeoutMs: DRAIN_TIMEOUT_MS,
    commit,
    startedAt: started.toISOString(),
    wallMs: Date.now() - started.getTime(),
    workMs: drainTimedOut ? null : lastSettledAt - firstEnqueue,
    drainMs: Date.now() - drainStart,
    drainTimedOut,
    kills: executedKills,
    restarts,
    actionErrors,
    pause: schedule.pause,
    bank: schedule.bank,
    bankControlsApplied,
    oracle: { pass: report.pass, counts: report.counts, ledgerRows: report.ledgerRows },
    finals,
    needsHuman: needsHuman.map((j) => ({ id: j.id, outcome: j.outcome })),
    failed: failed.map((j) => ({ id: j.id, outcome: j.outcome, attempts: attemptsOf(j.id) })),
    notSettled,
    recoveries,
    crashBudget,
    escalatedByCrashCapAttributed: accepted.map((v) => ({
      jobId: v.jobId,
      crashes: v.crashes,
      ledgerRows: v.ledgerRows,
      deaths: v.deaths.map((d) => ({ row: d.row, n: d.n, holder: d.holder, recovery: d.recovery, event: d.event })),
    })),
    reconcileAbandoned,
    breaker: { opens: breakerOpens, events: breakerEvents, final: breakerFinalStates },
    ...(OBSERVABILITY
      ? {
          observability: {
            up: true,
            stoppedAtMs: telemetryStoppedAtMs,
            orphans: orphanReport
              ? {
                  measured: true,
                  count: orphanReport.count,
                  explained: orphanReport.explained,
                  unexplained: orphanReport.unexplained,
                  jobs: orphanReport.orphanJobs,
                  tracesMissing: orphanReport.tracesMissing,
                  rootsMissing: orphanReport.rootsMissing,
                }
              : { measured: false, notMeasuredBecause: orphansNotMeasured ?? undefined, count: 0, explained: 0, unexplained: 0, jobs: [], tracesMissing: [], rootsMissing: [] },
            memory: { peakTotalMiB: Math.round(peakTotal.totalMiB * 10) / 10, peakTotalAt: peakTotal.at, vmMemTotalMiB, samples: totals.length },
            degradedAfterStop,
          },
        }
      : {}),
    workerProtections,
    leaks,
    oom,
    problems,
    pass,
  };

  await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  await pool.end();
  if (pausedReplica !== null) await docker(["unpause", replicaName(pausedReplica)]).catch(() => undefined);
  if (!KEEP_UP) await docker(["compose", "stop", ...STOP_AT_END]);
  // Last: chaos-seeds.ts treats a folder with summary.json as finished.
  await writeFile(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
  // The two files written after the gate, checked the same way (they hold only this script's own lines).
  const late = await scanFilesForCredentials([...GATE_WRITTEN_LAST].map((f) => path.join(OUT, f)), await envExampleCredentials());
  if (late.length > 0) {
    lines.push(`evidence credential gate (D67): FOUND in ${describeHits(late).join("; ")}`, "RESULT: FAIL (credential values in the evidence written)");
    await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  }
  // 3: passed its family judge with an attributed escalation by the crash cap (D58), not a plain pass.
  if (!pass || late.length > 0) process.exitCode = 1;
  else if (accepted.length > 0) process.exitCode = 3;
}

main().catch(async (err) => {
  log(`ERROR: ${(err as Error).stack ?? String(err)}`);
  log("RESULT: FAIL (the run did not complete)");
  await mkdir(OUT, { recursive: true });
  await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  await writeFile(path.join(OUT, "events.jsonl"), events.join("\n") + "\n").catch(() => undefined);
  await bankControl("errors/off").catch(() => undefined);
  await bankControl("latency/0").catch(() => undefined);
  for (let i = 1; i <= config.workers; i += 1) await docker(["unpause", replicaName(i)]).catch(() => undefined);
  if (!KEEP_UP) await docker(["compose", "stop", ...STOP_AT_END]).catch(() => undefined);
  await writeFile(path.join(OUT, "summary.json"), JSON.stringify(incompleteSummary((err as Error).message.split("\n")[0] ?? String(err), commit), null, 2));
  process.exitCode = 1;
});

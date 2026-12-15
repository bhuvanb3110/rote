// The circuit breaker demo (docs/history/plans/step-14.md section 7; D74, D75): break ONE tenant's transfer UI mid-run and
// show that its breaker stops the damage after a few attempts while the other tenants keep running.
//
//   npm run breaker-demo -- --mode hard|drift [--no-breaker] [--break-at 20s] [--break-for 90s] [--screenshot]
//                           [--drain-timeout 10m] [--out <dir>] [--keep-up]
//
//   1. The Compose fleet with 4 workers (and, with --screenshot, Prometheus, Grafana and Jaeger, emptied first);
//      queue tables, breakers and the bank's ledger reset; every bank knob off.
//   2. 200 `transfer` and 40 `member-lookup` jobs enqueued through the API, interleaved across the three tenants.
//   3. At t0 + --break-at, `/control/ui-break/<mode>?tenant=tenant-b`: `hard` renames the Transfer button (replay
//      fails before Submit), `drift` serves tenant-c's hostile markup (transfers succeed at confidence 0.5).
//      With the breaker, the break stays on until ONE probe of (transfer, tenant-b) has failed, then goes off; with
//      --no-breaker (ROTE_BREAKER=off, the counterfactual) it stays on for --break-for.
//   4. Every second: the active jobs per tenant and every breaker row (database clock). With --screenshot, the
//      Grafana dashboard is captured once the probe has failed (the breaker open again), Prometheus given a scrape.
//   5. Drain until every job is settled, then the ledger oracle on the transfer jobs (member-lookup moves no money:
//      any ledger row of its making is an ORPHAN), then the pure judge (src/chaos/breakerJudge.ts).
//   6. Evidence in --out (default evidence/runs/breaker-demo/<mode>[-no-breaker], git-ignored: D93); the credential gate; exit 1 on
//      FAIL. The stack is stopped at the end (8 GB laptop) unless --keep-up.
import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { judgeBreakerDemo, type DemoAttempt, type DemoBreakerEvent, type DemoJob } from "../src/chaos/breakerJudge.js";
import { breakerConfigFromEnv, DEFAULT_BREAKER_CONFIG } from "../src/fleet/breaker.js";
import { defaultRunDir } from "../src/evidence/runs.js";
import { jobSettled } from "../src/fleet/stateMachine.js";
import { checkLedger, fetchLedger, readJobs } from "../src/oracle/index.js";
import { ACTIVE_STATES, createPool, databaseUrlFromEnv, redactDatabaseUrl } from "../src/queue/index.js";
import { argFlag, argValue, createDocker, dockerEnv, FAKE_CREDS, http, parseDuration } from "./lib/compose.js";
import { describeHits, envExampleCredentials, evidenceCredentialGate, scanFilesForCredentials } from "./lib/evidenceRedaction.js";
import { gitCommitStamp } from "./lib/git.js";

const API = "http://127.0.0.1:8080";
const BANK = "http://127.0.0.1:4100";
const GRAFANA = "http://127.0.0.1:3000";
const PROMETHEUS = "http://127.0.0.1:9090";
const JAEGER = "http://127.0.0.1:16686";
const TENANTS = ["tenant-a", "tenant-b", "tenant-c"] as const;
const TARGET = { capability: "transfer", tenant: "tenant-b" } as const;
const CONTROLS = [
  { capability: "transfer", tenant: "tenant-a" },
  { capability: "transfer", tenant: "tenant-c" },
  { capability: "member-lookup", tenant: "tenant-b" },
];
const WORKERS = 4;
const TRANSFERS = 200;
const LOOKUPS = 40;
const VIEWPORT = { width: 1600, height: 1900 };
const GATE_WRITTEN_LAST: ReadonlySet<string> = new Set(["check.txt", "summary.json"]);

const MODE = argValue("mode");
if (MODE !== "hard" && MODE !== "drift") throw new Error("--mode hard|drift is required");
const NO_BREAKER = argFlag("no-breaker");
const SCREENSHOT = argFlag("screenshot");
if (SCREENSHOT && NO_BREAKER) throw new Error("--screenshot is for the breaker run (there is no breaker to show with --no-breaker)");
const BREAK_AT_MS = parseDuration(argValue("break-at") ?? "20s");
const BREAK_FOR_MS = parseDuration(argValue("break-for") ?? "90s");
/** With the breaker: if no probe has failed by then, the break goes off anyway (and the judge says why). */
const PROBE_WAIT_MS = 6 * 60_000;
const DRAIN_TIMEOUT_MS = parseDuration(argValue("drain-timeout") ?? "10m");
const KEEP_UP = argFlag("keep-up");
const OUT = argValue("out") ?? defaultRunDir("breaker-demo", `${MODE}${NO_BREAKER ? "-no-breaker" : ""}`);
const OBSERVABILITY = ["jaeger", "prometheus", "grafana"];
const STOP_AT_END = ["worker", "api", "bank", ...(SCREENSHOT ? OBSERVABILITY : [])];

const env = { ...dockerEnv(WORKERS), ROTE_BREAKER: NO_BREAKER ? "off" : "on" };
const breakerConfig = breakerConfigFromEnv(env) ?? DEFAULT_BREAKER_CONFIG;
const { docker, waitHealthy } = createDocker(env);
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not answer 200 within ${timeoutMs} ms`);
    await sleep(1000);
  }
}

async function bankControl(control: string): Promise<string> {
  const res = await fetch(`${BANK}/control/${control}`);
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`GET /control/${control} -> HTTP ${res.status}: ${text}`);
  return text;
}

async function promValue(query: string): Promise<number | null> {
  const res = await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(query)}`);
  const body = (await res.json()) as { status: string; data?: { result?: Array<{ value: [number, string] }> } };
  if (body.status !== "success") throw new Error(`PromQL failed: ${query}`);
  const v = body.data?.result?.[0]?.value?.[1];
  return v === undefined ? null : Number(v);
}

/** The jobs to enqueue, interleaved: the transfers round-robin over the tenants, a lookup after every 5th. */
function demoPlan(): Array<{ capability: "transfer" | "member-lookup"; tenant: string }> {
  const plan: Array<{ capability: "transfer" | "member-lookup"; tenant: string }> = [];
  let lookups = 0;
  for (let i = 0; i < TRANSFERS; i += 1) {
    plan.push({ capability: "transfer", tenant: TENANTS[i % TENANTS.length]! });
    if ((i + 1) % (TRANSFERS / LOOKUPS) === 0) {
      plan.push({ capability: "member-lookup", tenant: TENANTS[lookups % TENANTS.length]! });
      lookups += 1;
    }
  }
  return plan;
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const started = new Date();
  const commit = await gitCommitStamp();
  log(`Breaker demo, mode ${MODE}${NO_BREAKER ? ", NO BREAKER (the counterfactual)" : ""}, started ${started.toISOString()} (code ${commit})`);
  log(
    `breaker: ${NO_BREAKER ? "off (ROTE_BREAKER=off)" : `K=${breakerConfig.failures} consecutive failures, cooldown ${breakerConfig.cooldownSeconds} s, window ${breakerConfig.window}, ` + `minSamples ${breakerConfig.minSamples}, threshold ${breakerConfig.confidenceThreshold}`}`,
  );
  log(
    `plan: ${WORKERS} workers; ${TRANSFERS} transfer + ${LOOKUPS} member-lookup jobs over ${TENANTS.join(", ")}; ui-break ${MODE} on ${TARGET.tenant} at t0 + ${BREAK_AT_MS / 1000} s, ` +
      (NO_BREAKER ? `off ${BREAK_FOR_MS / 1000} s later` : "off once one probe has failed"),
  );

  // 1. The stack.
  await docker(["compose", "up", "-d", "--build", "postgres", "bank", "api"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1 }, 180_000);
  if (SCREENSHOT) {
    // Emptied, not restarted: the Prometheus image's anonymous volume would carry an earlier run's samples (D72).
    await docker(["compose", "--profile", "observability", "rm", "--stop", "--force", "--volumes", ...OBSERVABILITY]);
    await docker(["compose", "--profile", "observability", "up", "-d", ...OBSERVABILITY]);
    await Promise.all([waitOk(`${GRAFANA}/api/health`, 180_000), waitOk(`${PROMETHEUS}/-/ready`, 180_000), waitOk(`${JAEGER}/`, 180_000)]);
    log("observability: Jaeger, Prometheus and Grafana up, emptied first");
  }
  const dbUrl = databaseUrlFromEnv();
  const pool = createPool({ connectionString: dbUrl, max: 4 });
  log(`database: ${redactDatabaseUrl(dbUrl)}`);
  const dbNow = async () => (await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now.getTime();
  await pool.query("TRUNCATE jobs, job_attempts, job_verifications, breakers, breaker_events RESTART IDENTITY CASCADE");
  const reset = await fetch(`${BANK}/control/ledger/reset`);
  if (!reset.ok) throw new Error(`ledger reset -> HTTP ${reset.status}`);
  const knobs = [await bankControl("errors/off"), await bankControl("latency/0"), await bankControl("history-lag/0"), await bankControl("ui-break/off")];
  log(`reset: queue tables and breakers truncated; bank ledger rows: ${(await fetchLedger(BANK)).length}; bank knobs: ${knobs.join(", ")}`);
  await docker(["compose", "up", "-d", "--no-deps", "--scale", `worker=${WORKERS}`, "worker"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1, worker: WORKERS }, 180_000);
  const maxConcurrent = Object.fromEntries((await pool.query<{ id: string; max_concurrent: number }>("SELECT id, max_concurrent FROM tenants")).rows.map((r) => [r.id, r.max_concurrent]));
  log(`tenants' max_concurrent: ${JSON.stringify(maxConcurrent)}`);

  // 4. The 1 s sampler (database clock): active per tenant, and every breaker.
  let sampling = true;
  const samples: Array<{ at: number; active: Record<string, number>; breakers: Array<Record<string, unknown>> }> = [];
  const sampler = (async () => {
    while (sampling) {
      try {
        const { rows } = await pool.query<{ at: Date; active: Record<string, number> | null; breakers: Array<Record<string, unknown>> | null }>(
          `SELECT clock_timestamp() AS at,
                  (SELECT json_object_agg(tenant_id, n) FROM (SELECT tenant_id, count(*)::int AS n FROM jobs WHERE state = ANY($1) GROUP BY tenant_id) x) AS active,
                  (SELECT json_agg(json_build_object('capability', capability_id, 'tenant', tenant_id, 'state', state,
                                                     'consecutive_failures', consecutive_failures, 'opened_count', opened_count)
                                   ORDER BY capability_id, tenant_id) FROM breakers) AS breakers`,
          [ACTIVE_STATES],
        );
        samples.push({ at: rows[0]!.at.getTime(), active: rows[0]!.active ?? {}, breakers: rows[0]!.breakers ?? [] });
      } catch (err) {
        event({ kind: "sample-error", error: (err as Error).message.split("\n")[0] });
      }
      await sleep(1000);
    }
  })();

  // 2. Enqueue.
  t0 = Date.now();
  event({ kind: "clock-start" });
  const plan = demoPlan();
  const submitted: Array<{ key: string; capability: string; tenant: string; jobId?: string; status: number }> = [];
  for (const [i, p] of plan.entries()) {
    const key = `breaker-demo-${started.getTime()}-${String(i).padStart(3, "0")}`;
    const params = p.capability === "transfer" ? { memberId: "10001", toMemberId: "10002", amount: "1.00" } : { memberId: "10001" };
    const res = await http("POST", `${API}/capabilities/${p.capability}/invoke?mode=async`, { tenant: p.tenant, params }, key);
    submitted.push({ key, capability: p.capability, tenant: p.tenant, jobId: res.json?.jobId, status: res.status });
  }
  const created = submitted.filter((s) => s.status === 201).length;
  event({ kind: "enqueue-done", created, of: plan.length });
  log(`enqueued: ${created}/${plan.length} x 201`);
  if (created !== plan.length) throw new Error(`only ${created} of ${plan.length} jobs were created: ${JSON.stringify(submitted.filter((s) => s.status !== 201).slice(0, 3))}`);

  // 3. The break.
  const wait = t0 + BREAK_AT_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const onAnswer = await bankControl(`ui-break/${MODE}?tenant=${TARGET.tenant}`);
  const breakOnAt = await dbNow();
  event({ kind: "break-on", answer: onAnswer });
  let failedProbe: { at: Date; reason: string } | null = null;
  if (NO_BREAKER) await sleep(BREAK_FOR_MS);
  else {
    const deadline = Date.now() + PROBE_WAIT_MS;
    while (!failedProbe && Date.now() < deadline) {
      await sleep(1000);
      failedProbe =
        (
          await pool.query<{ at: Date; reason: string }>(
            "SELECT at, reason FROM breaker_events WHERE capability_id = $1 AND tenant_id = $2 AND from_state = 'half_open' AND to_state = 'open' ORDER BY id LIMIT 1",
            [TARGET.capability, TARGET.tenant],
          )
        ).rows[0] ?? null;
    }
    if (!failedProbe) event({ kind: "no-failed-probe", waitedMs: PROBE_WAIT_MS });
  }
  const offAnswer = await bankControl("ui-break/off");
  const breakOffAt = await dbNow();
  event({ kind: "break-off", answer: offAnswer, afterFailedProbe: failedProbe ? { at: failedProbe.at.toISOString(), reason: failedProbe.reason } : null });
  log(`break: on at ${new Date(breakOnAt).toISOString()}, off at ${new Date(breakOffAt).toISOString()} (${((breakOffAt - breakOnAt) / 1000).toFixed(1)} s)${failedProbe ? `, after a probe ${failedProbe.reason}` : ""}`);

  // The dashboard, while the breaker is open again after its failed probe.
  let screenshot: Record<string, unknown> | null = null;
  if (SCREENSHOT && failedProbe) {
    await sleep(15_000); // a Prometheus scrape (5 s) and the API's gauge read after the reopen
    const state = await promValue(`max(rote_breaker_state{capability="${TARGET.capability}",tenant="${TARGET.tenant}"})`);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: VIEWPORT });
      const url = `${GRAFANA}/d/rote-fleet?from=${t0 - 60_000}&to=now&kiosk`;
      await page.goto(url, { waitUntil: "networkidle" });
      const deadline = Date.now() + 60_000;
      for (;;) {
        const headers = await page.locator('[data-testid^="data-testid Panel header"]').count();
        const loading = await page.locator('[aria-label="Panel loading bar"], [data-testid="Panel loading bar"]').count();
        if (headers >= 16 && loading === 0) break;
        if (Date.now() > deadline) throw new Error(`dashboard not loaded: ${headers} panel headers, ${loading} loading`);
        await sleep(500);
      }
      await sleep(5000);
      const text = await page.locator("body").innerText();
      const credentials = { ...(await envExampleCredentials()), ...FAKE_CREDS };
      const hits = Object.entries(credentials).filter(([, v]) => v && text.includes(v)).map(([k]) => k);
      if (hits.length > 0) throw new Error(`credential values on the dashboard page (${hits.join(", ")}): not saved`);
      await page.screenshot({ path: path.join(OUT, "dashboard-breaker-open.png") });
      const breakerNow = (await pool.query("SELECT state, consecutive_failures, opened_count FROM breakers WHERE capability_id = $1 AND tenant_id = $2", [TARGET.capability, TARGET.tenant])).rows[0];
      screenshot = { file: "dashboard-breaker-open.png", url, at: new Date().toISOString(), promBreakerState: state, breakerRow: breakerNow, pageTextCredentialGate: "none" };
      log(`dashboard screenshot: rote_breaker_state{transfer, tenant-b} = ${state} (2 = open); the row: ${JSON.stringify(breakerNow)}; page text credential gate: none`);
    } finally {
      await browser.close();
    }
  }

  // 5. Drain until settled.
  const drainStart = Date.now();
  let drainTimedOut = false;
  for (;;) {
    const { rows } = await pool.query<{ state: string; reconcile_after: Date | null; reconciled_at: Date | null; reconcile_abandoned_at: Date | null }>(
      "SELECT state, reconcile_after, reconciled_at, reconcile_abandoned_at FROM jobs",
    );
    if (rows.every((r) => jobSettled(r))) break;
    if (Date.now() - drainStart > DRAIN_TIMEOUT_MS) {
      drainTimedOut = true;
      break;
    }
    await sleep(2000);
  }
  event({ kind: "drain-done", timedOut: drainTimedOut, ms: Date.now() - drainStart });
  sampling = false;
  await sampler;

  // The rows.
  const jobs = await readJobs(pool);
  const attemptRows = (
    await pool.query<{ job_id: string; attempt: number; fencing_token: number; worker_id: string; started_at: Date; ended_at: Date | null; outcome: string | null; error: string | null; capability_id: string; tenant_id: string }>(
      `SELECT a.job_id, a.attempt, a.fencing_token, a.worker_id, a.started_at, a.ended_at, a.outcome, a.error, j.capability_id, j.tenant_id
       FROM job_attempts a JOIN jobs j ON j.id = a.job_id ORDER BY a.started_at, a.id`,
    )
  ).rows;
  const eventRows = (
    await pool.query<{ at: Date; capability_id: string; tenant_id: string; from_state: string; to_state: string; reason: string; job_id: string | null; worker_id: string | null; consecutive_failures: number; rolling_confidence: number | null }>(
      "SELECT at, capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id, consecutive_failures, rolling_confidence FROM breaker_events ORDER BY id",
    )
  ).rows;
  const finalStates = Object.fromEntries(
    (await pool.query<{ capability_id: string; tenant_id: string; state: string }>("SELECT capability_id, tenant_id, state FROM breakers")).rows.map((r) => [`${r.capability_id}/${r.tenant_id}`, r.state]),
  );
  const ledger = await fetchLedger(BANK);
  await bankControl("ui-break/off").catch(() => undefined);
  const transferJobs = jobs.filter((j) => j.capability_id === "transfer");
  const report = checkLedger({ jobs: transferJobs, ledger, drainTimedOut });

  const attempts: DemoAttempt[] = attemptRows.map((a) => ({
    jobId: a.job_id,
    capability: a.capability_id,
    tenant: a.tenant_id,
    startedAt: a.started_at.getTime(),
    endedAt: a.ended_at?.getTime() ?? null,
    outcome: a.outcome,
  }));
  const breakerEvents: DemoBreakerEvent[] = eventRows.map((e) => ({ at: e.at.getTime(), capability: e.capability_id, tenant: e.tenant_id, from: e.from_state, to: e.to_state, reason: e.reason, jobId: e.job_id }));
  const demoJobs: DemoJob[] = jobs.map((j) => ({ id: j.id, capability: j.capability_id, tenant: j.tenant_id, state: j.state, outcome: j.outcome, settled: jobSettled(j) }));
  const verdict = judgeBreakerDemo({
    target: TARGET,
    controls: CONTROLS,
    failures: breakerConfig.failures,
    maxConcurrent,
    breakOffAt,
    attempts,
    events: breakerEvents,
    finalStates,
    jobs: demoJobs,
    samples,
    oracle: { pass: report.pass, bad: Object.fromEntries(Object.entries(report.counts).filter(([v, n]) => v !== "ok" && n > 0)) },
    counterfactual: NO_BREAKER,
  });

  // The report.
  log("");
  log(`breaker events (${eventRows.length}):`);
  for (const e of eventRows) {
    log(
      `  +${((e.at.getTime() - breakOnAt) / 1000).toFixed(1).padStart(6)} s after the break  ${e.capability_id}/${e.tenant_id} ${e.from_state} -> ${e.to_state} (${e.reason})` +
        ` failures=${e.consecutive_failures} rolling=${e.rolling_confidence === null ? "-" : e.rolling_confidence.toFixed(3)}${e.job_id ? ` job ${e.job_id}` : ""}`,
    );
  }
  log(`final breaker states: ${Object.entries(finalStates).sort().map(([k, s]) => `${k}=${s}`).join(", ") || "no breaker rows"}`);
  const finals: Record<string, number> = {};
  for (const j of jobs) {
    const k = `${j.capability_id} ${j.tenant_id} ${j.state}${j.outcome ? `/${j.outcome}` : ""}`;
    finals[k] = (finals[k] ?? 0) + 1;
  }
  log(`final job states: ${Object.entries(finals).sort().map(([k, n]) => `${k} x${n}`).join(", ")}`);
  const outcomes: Record<string, number> = {};
  for (const a of attemptRows) {
    const k = `${a.capability_id} ${a.tenant_id} ${a.outcome ?? "(open)"}`;
    outcomes[k] = (outcomes[k] ?? 0) + 1;
  }
  log(`attempt outcomes: ${Object.entries(outcomes).sort().map(([k, n]) => `${k} x${n}`).join(", ")}`);
  log(`samples: ${samples.length} (1 s, database clock); drain ${Math.round((Date.now() - drainStart) / 1000)} s${drainTimedOut ? " (TIMED OUT)" : ""}`);
  log("");
  for (const line of report.text.split("\n").slice(0, -1)) log(line);
  log("");
  log(`judge (src/chaos/breakerJudge.ts)${NO_BREAKER ? ", the counterfactual: items 5 and 7 judged, 1-4 and 6 recorded" : ""}:`);
  for (const i of verdict.items) log(`  ${i.item}. ${i.judged ? (i.pass ? "PASS" : "FAIL") : "recorded"}  ${i.name}: ${i.detail}`);
  log(
    `numbers: ${verdict.numbers.failedTargetAttemptsBeforeOpen ?? "-"} failed ${TARGET.capability}/${TARGET.tenant} attempt(s) before the first open; ` +
      `${verdict.numbers.failedTargetAttempts} in all; ${verdict.numbers.failedJobs} failed and ${verdict.numbers.needsHumanJobs} needs_human transfer job(s); ${verdict.numbers.opens} open(s)`,
  );

  // 6. Evidence, the gate, the result.
  await writeFile(path.join(OUT, "events.jsonl"), events.join("\n") + "\n");
  await writeFile(path.join(OUT, "jobs.json"), JSON.stringify(jobs, null, 2));
  await writeFile(path.join(OUT, "attempts.json"), JSON.stringify(attemptRows, null, 2));
  await writeFile(path.join(OUT, "breaker-events.json"), JSON.stringify(eventRows, null, 2));
  await writeFile(path.join(OUT, "samples.jsonl"), samples.map((s) => JSON.stringify({ ...s, at: new Date(s.at).toISOString() })).join("\n") + "\n");
  await writeFile(path.join(OUT, "ledger.json"), JSON.stringify({ entries: ledger }, null, 2));
  const { text: _text, ...reportJson } = report;
  await writeFile(path.join(OUT, "oracle.json"), JSON.stringify(reportJson, null, 2));
  await writeFile(path.join(OUT, "submitted.json"), JSON.stringify(submitted, null, 2));
  if (screenshot) await writeFile(path.join(OUT, "screenshot.json"), JSON.stringify(screenshot, null, 2));
  const gate = await evidenceCredentialGate(OUT, FAKE_CREDS, GATE_WRITTEN_LAST);
  log(`evidence credential gate (D67): ${gate.scanned} file(s) in ${OUT} scanned: ${gate.hits.length === 0 ? "none found" : `FOUND in ${describeHits(gate.hits).join("; ")}`}`);
  const problems = verdict.items.filter((i) => i.judged && !i.pass).map((i) => `item ${i.item} (${i.name}): ${i.detail}`);
  if (gate.hits.length > 0) problems.push(`credential values in the evidence written: ${gate.hits.length} file(s)`);
  if (SCREENSHOT && !screenshot) problems.push("--screenshot: no screenshot was taken (no probe failed)");
  const pass = problems.length === 0;
  log(pass ? "RESULT: PASS" : `RESULT: FAIL (${problems.join("; ")})`);

  const summary = {
    version: 1,
    mode: MODE,
    breaker: NO_BREAKER ? "off" : breakerConfig,
    commit,
    startedAt: started.toISOString(),
    wallMs: Date.now() - started.getTime(),
    workers: WORKERS,
    jobs: { transfer: TRANSFERS, memberLookup: LOOKUPS },
    target: TARGET,
    breakOn: new Date(breakOnAt).toISOString(),
    breakOff: new Date(breakOffAt).toISOString(),
    breakSeconds: Math.round((breakOffAt - breakOnAt) / 100) / 10,
    drainTimedOut,
    oracle: { pass: report.pass, counts: report.counts, ledgerRows: report.ledgerRows },
    items: verdict.items,
    numbers: verdict.numbers,
    finalBreakerStates: finalStates,
    screenshot,
    problems,
    pass,
  };
  await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  await writeFile(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
  const late = await scanFilesForCredentials([...GATE_WRITTEN_LAST].map((f) => path.join(OUT, f)), await envExampleCredentials());
  if (late.length > 0) {
    lines.push(`evidence credential gate (D67): FOUND in ${describeHits(late).join("; ")}`, "RESULT: FAIL (credential values in the evidence written)");
    await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  }
  await pool.end();
  if (!KEEP_UP) await docker(["compose", "stop", ...STOP_AT_END]);
  if (!pass || late.length > 0) process.exitCode = 1;
}

main().catch(async (err) => {
  log(`ERROR: ${(err as Error).stack ?? String(err)}`);
  log("RESULT: FAIL (the run did not complete)");
  await mkdir(OUT, { recursive: true });
  await writeFile(path.join(OUT, "check.txt"), lines.join("\n") + "\n");
  await writeFile(path.join(OUT, "events.jsonl"), events.join("\n") + "\n").catch(() => undefined);
  await bankControl("ui-break/off").catch(() => undefined);
  if (!KEEP_UP) await docker(["compose", "stop", ...STOP_AT_END]).catch(() => undefined);
  process.exitCode = 1;
});

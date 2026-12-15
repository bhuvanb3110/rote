// The two proof screenshots of Step 13c (docs/history/plans/step-13c.md section 5, D72), made from a canonical chaos run:
//
//   npm run observability-proof -- [--seed <n>] [--out <dir>] [--dashboard-min-kills 4] [--dashboard-min-recoveries 3]
//                                     [--dashboard-min-verify 1] [--accept-partial-trace] [--jobs <n>] [--duration <d>]
//   (default --out evidence/runs/observability-proof/seed-<n>, git-ignored: D93; the README's pictures:
//   evidence/proof/observability/)
//
//   1. Jaeger, Prometheus and Grafana removed with their anonymous volumes and brought up empty (checked); the chaos run
//      (`scripts/chaos.ts --observability --keep-up`) as a child, with --jobs and --duration passed through when given
//      (chaos.ts's defaults otherwise: 100 jobs, 150 s). A trace candidate needs a kill between a job's commit intent and
//      its completion, a second or two per job; scaling both together gives a run more such kills (D91).
//   2. DURING the run: Prometheus is polled until the fleet has been at 4 workers and then dipped below (a kill showed)
//      AND, since Step 17 (D91), at least --dashboard-min-kills kills, --dashboard-min-recoveries recovered crashes and
//      --dashboard-min-verify verify decisions happened (4, 3 and 1 by default: several kills on the picture, not the
//      first one). Kills are counted from the chaos child's own `kill` event lines as it prints them (exact). Recovered
//      crashes are rote_worker_crashes_total (counted by the worker that recovered a dead worker's job: the "Crash
//      budget in use" panel); verify decisions are rote_recoveries_total (already_done / resubmitted / escalated only:
//      the "Recoveries by result and kind" panel, a few per run). Both come from Prometheus as the larger of two lower
//      bounds: a restarted worker's counter series first appears already at 1, which `increase()` cannot see, and a
//      container's series resets when its process is killed, which `max_over_time` cannot see. (Attempt 1 used
//      `increase()` alone; attempt 2 asked rote_recoveries_total for 3, which one run barely supplies: neither took
//      the picture, evidence/history/step-17/.) Then the Grafana
//      dashboard is screenshotted (dashboard-during-chaos.png), and the query answers acted on are saved beside it
//      (dashboard-queries.json): the dip and the counts are numbers, not a reading of the picture. If the conditions
//      never hold before the run ends, the script fails.
//   3. AFTER the run (it must PASS): the trace's job is picked from the run's own rows and Jaeger's traces
//      (scripts/lib/proofPick.ts): worker A killed after Submit, worker B's T6.4 verify found it already_done, the job
//      finished without resubmitting, 1 ledger row, and a trace with no orphan span. Jaeger's trace page is
//      screenshotted (trace-recovered-job.png) with the recovered attempt and the verify opened; pick.json says why
//      every near candidate was or was not picked. No qualifying job: a non-zero exit (rerun with a new drawn seed).
//      Since Step 17 (13c reviewer decision 6, D91) the pick PREFERS a trace showing worker A's commit.intent and its
//      Submit step, and REQUIRES the commit.intent (written just before the Submit click), else a non-zero exit unless
//      --accept-partial-trace. The Submit's own span is rarely there: it ends only when the confirmation page shows,
//      then step-12 (median 139 ms) and the completion follow, so a kill late enough for the 500 ms batch to have
//      exported the Submit is almost always after the job completed, and then the job is no candidate. Attempts 3-11
//      (evidence/history/step-17/): 0 of 4 candidates showed the Submit; 2 showed the intent.
//   4. The credential gate on everything written: each page's text before its screenshot, each PNG's text chunks,
//      screenshots.json's alt text, then every file under --out.
//   5. The whole stack is stopped (the 8 GB laptop).
import "dotenv/config";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { drawSeed } from "../src/chaos/schedule.js";
import { defaultRunDir } from "../src/evidence/runs.js";
import { argValue, createDocker, dockerEnv, FAKE_CREDS } from "./lib/compose.js";
import { describeHits, envExampleCredentials, evidenceCredentialGate } from "./lib/evidenceRedaction.js";
import { fetchJaegerTrace, type JaegerSpan } from "./lib/jaeger.js";
import { pngTextChunks } from "./lib/pngText.js";
import { fullStoryShown, judgeTrace, rankPicks, rowCandidates, type PickAttempt, type PickEvent, type PickJob, type PickPhase, type RowCandidate, type TraceJudgement } from "./lib/proofPick.js";

const GRAFANA = "http://127.0.0.1:3000";
const PROMETHEUS = "http://127.0.0.1:9090";
const JAEGER = "http://127.0.0.1:16686";
const WORKERS = 4;
const VIEWPORT = { width: 1600, height: 1160 };
/** A job's trace is ~20-40 rows plus two opened details: 2400 px renders all of them. */
const TRACE_VIEWPORT = { width: 1600, height: 2400 };

const seed = argValue("seed") !== undefined ? Number(argValue("seed")) : drawSeed();
if (!Number.isInteger(seed) || seed < 0) throw new Error("--seed must be a non-negative integer");
const OUT = argValue("out") ?? defaultRunDir("observability-proof", `seed-${seed}`);
const MIN_KILLS = Number(argValue("dashboard-min-kills") ?? 4);
const MIN_RECOVERIES = Number(argValue("dashboard-min-recoveries") ?? 3);
const MIN_VERIFY = Number(argValue("dashboard-min-verify") ?? 1);
if (!(MIN_KILLS >= 1) || !(MIN_RECOVERIES >= 1) || !(MIN_VERIFY >= 1)) {
  throw new Error("--dashboard-min-kills, --dashboard-min-recoveries and --dashboard-min-verify must be at least 1");
}
const ACCEPT_PARTIAL_TRACE = process.argv.includes("--accept-partial-trace");
const CHAOS_OUT = path.join(OUT, "chaos");

const { docker } = createDocker(dockerEnv(WORKERS));
const lines: string[] = [];
function log(line: string): void {
  console.log(line);
  lines.push(line);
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

/** One instant PromQL value (the first series), or null when the result is empty. */
async function promValue(query: string): Promise<number | null> {
  const res = await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(query)}`);
  const body = (await res.json()) as { status: string; data?: { result?: Array<{ value: [number, string] }> } };
  if (body.status !== "success") throw new Error(`PromQL failed: ${query}`);
  const v = body.data?.result?.[0]?.value?.[1];
  return v === undefined ? null : Number(v);
}

async function promRange(query: string, fromS: number, toS: number): Promise<unknown> {
  const res = await fetch(`${PROMETHEUS}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${fromS}&end=${toS}&step=5`);
  return res.json();
}

/** The page's visible text must hold no credential value (checked before each screenshot is saved). */
async function pageTextGate(page: Page, what: string, credentials: Record<string, string>): Promise<void> {
  const text = await page.locator("body").innerText();
  const hits = Object.entries(credentials).filter(([, v]) => v && text.includes(v)).map(([k]) => k);
  if (hits.length > 0) throw new Error(`credential values on the ${what} page (${hits.join(", ")}): not saved`);
  log(`credential gate, ${what} page text (${text.length} chars): none`);
}

/** Every dashboard panel loaded: 13 panel headers, no loading bar, then a settle for the canvases to paint. */
async function waitForDashboard(page: Page): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const headers = await page.locator('[data-testid^="data-testid Panel header"]').count();
    const loading = await page.locator('[aria-label="Panel loading bar"], [data-testid="Panel loading bar"]').count();
    if (headers >= 13 && loading === 0) break;
    if (Date.now() > deadline) throw new Error(`dashboard not loaded: ${headers} panel headers, ${loading} loading`);
    await sleep(500);
  }
  await sleep(5000);
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const credentials = { ...(await envExampleCredentials()), ...FAKE_CREDS };
  log(`Observability proof, seed ${seed}, out ${OUT} (started ${new Date().toISOString()})`);

  // 1. The stack, then the chaos child. REMOVED WITH ITS ANONYMOUS VOLUMES first, not just restarted: the Prometheus
  // image declares VOLUME /prometheus, and Compose keeps a container's anonymous volumes across a stop and even a
  // --force-recreate. The previous run's samples would linger for the 5-minute lookback on this run's dashboard
  // (found in the third and fourth attempts, D72). Then checked empty, not assumed.
  await docker(["compose", "--profile", "observability", "rm", "--stop", "--force", "--volumes", "jaeger", "prometheus", "grafana"]);
  await docker(["compose", "--profile", "observability", "up", "-d", "jaeger", "prometheus", "grafana"]);
  await Promise.all([waitOk(`${GRAFANA}/api/health`, 180_000), waitOk(`${PROMETHEUS}/-/ready`, 180_000), waitOk(`${JAEGER}/`, 180_000)]);
  const leftover = await promValue(`count({__name__=~"rote_.+", __name__!="rote_workers_alive"})`);
  const aliveBefore = await promValue("max_over_time(rote_workers_alive[1h])");
  if ((leftover ?? 0) > 0 || (aliveBefore ?? 0) > 0) {
    throw new Error(`Prometheus is not empty before the run (${leftover ?? 0} rote_ series, workers alive up to ${aliveBefore ?? 0} in the last hour)`);
  }
  log("stack up and empty: Grafana, Prometheus and Jaeger answer; Prometheus holds no rote_ series and no workers in the last hour");
  const startedAt = Date.now();
  const tsxCli = path.resolve("node_modules", "tsx", "dist", "cli.mjs");
  const passThrough = (["jobs", "duration"] as const).flatMap((name) => (argValue(name) !== undefined ? [`--${name}`, argValue(name)!] : []));
  const chaosArgs = ["scripts/chaos.ts", "--seed", String(seed), ...passThrough, "--observability", "--keep-up", "--out", CHAOS_OUT];
  const child = spawn(process.execPath, [tsxCli, ...chaosArgs], {
    stdio: ["inherit", "pipe", "inherit"],
    env: process.env,
  });
  // The child's output is passed through unchanged; its `event {"kind":"kill",…}` lines are counted as they come.
  let kills = 0;
  let pending = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    process.stdout.write(chunk);
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) if (/^\s*event \{.*"kind":"kill"/.test(line)) kills += 1;
  });
  let childExit: number | null = null;
  const childDone = new Promise<number>((resolve) => child.on("exit", (code) => resolve((childExit = code ?? 1))));

  // 2. The dashboard during the run.
  const browser = await chromium.launch();
  try {
    let fourAt: number | null = null;
    let answers: Record<string, unknown> | null = null;
    let dashCounts = { kills: 0, recoveries: 0, verify: 0 };
    let lastSeen = "";
    while (childExit === null) {
      await sleep(5000);
      try {
        const alive = await promValue("rote_workers_alive");
        if (fourAt === null && alive === WORKERS) {
          fourAt = Date.now();
          log(`dashboard watch: ${WORKERS} workers alive at ${new Date(fourAt).toISOString()}`);
        }
        if (fourAt === null) continue;
        const since = `${Math.max(10, Math.ceil((Date.now() - fourAt) / 1000))}s`;
        const sinceStart = `${Math.ceil((Date.now() - startedAt) / 1000)}s`;
        const minAlive = await promValue(`min_over_time(rote_workers_alive[${since}])`);
        const queried: Record<string, number | null> = { [`min_over_time(rote_workers_alive[${since}])`]: minAlive };
        const atLeast = async (metric: string): Promise<number> => {
          const qIncrease = `sum(increase(${metric}[${sinceStart}]))`;
          const qMax = `sum(max_over_time(${metric}[${sinceStart}]))`;
          queried[qIncrease] = (await promValue(qIncrease)) ?? 0;
          queried[qMax] = (await promValue(qMax)) ?? 0;
          return Math.max(queried[qIncrease]!, queried[qMax]!);
        };
        const recoveries = await atLeast("rote_worker_crashes_total");
        const verify = await atLeast("rote_recoveries_total");
        const seen = `kills ${kills}, recovered crashes >= ${recoveries.toFixed(1)}, verify decisions >= ${verify.toFixed(1)}, min alive ${minAlive ?? "-"}`;
        if (seen !== lastSeen) log(`dashboard watch: ${seen}`);
        lastSeen = seen;
        if (minAlive !== null && minAlive < WORKERS && kills >= MIN_KILLS && recoveries >= MIN_RECOVERIES && verify >= MIN_VERIFY) {
          answers = {
            at: new Date().toISOString(),
            fourWorkersAt: new Date(fourAt).toISOString(),
            thresholds: { minKills: MIN_KILLS, minRecoveredCrashes: MIN_RECOVERIES, minVerifyDecisions: MIN_VERIFY },
            killsSoFar: kills,
            queries: queried,
          };
          dashCounts = { kills, recoveries, verify };
          break;
        }
      } catch (err) {
        log(`dashboard watch: ${(err as Error).message}`);
      }
    }
    if (!answers) {
      throw new Error(
        `the run ended before the dashboard showed a kill (workers alive < 4), ${MIN_KILLS} kills, ${MIN_RECOVERIES} recovered crashes and ${MIN_VERIFY} verify decision(s): no dashboard screenshot`,
      );
    }
    const page = await browser.newPage({ viewport: VIEWPORT });
    const from = startedAt - 60_000;
    const url = `${GRAFANA}/d/rote-fleet?from=${from}&to=now&kiosk`;
    await page.goto(url, { waitUntil: "networkidle" });
    await waitForDashboard(page);
    await pageTextGate(page, "dashboard", credentials);
    const dashPng = path.join(OUT, "dashboard-during-chaos.png");
    await page.screenshot({ path: dashPng });
    const shotAt = new Date().toISOString();
    const nowS = Math.floor(Date.now() / 1000);
    const series = {
      workersAlive: await promRange("rote_workers_alive", Math.floor(from / 1000), nowS),
      recoveriesByResultAndKind: await promRange("sum by (result, kind) (increase(rote_recoveries_total[5m]))", Math.floor(from / 1000), nowS),
      workerCrashesByKind: await promRange("sum by (kind) (increase(rote_worker_crashes_total[5m]))", Math.floor(from / 1000), nowS),
    };
    await writeFile(path.join(OUT, "dashboard-queries.json"), JSON.stringify({ url, screenshotAt: shotAt, conditions: answers, series }, null, 2));
    log(`dashboard screenshot at ${shotAt}: ${JSON.stringify(answers.queries)}`);
    await page.close();

    // 3. The run must pass; then the trace's job.
    const code = await childDone;
    log(`chaos child exited ${code}${code === 0 ? " (PASS)" : code === 3 ? " (PASS WITH AN ATTRIBUTED ESCALATION)" : " (FAIL)"}`);
    if (code !== 0 && code !== 3) throw new Error(`the chaos run did not pass (exit ${code}); see ${CHAOS_OUT}/check.txt`);
    const jobs = await readJson<PickJob[]>(path.join(CHAOS_OUT, "jobs.json"));
    const attempts = await readJson<PickAttempt[]>(path.join(CHAOS_OUT, "attempts.json"));
    const phases = await readJson<PickPhase[]>(path.join(CHAOS_OUT, "verifications.json"));
    const ledger = (await readJson<{ entries: Array<{ memo: string }> }>(path.join(CHAOS_OUT, "ledger.json"))).entries;
    const events = (await readFile(path.join(CHAOS_OUT, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as PickEvent);
    const hostnameOfReplica = new Map<number, string>();
    for (let i = 1; i <= WORKERS; i += 1) hostnameOfReplica.set(i, (await docker(["inspect", "--format", "{{.Config.Hostname}}", `rote-worker-${i}`])).trim());
    const { candidates, rejected } = rowCandidates({ jobs, attempts, phases, ledger, events, hostnameOfReplica });
    const judged: Array<RowCandidate & { judgement: TraceJudgement; raw: unknown; spans: JaegerSpan[] }> = [];
    for (const c of candidates) {
      const got = await fetchJaegerTrace(JAEGER, c.traceId);
      const spans = got?.spans ?? [];
      const judgement = got ? judgeTrace(c, spans) : { ok: false, why: ["no trace in Jaeger"], intentShown: false, submitShown: false, spansOfA: 0, spans: 0, orphans: 0 };
      judged.push({ ...c, judgement, raw: got?.raw, spans });
    }
    const ranked = rankPicks(judged);
    const picked = ranked[0];
    await writeFile(
      path.join(OUT, "pick.json"),
      JSON.stringify(
        {
          rules: "scripts/lib/proofPick.ts",
          required: ACCEPT_PARTIAL_TRACE ? "nothing of worker A" : "worker A's commit.intent",
          preferred: "worker A's commit.intent and its Submit step (capability.step, irreversible)",
          picked: picked
            ? { jobId: picked.jobId, traceId: picked.traceId, workerA: picked.workerA, workerB: picked.workerB, killedBy: picked.killedBy, fullStoryShown: fullStoryShown(picked.judgement), judgement: picked.judgement }
            : null,
          ranked: ranked.map((r) => ({ jobId: r.jobId, intentShown: r.judgement.intentShown, submitShown: r.judgement.submitShown, spansOfA: r.judgement.spansOfA })),
          candidatesByRows: judged.map((j) => ({ jobId: j.jobId, workerA: j.workerA, workerB: j.workerB, killedBy: j.killedBy, trace: j.judgement })),
          rejectedByRows: rejected,
        },
        null,
        2,
      ),
    );
    log(`trace pick: ${candidates.length} job(s) qualify by their rows, ${ranked.length} by their trace too; ${rejected.length} near job(s) rejected (pick.json)`);
    if (!picked) throw new Error("no job qualifies for the trace screenshot: rerun with a new drawn seed (plan section 5)");
    const fullStory = fullStoryShown(picked.judgement);
    log(`picked ${picked.jobId}: killed ${picked.workerA} (${picked.killedBy.container} at ${picked.killedBy.tMs} ms), verified by ${picked.workerB}; A's commit.intent shown: ${picked.judgement.intentShown}, Submit shown: ${picked.judgement.submitShown}; ${picked.judgement.spans} spans, 0 orphans`);
    const intentShown = picked.judgement.intentShown;
    if (!intentShown && !ACCEPT_PARTIAL_TRACE) {
      throw new Error("no qualifying job's trace shows worker A's commit.intent (the kill took that export batch): rerun with a new drawn seed, or pass --accept-partial-trace");
    }
    await writeFile(path.join(OUT, "trace-recovered-job.json"), JSON.stringify(picked.raw, null, 2));
    await writeFile(
      path.join(OUT, "job-rows.json"),
      JSON.stringify(
        {
          job: jobs.find((j) => j.id === picked.jobId),
          attempts: attempts.filter((a) => a.job_id === picked.jobId),
          phases: phases.filter((p) => p.job_id === picked.jobId),
          ledgerRows: ledger.filter((r) => r.memo === jobs.find((j) => j.id === picked.jobId)!.memo_key),
          kill: events.find((e) => e.kind === "kill" && (e.heldJobs ?? []).some((h) => h.id === picked.jobId)),
        },
        null,
        2,
      ),
    );

    // The trace page: the recovered attempt and the verify opened (their tags show commit_intent, synthesized,
    // decision). A selector that fails fails the step; a half-loaded page is never saved.
    const tracePage = await browser.newPage({ viewport: TRACE_VIEWPORT });
    await tracePage.goto(`${JAEGER}/trace/${picked.traceId}`, { waitUntil: "networkidle" });
    await tracePage.getByText("job.attempt.recovered", { exact: true }).first().waitFor({ timeout: 30_000 });
    for (const name of ["job.attempt.recovered", "commit.verify"]) {
      await tracePage.getByText(name, { exact: true }).first().click();
      await sleep(500);
    }
    await sleep(1500);
    await pageTextGate(tracePage, "trace", credentials);
    const tracePng = path.join(OUT, "trace-recovered-job.png");
    // Clipped just below the lowest span row, not the empty page below: the lowest bottom edge over every element
    // showing one of the trace's own span names (from Jaeger's API above). The viewport is tall enough that Jaeger's
    // list renders every row.
    let bottom = 0;
    for (const name of new Set(picked.spans.map((s) => s.name))) {
      for (const row of await tracePage.getByText(name, { exact: true }).all()) {
        const box = await row.boundingBox();
        if (box) bottom = Math.max(bottom, box.y + box.height);
      }
    }
    if (bottom === 0) throw new Error("the trace page shows no span row");
    for (const name of [...(intentShown ? ["commit.intent"] : []), "verify.lookup", "job.complete"]) {
      if ((await tracePage.getByText(name, { exact: true }).count()) === 0) throw new Error(`the trace page does not show ${name}`);
    }
    await tracePage.screenshot({ path: tracePng, clip: { x: 0, y: 0, width: TRACE_VIEWPORT.width, height: Math.min(TRACE_VIEWPORT.height, Math.ceil(bottom + 24)) } });
    log(`trace screenshot: ${JAEGER}/trace/${picked.traceId}`);
    await tracePage.close();

    // 4. The credential gate: PNG text chunks, the alt texts, then every file under OUT.
    const shots = [
      {
        file: "dashboard-during-chaos.png",
        alt: `Grafana "rote fleet" dashboard during chaos run seed ${seed}, taken after ${dashCounts.kills} kills, at least ${Math.floor(dashCounts.recoveries)} recovered crashes and ${Math.floor(dashCounts.verify)} verify decision(s): workers alive dips below 4 at each kill and restart, and the crash budget and recoveries panels rise.`,
        url,
        takenAt: shotAt,
      },
      {
        file: "trace-recovered-job.png",
        alt: fullStory
          ? `Jaeger trace of one job from chaos run seed ${seed}: worker A wrote its commit intent and clicked Submit, then was killed (its attempt recovered and synthesized); worker B's verify found the transfer already done in the bank's history, and the job completed without resubmitting.`
          : intentShown
            ? `Jaeger trace of one job from chaos run seed ${seed}: worker A wrote its commit intent, clicked Submit and was killed before its Submit step's span left the process (its attempt recovered and synthesized); worker B's verify found the transfer already done in the bank's history, and the job completed without resubmitting.`
            : `Jaeger trace of one job from chaos run seed ${seed}: worker A was killed after Submit (its attempt recovered and synthesized), worker B's T6.4 verify found the transfer already done, and the job completed without resubmitting.`,
        url: `${JAEGER}/trace/${picked.traceId}`,
        jobId: picked.jobId,
      },
    ];
    for (const s of shots) {
      const chunks = pngTextChunks(await readFile(path.join(OUT, s.file)));
      const leaked = chunks.filter((c) => Object.values(credentials).some((v) => v && (c.text.includes(v) || c.keyword.includes(v))));
      if (leaked.length > 0) throw new Error(`credential values in ${s.file}'s PNG text chunks`);
      log(`credential gate, ${s.file}: ${chunks.length} PNG text chunk(s)${chunks.length ? ` (${chunks.map((c) => c.keyword).join(", ")})` : ""}, no credential value`);
      if (Object.values(credentials).some((v) => v && s.alt.includes(v))) throw new Error(`credential values in ${s.file}'s alt text`);
    }
    await writeFile(path.join(OUT, "screenshots.json"), JSON.stringify(shots, null, 2));
    const gate = await evidenceCredentialGate(OUT, FAKE_CREDS, new Set(["proof.txt"]));
    log(`evidence credential gate (D67): ${gate.scanned} file(s) under ${OUT}: ${gate.hits.length === 0 ? "none found" : `FOUND in ${describeHits(gate.hits).join("; ")}`}`);
    if (gate.hits.length > 0) throw new Error("credential values in the evidence written");
    log("RESULT: PASS (both screenshots taken from the run's own data)");
  } finally {
    await browser.close().catch(() => undefined);
    if (childExit === null) {
      child.kill();
      await childDone.catch(() => undefined);
    }
    // 5. Everything down.
    await docker(["compose", "stop", "worker", "api", "bank", "jaeger", "prometheus", "grafana"]).catch((err) => log(`stop: ${(err as Error).message}`));
    await writeFile(path.join(OUT, "proof.txt"), lines.join("\n") + "\n");
  }
}

main().catch(async (err) => {
  log(`ERROR: ${(err as Error).stack ?? String(err)}`);
  log("RESULT: FAIL");
  await writeFile(path.join(OUT, "proof.txt"), lines.join("\n") + "\n").catch(() => undefined);
  process.exitCode = 1;
});

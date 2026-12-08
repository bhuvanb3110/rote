// Step 12c (docs/plans/step-12c.md section 4): D8's screenshot retries, counted by the workers themselves, before
// and after the Playwright bump. A one-off kept with its output (like evidence/step-11/check-day2-exit-final.mjs):
// not a test, not wired to npm.
//
//   npx tsx evidence/step-12c/retry-scrape.ts --label before --expect-playwright 1.62.1 [--jobs 40] [--workers 4]
//
// It brings the Compose stack up WITHOUT building (so it measures whatever rote-fleet:local is), resets the queue and
// the bank's ledger the way scripts/chaos.ts does, enqueues --jobs transfers through the API (tenants a/b/c round
// robin; no kills, no faults), waits until every job is terminal, then reads each worker's /metrics from inside its
// container (rote_screenshot_retries_total, rote_jobs_completed_total; the port is not published). The fleet is
// stopped at the end (worker, api, bank; Postgres stays up for npm test). Output: evidence/step-12c/retry-scrape-<label>/.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPool, databaseUrlFromEnv, TERMINAL_STATES } from "../../src/queue/index.js";
import { argValue, createDocker, dockerEnv, http } from "../../scripts/lib/compose.js";

const API = "http://127.0.0.1:8080";
const BANK = "http://127.0.0.1:4100";
const TENANTS = ["tenant-a", "tenant-b", "tenant-c"];
const TERMINAL = new Set<string>(TERMINAL_STATES);

const label = argValue("label");
const expectPlaywright = argValue("expect-playwright");
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error("--label <a-z0-9-> is required");
if (!expectPlaywright) throw new Error("--expect-playwright <version> is required");
const JOBS = Number(argValue("jobs") ?? 40);
const WORKERS = Number(argValue("workers") ?? 4);
const OUT = path.resolve("evidence", "step-12c", `retry-scrape-${label}`);
const { docker, waitHealthy } = createDocker(dockerEnv(WORKERS));
const lines: string[] = [];
const log = (s: string) => {
  const line = `[${new Date().toISOString()}] ${s}`;
  lines.push(line);
  console.log(line);
};

function metric(text: string, name: string): number {
  // Unlabelled counters print as `name value`; labelled ones are summed.
  let total = 0;
  let seen = false;
  for (const l of text.split("\n")) {
    const m = new RegExp(`^${name}(\\{[^}]*\\})?\\s+([0-9.eE+-]+)$`).exec(l.trim());
    if (m) {
      total += Number(m[2]);
      seen = true;
    }
  }
  return seen ? total : NaN;
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const started = new Date();
  log(`retry scrape '${label}': ${JOBS} jobs, ${WORKERS} workers, image rote-fleet:local as it is (no build)`);

  await docker(["compose", "up", "-d", "--no-build", "postgres", "bank", "api"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1 }, 180_000);
  const pool = createPool({ connectionString: databaseUrlFromEnv(), max: 2 });
  await pool.query("TRUNCATE jobs, job_attempts, job_verifications, breakers RESTART IDENTITY CASCADE");
  const reset = await fetch(`${BANK}/control/ledger/reset`);
  if (!reset.ok) throw new Error(`ledger reset -> HTTP ${reset.status}`);
  await docker(["compose", "up", "-d", "--no-build", "--no-deps", "--scale", `worker=${WORKERS}`, "worker"]);
  await waitHealthy({ postgres: 1, bank: 1, api: 1, worker: WORKERS }, 180_000);

  // What is running: the image, its Node and Playwright, per replica.
  const image = (await docker(["image", "inspect", "rote-fleet:local", "--format", "{{.Id}} size={{.Size}} created={{.Created}}"])).trim();
  log(`image rote-fleet:local ${image}`);
  const versions: Record<string, string> = {};
  for (let i = 1; i <= WORKERS; i += 1) {
    const v = (await docker(["exec", `rote-worker-${i}`, "node", "-e",
      "console.log(process.version + ' playwright=' + require('/app/node_modules/playwright/package.json').version + ' playwright-core=' + require('/app/node_modules/playwright-core/package.json').version)"])).trim();
    versions[`rote-worker-${i}`] = v;
    log(`rote-worker-${i}: node ${v}`);
    if (!v.includes(`playwright=${expectPlaywright} `)) throw new Error(`rote-worker-${i} runs ${v}, expected playwright ${expectPlaywright}`);
  }

  const jobs: Array<{ jobId: string; tenant: string }> = [];
  for (let i = 0; i < JOBS; i += 1) {
    const tenant = TENANTS[i % TENANTS.length]!;
    const res = await http("POST", `${API}/capabilities/transfer/invoke?mode=async`, {
      tenant,
      params: { memberId: "10001", toMemberId: "10002", amount: "1.00" },
    }, `retry-scrape-${label}-${started.getTime()}-${String(i).padStart(3, "0")}`);
    if (res.status !== 201 || typeof res.json?.jobId !== "string") throw new Error(`enqueue ${i} -> HTTP ${res.status}`);
    jobs.push({ jobId: res.json.jobId, tenant });
  }
  log(`enqueued ${jobs.length}/${JOBS}`);

  const deadline = Date.now() + 15 * 60_000;
  let states: Array<{ jobId: string; tenant: string; state: string; outcome: string }> = [];
  for (;;) {
    states = [];
    for (const j of jobs) {
      const r = await http("GET", `${API}/jobs/${j.jobId}?tenant=${j.tenant}`);
      states.push({ ...j, state: String(r.json?.state), outcome: String(r.json?.outcome ?? "") });
    }
    const open = states.filter((s) => !TERMINAL.has(s.state)).length;
    if (open === 0) break;
    if (Date.now() > deadline) throw new Error(`${open} jobs not terminal after 15 min`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const byState = states.reduce<Record<string, number>>((acc, s) => ({ ...acc, [`${s.state}/${s.outcome}`]: (acc[`${s.state}/${s.outcome}`] ?? 0) + 1 }), {});
  log(`all terminal after ${Math.round((Date.now() - started.getTime()) / 1000)} s: ${JSON.stringify(byState)}`);

  const perWorker: Array<{ container: string; screenshotRetries: number; jobsCompleted: number }> = [];
  for (let i = 1; i <= WORKERS; i += 1) {
    const container = `rote-worker-${i}`;
    const text = await docker(["exec", container, "node", "-e",
      "fetch('http://127.0.0.1:9464/metrics').then(r => r.text()).then(t => process.stdout.write(t))"]);
    await writeFile(path.join(OUT, `${container}-metrics.txt`), text);
    const row = { container, screenshotRetries: metric(text, "rote_screenshot_retries_total"), jobsCompleted: metric(text, "rote_jobs_completed_total") };
    perWorker.push(row);
    log(`${container}: rote_screenshot_retries_total ${row.screenshotRetries}, rote_jobs_completed_total ${row.jobsCompleted}`);
  }
  const totals = {
    screenshotRetries: perWorker.reduce((a, r) => a + (Number.isNaN(r.screenshotRetries) ? 0 : r.screenshotRetries), 0),
    jobsCompleted: perWorker.reduce((a, r) => a + (Number.isNaN(r.jobsCompleted) ? 0 : r.jobsCompleted), 0),
  };
  log(`TOTAL: screenshot retries ${totals.screenshotRetries}, jobs completed ${totals.jobsCompleted} (of ${JOBS})`);
  const restarts = (await docker(["ps", "-a", "--filter", "name=rote-worker", "--format", "{{.Names}} {{.Status}}"])).trim();
  log(`workers at the end:\n${restarts}`);

  await writeFile(path.join(OUT, "result.json"), JSON.stringify({ label, image, versions, jobs: JOBS, byState, perWorker, totals, states }, null, 2) + "\n");
  await pool.end();
}

main()
  .catch((err) => {
    log(`ERROR: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await docker(["compose", "stop", "worker", "api", "bank"]).catch(() => undefined);
    log("stopped: worker, api, bank (postgres left up)");
    await writeFile(path.join(OUT, "log.txt"), lines.join("\n") + "\n").catch(() => undefined);
  });

// The load test, unattended and resumable (docs/history/plans/step-15.md; D79):
//
//   npm run load-test -- --out evidence/runs/load-test/<name> [--workers 1,2,4,6,8] [--reps 3] [--jobs 200] [--cap 8]
//                        [--warmup-workers 4] [--warmup-jobs 40] [--drain-timeout 30m] [--rerun <run id>]
//
// Like chaos-seeds (D56):
//   - --out is required, and a folder holding runs finished on another commit is refused before anything is written
//     (one matrix, one commit; scripts/lib/git.ts's stamp, "+dirty" counts);
//   - a dirty tree is refused, and the matrix STOPS after a run whose stamp differs from the one it started with
//     (a tracked file edited mid-matrix: the first matrix's lesson, D79);
//   - the run order is saved up front (<out>/plan.json): the warm-up (labelled, discarded from every figure), then
//     --reps passes over the worker counts in the order given, so drift on the laptop falls on every count alike.
//     A later invocation with another configuration is refused;
//   - each run is its own child process (scripts/load-run.ts) into <out>/<run id>/, so a run that crashes never takes
//     the matrix down and its memory is released; its run.json, written last, marks it finished;
//   - RESUMES: a finished run is skipped; a folder without run.json (stopped mid-run) is set aside as
//     <folder>.interrupted-<time>, never deleted, and the run starts again;
//   - rewrites summary.json, summary.md and throughput.svg after every run (scripts/lib/loadReport.ts);
//   - records the machine once (<out>/environment.json: host, Docker VM, the laptop's sleep setting);
//   - NEVER runs the test suite, and stops the whole Compose stack but Postgres at the end and on Ctrl-C.
// A run whose oracle fails stays in the matrix and in the summary; `--rerun <id>` runs one again after an
// investigation (its old folder is set aside). Exit 0 on RESULT: PASS, 1 otherwise.
import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { appendFile, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { argValue, createDocker, dockerEnv, parseDuration } from "./lib/compose.js";
import { gitCommitStamp } from "./lib/git.js";
import { buildRunPlan, commitConflict, planChanges, stampProblem, type PlannedRun, type RunRecord } from "./lib/load.js";
import { readJson, writeReport, type MatrixPlan } from "./lib/loadReport.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const log = (line: string) => console.log(`[load-test ${new Date().toISOString()}] ${line}`);
const fail = (msg: string): never => {
  console.error(`load-test: ${msg}`);
  process.exit(2);
};

const outArg = argValue("out");
if (!outArg || outArg.startsWith("--")) fail("--out <dir> is required (e.g. --out evidence/runs/load-test/<name>, git-ignored: D93); there is no default folder");
const OUT = path.resolve(ROOT, outArg!);
const OUT_REL = path.relative(ROOT, OUT).split(path.sep).join("/");
const { docker } = createDocker(dockerEnv(1));

const intList = (s: string) => s.split(",").map((x) => Number(x.trim()));

async function runnerLog(entry: Record<string, unknown>): Promise<void> {
  await appendFile(path.join(OUT, "runner-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

async function finishedRuns(): Promise<Array<{ id: string; commit: string }>> {
  const entries = await readdir(OUT, { withFileTypes: true }).catch(() => []);
  const found: Array<{ id: string; commit: string }> = [];
  for (const e of entries) {
    if (!e.isDirectory() || !/^(warmup|run)-[\w-]+$/.test(e.name) || e.name.includes(".")) continue;
    const r = await readJson<RunRecord>(path.join(OUT, e.name, "run.json"));
    if (r) found.push({ id: e.name, commit: r.commit });
  }
  return found;
}

async function vmCpus(): Promise<number | null> {
  return docker(["info", "--format", "{{.NCPU}}"])
    .then((s) => Number(s.trim().split("\n")[0]) || null)
    .catch(() => null);
}

/** The machine, once per invocation: the host, the Docker VM, and (Windows) the sleep setting the roadmap asks to log. */
async function environment(): Promise<Record<string, unknown>> {
  const info = await docker(["info", "--format", "{{json .}}"])
    .then((s) => JSON.parse(s.split("\n")[0]!) as Record<string, unknown>)
    .catch(() => null);
  let sleep: string | null = null;
  if (process.platform === "win32") {
    sleep = await run("powercfg", ["/query", "SCHEME_CURRENT", "SUB_SLEEP", "STANDBYIDLE"])
      .then(({ stdout }) => stdout.split(/\r?\n/).filter((l) => /Current (AC|DC) Power Setting Index|Power Setting GUID/.test(l)).map((l) => l.trim()).join("; "))
      .catch((err: Error) => `powercfg failed: ${err.message}`);
  }
  return {
    at: new Date().toISOString(),
    host: {
      platform: `${os.type()} ${os.release()}`,
      cpu: os.cpus()[0]?.model ?? null,
      logicalCpus: os.cpus().length,
      totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
      freeMemMiB: Math.round(os.freemem() / 1024 / 1024),
      node: process.version,
      // "Sleep after: never" is index 0x00000000 for both AC and DC.
      sleepAfter: sleep,
    },
    dockerVm: info ? { cpus: info.NCPU, memTotalMiB: Math.round(Number(info.MemTotal) / 1024 / 1024), serverVersion: info.ServerVersion, os: info.OperatingSystem, kernel: info.KernelVersion } : null,
  };
}

async function loadOrCreatePlan(): Promise<MatrixPlan> {
  const file = path.join(OUT, "plan.json");
  const saved = await readJson<MatrixPlan>(file);
  const warmupWorkers = Number(argValue("warmup-workers") ?? saved?.config.warmup?.workers ?? 4);
  const config: MatrixPlan["config"] = {
    workers: argValue("workers") ? intList(argValue("workers")!) : (saved?.config.workers ?? [1, 2, 4, 6, 8]),
    reps: Number(argValue("reps") ?? saved?.config.reps ?? 3),
    jobs: Number(argValue("jobs") ?? saved?.config.jobs ?? 200),
    cap: Number(argValue("cap") ?? saved?.config.cap ?? 8),
    drainTimeoutMs: argValue("drain-timeout") ? parseDuration(argValue("drain-timeout")!) : (saved?.config.drainTimeoutMs ?? 30 * 60_000),
    warmup: warmupWorkers > 0 ? { workers: warmupWorkers, jobs: Number(argValue("warmup-jobs") ?? saved?.config.warmup?.jobs ?? 40) } : null,
  };
  if (config.cap < Math.max(...config.workers)) fail(`--cap ${config.cap} is below the most workers (${Math.max(...config.workers)}): the cap could bind`);
  let runs: PlannedRun[];
  try {
    runs = buildRunPlan({ workerCounts: config.workers, reps: config.reps, jobs: config.jobs, warmup: config.warmup });
  } catch (err) {
    return fail((err as Error).message);
  }
  if (saved) {
    const changed = planChanges(saved.config as unknown as Record<string, unknown>, config as unknown as Record<string, unknown>);
    if (changed.length > 0) fail(`${OUT_REL}/plan.json was made with another configuration (${changed.join(", ")}). One matrix, one configuration: use another --out.`);
    log(`resuming the matrix in ${OUT_REL} (${saved.runs.length} runs, planned ${saved.createdAt})`);
    return saved;
  }
  const plan: MatrixPlan = {
    version: 1,
    createdAt: new Date().toISOString(),
    command: `npm run load-test -- ${process.argv.slice(2).join(" ")}`,
    config,
    runs,
    vmCpus: await vmCpus(),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(file, JSON.stringify(plan, null, 2) + "\n");
  log(`planned ${runs.length} runs and saved the order in ${OUT_REL}/plan.json: ${runs.map((r) => r.id).join(", ")}`);
  return plan;
}

let child: ReturnType<typeof spawn> | null = null;

async function stopFleet(why: string): Promise<void> {
  log(`stopping the Compose stack but Postgres (${why})`);
  await docker(["compose", "stop", "worker", "api", "bank", "jaeger", "prometheus", "grafana"], 5 * 60_000).catch((err) =>
    log(`docker compose stop failed: ${(err as Error).message.split("\n")[0]}`),
  );
}

function runOne(plan: MatrixPlan, p: PlannedRun, dir: string): Promise<number> {
  const args = [
    "--import",
    "tsx",
    path.join(ROOT, "scripts", "load-run.ts"),
    "--workers",
    String(p.workers),
    "--jobs",
    String(p.jobs),
    "--cap",
    String(plan.config.cap),
    "--drain-timeout",
    `${plan.config.drainTimeoutMs}ms`,
    "--out",
    dir,
    "--id",
    p.id,
    "--index",
    String(p.index),
    ...(p.rep !== null ? ["--rep", String(p.rep)] : []),
    ...(p.warmup ? ["--warmup"] : []),
  ];
  return new Promise((resolve) => {
    const out = createWriteStream(path.join(dir, "runner-stdout.txt"));
    child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const tee = (chunk: Buffer) => {
      out.write(chunk);
      process.stdout.write(chunk.toString().replace(/^(?=.)/gm, `  [${p.id}] `));
    };
    child.stdout!.on("data", tee);
    child.stderr!.on("data", tee);
    child.on("close", (code) => {
      child = null;
      out.end(() => resolve(code ?? 1));
    });
  });
}

async function main(): Promise<void> {
  const head = await gitCommitStamp(ROOT);
  const dirty = stampProblem(head);
  if (dirty) fail(dirty);
  const conflict = commitConflict(await finishedRuns(), head, OUT_REL);
  if (conflict) fail(conflict);
  log(`${OUT_REL}: this tree is ${head}; every finished run here (if any) was too`);
  const plan = await loadOrCreatePlan();
  const env = await environment();
  if (!existsSync(path.join(OUT, "environment.json"))) await writeFile(path.join(OUT, "environment.json"), JSON.stringify(env, null, 2) + "\n");
  await runnerLog({ kind: "invoke", commit: head, command: `npm run load-test -- ${process.argv.slice(2).join(" ")}`, environment: env });
  const rerun = argValue("rerun") ?? null;
  if (rerun !== null && !plan.runs.some((p) => p.id === rerun)) fail(`--rerun must be a planned run id (${plan.runs.map((p) => p.id).join(", ")})`);
  await writeReport(OUT);
  const started = Date.now();
  let ran = 0;
  let stoppedForStamp = false;
  for (const p of plan.runs) {
    if (rerun !== null && p.id !== rerun) continue;
    const dir = path.join(OUT, p.id);
    const done = existsSync(path.join(dir, "run.json"));
    if (done && rerun === null) {
      log(`${p.id}: already finished, skipped`);
      continue;
    }
    if (existsSync(dir)) {
      const movedTo = `${dir}.${done ? "rerun" : "interrupted"}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await rename(dir, movedTo);
      const rel = path.relative(ROOT, movedTo).split(path.sep).join("/");
      await runnerLog({ kind: "set-aside", id: p.id, reason: done ? "rerun" : "interrupted", movedTo: rel });
      log(`${p.id}: the earlier ${done ? "run (--rerun)" : "interrupted run"} was set aside as ${rel}`);
    }
    await mkdir(dir, { recursive: true });
    log(`${p.id}: starting (${p.workers} worker(s), ${p.jobs} jobs${p.warmup ? ", WARM-UP" : ""})`);
    await runnerLog({ kind: "start", id: p.id });
    const t = Date.now();
    const code = await runOne(plan, p, dir);
    ran += 1;
    const rec = await readJson<RunRecord>(path.join(dir, "run.json"));
    if (!rec) {
      await runnerLog({ kind: "no-run-json", id: p.id, exitCode: code });
      log(`${p.id}: exited ${code} without a run.json (stopped from outside?); the matrix stops here: run the same command to resume`);
      break;
    }
    await runnerLog({ kind: "end", id: p.id, exitCode: code, completed: rec.completed, oraclePass: rec.oracle.pass, jobsPerMin: rec.metrics?.jobsPerMin ?? null, wallMs: Date.now() - t });
    const s = await writeReport(OUT);
    const drift = stampProblem(head, rec.commit);
    if (drift) {
      await runnerLog({ kind: "stamp-mismatch", id: p.id, head, runCommit: rec.commit });
      log(`${p.id}: ${drift}`);
      stoppedForStamp = true;
      break;
    }
    log(
      `${p.id}: ${rec.completed ? `${rec.metrics?.jobsPerMin?.toFixed(1)} jobs/min, oracle ${rec.oracle.pass ? "PASS" : "FAIL"}` : `INCOMPLETE (${rec.error})`} ` +
        `in ${Math.round((Date.now() - t) / 60_000)} min; ${s.finished}/${s.planned} finished`,
    );
  }
  const summary = await writeReport(OUT);
  await stopFleet("the matrix is done");
  log(`ran ${ran} run(s) in ${Math.round((Date.now() - started) / 60_000)} min. ${OUT_REL}/summary.md: RESULT ${summary.result}`);
  process.exitCode = summary.result === "PASS" && !stoppedForStamp ? 0 : 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log(`${signal}: stopping the current run and the fleet; run the same command again to resume`);
    child?.kill("SIGTERM");
    void stopFleet(signal).finally(() => process.exit(130));
  });
}

main().catch(async (err) => {
  console.error(`load-test: ${(err as Error).stack ?? String(err)}`);
  await stopFleet("the runner failed");
  process.exitCode = 2;
});

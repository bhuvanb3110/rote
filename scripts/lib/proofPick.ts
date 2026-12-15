// The trace screenshot's job, picked from the canonical chaos run's own data, never by hand (docs/history/plans/step-13c.md
// section 5; step-13.md "Reviewer decisions on 13b", decision 2 as corrected; D72). Pure: the rows come from the
// run's evidence files, the spans from Jaeger.
//
// The job must show the fleet's central guarantee: worker A was killed after Submit, worker B verified the bank's
// history, found the transfer already done, and finished WITHOUT resubmitting. From the rows:
//   - exactly one attempt (no resubmit), attempt 1, `crashed`, with commit_intent_at set, run by A;
//   - a chaos `kill` of A's replica whose post-call read found the job held;
//   - a T6.4 phase (`lease_expired_in_committing`) run by B != A, decision `already_done`;
//   - the job `succeeded` / `already_done`;
//   - exactly 1 bank ledger row for its memo_key.
// From its Jaeger trace:
//   - a root span; `job.attempt.recovered` under attempt 1's deterministic id, for A, commit_intent and synthesized;
//   - `job.recover` (T6.4); B's `commit.verify` (decision already_done) with at least one `verify.lookup` and a
//     `job.complete` under it;
//   - NO orphan span (recovery synthesized A's parent, so a crash-after-Submit job has none).
// Ranking among the jobs that qualify (13c reviewer decision 6, built in Step 17, D91): first the jobs whose trace
// still holds BOTH of worker A's last two spans before the kill, its `commit.intent` and its irreversible
// `capability.step` (the Submit), so the picture shows A reach Submit and die; then the Submit alone; then more of A's
// spans; then the job id. A kill can take the export batch holding them, so they are ranked, not required here; the
// proof script requires the full story unless told otherwise (fullStoryShown).
import { attemptSpanId, findOrphans, phaseSpanId } from "../../src/telemetry/index.js";
import type { JaegerSpan } from "./jaeger.js";

export interface PickJob {
  id: string;
  state: string;
  outcome: string | null;
  memo_key: string;
  trace_id: string;
  root_span_id?: string | null;
}
export interface PickAttempt {
  job_id: string;
  attempt: number;
  worker_id: string;
  fencing_token: number | string;
  outcome: string | null;
  commit_intent_at: unknown;
}
export interface PickPhase {
  job_id: string;
  reason: string;
  worker_id: string;
  fencing_token: number | string;
  decision: string | null;
}
export interface PickEvent {
  kind: string;
  replica?: number;
  container?: string;
  tMs?: number | null;
  heldJobs?: Array<{ id: string }>;
}

export interface PickRows {
  jobs: readonly PickJob[];
  attempts: readonly PickAttempt[];
  phases: readonly PickPhase[];
  ledger: ReadonlyArray<{ memo: string }>;
  events: readonly PickEvent[];
  hostnameOfReplica: ReadonlyMap<number, string>;
}

/** A job whose rows qualify; its trace is still to be judged. */
export interface RowCandidate {
  jobId: string;
  traceId: string;
  rootSpanId: string | null;
  workerA: string;
  workerB: string;
  attemptToken: number;
  phaseToken: number;
  killedBy: { container: string; tMs: number | null };
}

/** Why a job near the pattern (a crashed attempt with an intent, or a T6.4 phase) does not qualify. */
export interface Rejected {
  jobId: string;
  why: string[];
}

const hasValue = (v: unknown) => v !== null && v !== undefined && v !== "";

/** The rows' rules. Only jobs near the pattern are listed as rejected (the rest are ordinary jobs). */
export function rowCandidates(rows: PickRows): { candidates: RowCandidate[]; rejected: Rejected[] } {
  const candidates: RowCandidate[] = [];
  const rejected: Rejected[] = [];
  for (const job of rows.jobs) {
    const attempts = rows.attempts.filter((a) => a.job_id === job.id);
    const phases = rows.phases.filter((p) => p.job_id === job.id);
    const first = attempts.find((a) => a.attempt === 1);
    const t64 = phases.filter((p) => p.reason === "lease_expired_in_committing");
    const near = (first?.outcome === "crashed" && hasValue(first.commit_intent_at)) || t64.length > 0;
    if (!near) continue;
    const why: string[] = [];
    if (attempts.length !== 1) why.push(`${attempts.length} attempts (a resubmit, or no attempt): want exactly attempt 1`);
    if (!first) why.push("no attempt 1");
    else {
      if (first.outcome !== "crashed") why.push(`attempt 1 is ${first.outcome ?? "open"}, not crashed`);
      if (!hasValue(first.commit_intent_at)) why.push("attempt 1 wrote no commit intent (killed before Submit)");
    }
    const workerA = first?.worker_id ?? "";
    const host = [...rows.hostnameOfReplica].find(([, h]) => workerA.startsWith(`${h}-`));
    const kill = host
      ? rows.events.find((e) => e.kind === "kill" && e.replica === host[0] && (e.heldJobs ?? []).some((h) => h.id === job.id))
      : undefined;
    if (!kill) why.push(`no chaos kill of ${workerA || "its worker"}'s replica that held the job`);
    const done = t64.filter((p) => p.decision === "already_done");
    if (t64.length !== 1) why.push(`${t64.length} T6.4 phases: want exactly 1`);
    if (done.length !== 1) why.push(`no T6.4 phase decided already_done (decisions: ${t64.map((p) => p.decision ?? "open").join(", ") || "none"})`);
    const phase = done[0];
    if (phase && phase.worker_id === workerA) why.push("the T6.4 phase ran on the killed worker A");
    if (phases.length !== t64.length) why.push(`other phases too (${phases.filter((p) => p.reason !== "lease_expired_in_committing").map((p) => p.reason).join(", ")})`);
    if (job.state !== "succeeded" || job.outcome !== "already_done") why.push(`job ${job.state}/${job.outcome ?? "-"}, not succeeded/already_done`);
    const ledgerRows = rows.ledger.filter((r) => r.memo === job.memo_key).length;
    if (ledgerRows !== 1) why.push(`${ledgerRows} ledger rows for its memo_key: want exactly 1`);
    if (why.length > 0 || !first || !phase || !kill) {
      rejected.push({ jobId: job.id, why });
      continue;
    }
    candidates.push({
      jobId: job.id,
      traceId: job.trace_id,
      rootSpanId: job.root_span_id ?? null,
      workerA,
      workerB: phase.worker_id,
      attemptToken: Number(first.fencing_token),
      phaseToken: Number(phase.fencing_token),
      killedBy: { container: kill.container ?? `replica ${kill.replica}`, tMs: kill.tMs ?? null },
    });
  }
  return { candidates, rejected };
}

export interface TraceJudgement {
  ok: boolean;
  why: string[];
  /** The ranking's inputs. */
  /** Worker A's `commit.intent` span survived the kill. */
  intentShown: boolean;
  /** Worker A's irreversible `capability.step` (the Submit) survived the kill. */
  submitShown: boolean;
  spansOfA: number;
  spans: number;
  orphans: number;
}

/** The trace's rules for one row candidate. */
export function judgeTrace(c: RowCandidate, spans: readonly JaegerSpan[]): TraceJudgement {
  const why: string[] = [];
  const attemptId = attemptSpanId(c.traceId, c.attemptToken);
  const phaseId = phaseSpanId(c.traceId, c.phaseToken);
  const roots = spans.filter((s) => !s.parentSpanId);
  if (roots.length === 0) why.push("no root span");
  if (c.rootSpanId && !spans.some((s) => s.spanId === c.rootSpanId)) why.push("the job's root_span_id is not in the trace");
  const recovered = spans.find((s) => s.spanId === attemptId);
  if (!recovered) why.push("no span under attempt 1's deterministic id");
  else {
    if (recovered.name !== "job.attempt.recovered") why.push(`attempt 1's span is ${recovered.name}, not job.attempt.recovered`);
    if (recovered.attributes.worker_id !== c.workerA) why.push("job.attempt.recovered is not for worker A");
    if (recovered.attributes.commit_intent !== true) why.push("job.attempt.recovered has no commit_intent=true");
    if (recovered.attributes.synthesized !== true) why.push("job.attempt.recovered is not synthesized");
  }
  if (!spans.some((s) => s.name === "job.recover" && s.attributes.transition === "T6.4")) why.push("no job.recover (T6.4)");
  const verify = spans.find((s) => s.spanId === phaseId);
  if (!verify) why.push("no span under the T6.4 phase's deterministic id");
  else {
    if (verify.name !== "commit.verify") why.push(`the phase's span is ${verify.name}, not commit.verify`);
    if (verify.attributes.decision !== "already_done") why.push(`commit.verify decision ${String(verify.attributes.decision)}, not already_done`);
    if (verify.attributes.worker_id !== c.workerB) why.push("commit.verify is not worker B's");
  }
  if (!spans.some((s) => s.name === "verify.lookup" && s.parentSpanId === phaseId)) why.push("no verify.lookup under the verify");
  if (!spans.some((s) => s.name === "job.complete" && s.parentSpanId === phaseId)) why.push("no job.complete under the verify");
  const orphans = findOrphans(spans);
  if (orphans.length > 0) why.push(`${orphans.length} orphan span(s): ${orphans.map((o) => o.name).join(", ")}`);
  const ofA = spans.filter((s) => s.instanceId === c.workerA);
  const intentShown = ofA.some((s) => s.name === "commit.intent");
  const submitShown = ofA.some((s) => s.name === "capability.step" && s.attributes.irreversible === true);
  return { ok: why.length === 0, why, intentShown, submitShown, spansOfA: ofA.length, spans: spans.length, orphans: orphans.length };
}

/** Both of A's last spans before the kill are in the trace: its commit.intent and its Submit. */
export function fullStoryShown(j: Pick<TraceJudgement, "intentShown" | "submitShown">): boolean {
  return j.intentShown && j.submitShown;
}

/**
 * The qualifying jobs, best first: A's intent and Submit both shown, then the intent (observability-proof requires it:
 * the Submit's span rarely survives, D91), then the Submit, then more of A's spans, then the job id.
 */
export function rankPicks<T extends { jobId: string; judgement: TraceJudgement }>(qualifying: readonly T[]): T[] {
  return [...qualifying]
    .filter((q) => q.judgement.ok)
    .sort(
      (a, b) =>
        Number(fullStoryShown(b.judgement)) - Number(fullStoryShown(a.judgement)) ||
        Number(b.judgement.intentShown) - Number(a.judgement.intentShown) ||
        Number(b.judgement.submitShown) - Number(a.judgement.submitShown) ||
        b.judgement.spansOfA - a.judgement.spansOfA ||
        (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0),
    );
}

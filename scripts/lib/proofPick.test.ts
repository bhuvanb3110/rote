// scripts/lib/proofPick.ts: the trace screenshot's job, picked from the run's data (docs/history/plans/step-13c.md section 5,
// D72). Each rule rejects on its own, and the ranking.
import { describe, expect, it } from "vitest";
import { attemptSpanId, phaseSpanId } from "../../src/telemetry/index.js";
import type { JaegerSpan } from "./jaeger.js";
import { fullStoryShown, judgeTrace, rankPicks, rowCandidates, type PickRows, type RowCandidate } from "./proofPick.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const ROOT = "b7ad6b7169203331";
const A = "host-a-1-77";
const B = "host-b-1-12";

function rows(over: Partial<{ attempts: PickRows["attempts"]; phases: PickRows["phases"]; job: Partial<PickRows["jobs"][number]>; ledger: number; events: PickRows["events"] }> = {}): PickRows {
  return {
    jobs: [{ id: "j1", state: "succeeded", outcome: "already_done", memo_key: "m1", trace_id: TRACE, root_span_id: ROOT, ...over.job }],
    attempts: over.attempts ?? [{ job_id: "j1", attempt: 1, worker_id: A, fencing_token: "1", outcome: "crashed", commit_intent_at: "2026-12-09T10:00:00Z" }],
    phases: over.phases ?? [{ job_id: "j1", reason: "lease_expired_in_committing", worker_id: B, fencing_token: "2", decision: "already_done" }],
    ledger: Array.from({ length: over.ledger ?? 1 }, () => ({ memo: "m1" })),
    events: over.events ?? [{ kind: "kill", replica: 1, container: "rote-worker-1", tMs: 30_000, heldJobs: [{ id: "j1" }] }],
    hostnameOfReplica: new Map([
      [1, "host-a"],
      [2, "host-b"],
    ]),
  };
}

describe("rowCandidates", () => {
  it("the crash-after-Submit, verified-already-done job qualifies, with its workers, tokens and kill", () => {
    const { candidates, rejected } = rowCandidates(rows());
    expect(rejected).toEqual([]);
    expect(candidates).toEqual([
      { jobId: "j1", traceId: TRACE, rootSpanId: ROOT, workerA: A, workerB: B, attemptToken: 1, phaseToken: 2, killedBy: { container: "rote-worker-1", tMs: 30_000 } },
    ]);
  });

  it("ordinary jobs are neither candidates nor listed as rejected", () => {
    const r = rowCandidates(rows({ attempts: [{ job_id: "j1", attempt: 1, worker_id: A, fencing_token: "1", outcome: "success", commit_intent_at: "x" }], phases: [] }));
    expect(r).toEqual({ candidates: [], rejected: [] });
  });

  const rejects: Array<[string, Parameters<typeof rows>[0], RegExp]> = [
    ["a resubmit (attempt 2)", { attempts: [{ job_id: "j1", attempt: 1, worker_id: A, fencing_token: "1", outcome: "crashed", commit_intent_at: "x" }, { job_id: "j1", attempt: 2, worker_id: B, fencing_token: "3", outcome: "success", commit_intent_at: "y" }] }, /2 attempts/],
    ["killed before Submit (no intent)", { attempts: [{ job_id: "j1", attempt: 1, worker_id: A, fencing_token: "1", outcome: "crashed", commit_intent_at: null }] }, /no commit intent/],
    ["no kill of A's replica", { events: [{ kind: "kill", replica: 2, container: "rote-worker-2", heldJobs: [{ id: "j1" }] }] }, /no chaos kill/],
    ["a kill that did not hold the job", { events: [{ kind: "kill", replica: 1, container: "rote-worker-1", heldJobs: [] }] }, /no chaos kill/],
    ["a pause, not a kill", { events: [{ kind: "pause", replica: 1, container: "rote-worker-1", heldJobs: [{ id: "j1" }] }] }, /no chaos kill/],
    ["verified on A itself", { phases: [{ job_id: "j1", reason: "lease_expired_in_committing", worker_id: A, fencing_token: "2", decision: "already_done" }] }, /ran on the killed worker A/],
    ["resubmitted by the verify", { phases: [{ job_id: "j1", reason: "lease_expired_in_committing", worker_id: B, fencing_token: "2", decision: "resubmitted" }] }, /no T6.4 phase decided already_done/],
    ["another phase too", { phases: [{ job_id: "j1", reason: "lease_expired_in_committing", worker_id: B, fencing_token: "2", decision: "already_done" }, { job_id: "j1", reason: "reconcile", worker_id: B, fencing_token: "3", decision: "ok" }] }, /other phases too \(reconcile\)/],
    ["not succeeded / already_done", { job: { state: "needs_human", outcome: "crash_limit" } }, /not succeeded\/already_done/],
    ["two ledger rows", { ledger: 2 }, /2 ledger rows/],
  ];
  for (const [name, over, re] of rejects) {
    it(`rejects: ${name}`, () => {
      const r = rowCandidates(rows(over));
      expect(r.candidates).toEqual([]);
      expect(r.rejected).toHaveLength(1);
      expect(r.rejected[0]!.why.join("; ")).toMatch(re);
    });
  }
});

function span(name: string, id: string, parent: string | null, instanceId: string | null, attributes: Record<string, unknown> = {}): JaegerSpan {
  return { traceId: TRACE, spanId: id, parentSpanId: parent, name, instanceId, serviceName: null, startUs: 0, durationUs: 0, attributes };
}

const candidate: RowCandidate = { jobId: "j1", traceId: TRACE, rootSpanId: ROOT, workerA: A, workerB: B, attemptToken: 1, phaseToken: 2, killedBy: { container: "rote-worker-1", tMs: 1 } };

function goodTrace(): JaegerSpan[] {
  const att = attemptSpanId(TRACE, 1);
  const ph = phaseSpanId(TRACE, 2);
  return [
    span("job.enqueue", ROOT, null, null),
    span("job.attempt.recovered", att, ROOT, B, { worker_id: A, commit_intent: true, synthesized: true }),
    span("job.dequeue", "00000000000000a1", att, A),
    span("capability.step", "00000000000000a2", att, A, { irreversible: false }),
    span("capability.step", "00000000000000a3", att, A, { irreversible: true }),
    span("commit.intent", "00000000000000a4", att, A),
    span("job.recover", "00000000000000b1", ROOT, B, { transition: "T6.4" }),
    span("commit.verify", ph, ROOT, B, { decision: "already_done", worker_id: B }),
    span("verify.lookup", "00000000000000b2", ph, B),
    span("job.complete", "00000000000000b3", ph, B),
  ];
}

describe("judgeTrace", () => {
  it("the full story qualifies; A's intent, its Submit and its spans are counted", () => {
    const j = judgeTrace(candidate, goodTrace());
    expect(j).toEqual({ ok: true, why: [], intentShown: true, submitShown: true, spansOfA: 4, spans: 10, orphans: 0 });
    expect(fullStoryShown(j)).toBe(true);
  });

  it("a kill that took A's last export batch: still qualifies, but without the full story", () => {
    const noIntent = judgeTrace(candidate, goodTrace().filter((s) => s.name !== "commit.intent"));
    expect(noIntent).toMatchObject({ ok: true, intentShown: false, submitShown: true, spansOfA: 3 });
    expect(fullStoryShown(noIntent)).toBe(false);
    const noSubmit = judgeTrace(candidate, goodTrace().filter((s) => !(s.name === "capability.step" && s.attributes.irreversible === true)));
    expect(noSubmit).toMatchObject({ ok: true, intentShown: true, submitShown: false });
    expect(fullStoryShown(noSubmit)).toBe(false);
  });

  const breaks: Array<[string, (s: JaegerSpan[]) => JaegerSpan[], RegExp]> = [
    ["no root", (s) => s.filter((x) => x.name !== "job.enqueue").map((x) => (x.parentSpanId === ROOT ? { ...x, parentSpanId: null } : x)), /root_span_id is not in the trace/],
    ["the recovered attempt missing (A's children orphaned)", (s) => s.filter((x) => x.name !== "job.attempt.recovered"), /no span under attempt 1's deterministic id.*orphan/],
    ["commit_intent not set", (s) => s.map((x) => (x.name === "job.attempt.recovered" ? { ...x, attributes: { ...x.attributes, commit_intent: false } } : x)), /commit_intent=true/],
    ["no job.recover", (s) => s.filter((x) => x.name !== "job.recover"), /no job.recover/],
    ["the verify resubmitted", (s) => s.map((x) => (x.name === "commit.verify" ? { ...x, attributes: { ...x.attributes, decision: "resubmitted" } } : x)), /not already_done/],
    ["no lookup", (s) => s.filter((x) => x.name !== "verify.lookup"), /no verify.lookup/],
    ["no completion", (s) => s.filter((x) => x.name !== "job.complete"), /no job.complete/],
  ];
  for (const [name, mutate, re] of breaks) {
    it(`fails: ${name}`, () => {
      const j = judgeTrace(candidate, mutate(goodTrace()));
      expect(j.ok).toBe(false);
      expect(j.why.join("; ")).toMatch(re);
    });
  }
});

describe("rankPicks", () => {
  it("intent and Submit both shown first, then the intent, then the Submit, then more of A's spans, then the job id; failures dropped", () => {
    const j = (jobId: string, submitShown: boolean, spansOfA: number, ok = true, intentShown = false) => ({
      jobId,
      judgement: { ok, why: [], intentShown, submitShown, spansOfA, spans: 10, orphans: 0 },
    });
    const ranked = rankPicks([j("j5", false, 9), j("j4", true, 3), j("j3", true, 5), j("j2", true, 5), j("j1", true, 99, false), j("j7", true, 1, true, true), j("j6", false, 50, true, true)]);
    // j7 has both; j6 has the intent without the Submit, ahead of every intent-less job.
    expect(ranked.map((r) => r.jobId)).toEqual(["j7", "j6", "j2", "j3", "j4", "j5"]);
  });
});

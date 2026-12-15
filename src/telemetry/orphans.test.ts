// The orphan rule (src/telemetry/orphans.ts; step-13.md "Reviewer decisions on 13b", decision 2 as corrected; D92):
// an orphan is allowed only when its missing parent is the holder id of a row closed by a write whose worker emits
// that holder -- the holder itself, or the recovery that closed it `crashed`. Everything else must come out
// unexplained.
import { describe, expect, it } from "vitest";
import { attemptSpanId, phaseSpanId } from "./jobTrace.js";
import { closedByHolder, emitterOf, explainOrphans, findOrphans, holderIdOf, holderRowsFrom, recovererOf, type HolderRow, type TraceSpanLike } from "./orphans.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const OTHER = "4bf92f3577b34da6a3ce929d0e0e4736";
const ROOT = "00f067aa0ba902b7";
const ENDED = new Date("2026-12-09T10:00:00Z");

const span = (spanId: string, name: string, parentSpanId?: string, instanceId = "w-a", traceId = TRACE): TraceSpanLike => ({ traceId, spanId, name, parentSpanId, instanceId });
const attempt = (over: Partial<HolderRow> = {}): HolderRow => ({ kind: "attempt", jobId: "j-1", traceId: TRACE, fencingToken: 1, workerId: "w-a", endedAt: ENDED, closing: "success", ...over });
const phase = (over: Partial<HolderRow> = {}): HolderRow => ({ kind: "phase", jobId: "j-1", traceId: TRACE, fencingToken: 2, workerId: "w-b", endedAt: ENDED, closing: "already_done", ...over });

describe("findOrphans", () => {
  it("a span whose parent is in its trace, or a root, is not an orphan; one whose parent is missing is", () => {
    const a1 = attemptSpanId(TRACE, 1);
    const spans = [span(ROOT, "job.enqueue"), span(a1, "job.attempt", ROOT), span("1111111111111111", "job.dequeue", a1), span("2222222222222222", "commit.intent", "3333333333333333")];
    expect(findOrphans(spans)).toEqual([{ traceId: TRACE, spanId: "2222222222222222", name: "commit.intent", parentSpanId: "3333333333333333", instanceId: "w-a" }]);
  });

  it("`present` ids count as in the trace (a test without the API's root); a parent from ANOTHER trace does not", () => {
    const spans = [span("1111111111111111", "job.recover", ROOT), span(ROOT, "job.enqueue", undefined, "api", OTHER)];
    expect(findOrphans(spans)).toHaveLength(1);
    expect(findOrphans(spans, [ROOT])).toEqual([]);
  });

  it("a missing root makes every span under it an orphan (chaos passes no `present` ids)", () => {
    const spans = [span("1111111111111111", "job.recover", ROOT, "w-b"), span(phaseSpanId(TRACE, 2), "commit.verify", ROOT, "w-b")];
    expect(findOrphans(spans).map((o) => o.name)).toEqual(["job.recover", "commit.verify"]);
  });
});

describe("explainOrphans: only the after-complete window", () => {
  it("EXPLAINED: an attempt's children, when the same worker closed the attempt itself (T4 success) and its job.attempt never came", () => {
    const a1 = attemptSpanId(TRACE, 1);
    const orphans = findOrphans([span(ROOT, "job.enqueue", undefined, "api"), span("1111111111111111", "job.dequeue", a1), span("2222222222222222", "commit.intent", a1)]);
    const { explained, unexplained } = explainOrphans(orphans, [attempt()]);
    expect(unexplained).toEqual([]);
    expect(explained.map((e) => [e.orphan.name, e.row.kind, e.row.fencingToken])).toEqual([
      ["job.dequeue", "attempt", 1],
      ["commit.intent", "attempt", 1],
    ]);
  });

  it("EXPLAINED: a verify phase's lookups and job.complete, when the same worker's T7 closed it (and T8's deferred too)", () => {
    const p2 = phaseSpanId(TRACE, 2);
    const orphans = findOrphans([span(ROOT, "job.enqueue"), span("1111111111111111", "verify.lookup", p2, "w-b"), span("2222222222222222", "job.complete", p2, "w-b")]);
    expect(explainOrphans(orphans, [phase()]).unexplained).toEqual([]);
    expect(explainOrphans(orphans, [phase({ closing: "deferred" })]).unexplained).toEqual([]);
    // A reconcile's (R2) row is a phase too.
    expect(explainOrphans(orphans, [phase({ closing: "reconciled" })]).explained).toHaveLength(2);
  });

  it("EXPLAINED BY THE RULE (D92): a row recovery closed `crashed`, naming its recoverer: the recoverer is the emitter, at the recovery's write", () => {
    // Attempt 10's shape: A's children under A's attempt; B recovered it (T6.4) and was to synthesize the holder.
    const orphans = findOrphans([span("1111111111111111", "commit.intent", attemptSpanId(TRACE, 1)), span("2222222222222222", "capability.step", attemptSpanId(TRACE, 1))], [ROOT]);
    const row = attempt({ closing: "crashed", error: "lease expired in committing; recovered by w-b (T6.4 verify)" });
    const { explained, unexplained } = explainOrphans(orphans, [row]);
    expect(unexplained).toEqual([]);
    expect(explained.map((e) => e.emitter)).toEqual([
      { by: "recovery", workerId: "w-b", at: ENDED },
      { by: "recovery", workerId: "w-b", at: ENDED },
    ]);
    // A dead verifier's and a dead reconciler's phase, closed by T6.5 / R1 / R3: the same.
    const p = findOrphans([span("1111111111111111", "verify.lookup", phaseSpanId(TRACE, 2), "w-b")]);
    for (const error of ["lease expired in verifying; recovered by w-c (T6.5 verify)", "reconcile lease expired; re-claimed by w-c", "reconcile lease expired; the pass abandoned the job's reconcile (R3, w-c)"]) {
      expect(explainOrphans(p, [phase({ closing: "crashed", error })]).explained[0]?.emitter, error).toEqual({ by: "recovery", workerId: "w-c", at: ENDED });
    }
  });

  it("UNEXPLAINED: a `crashed` row whose text names no recoverer (nobody is known to emit its holder)", () => {
    const orphans = findOrphans([span("1111111111111111", "commit.intent", attemptSpanId(TRACE, 1))], [ROOT]);
    for (const error of [undefined, null, "", "lease expired in committing"]) {
      const { explained, unexplained } = explainOrphans(orphans, [attempt({ closing: "crashed", error })]);
      expect(explained, String(error)).toEqual([]);
      expect(unexplained[0]!.why).toMatch(/closed crashed by a recovery that names no recoverer/);
    }
  });

  it("the holder's own close: the holder is the emitter, at its closing write", () => {
    const orphans = findOrphans([span("1111111111111111", "job.dequeue", attemptSpanId(TRACE, 1))]);
    expect(explainOrphans(orphans, [attempt()]).explained[0]!.emitter).toEqual({ by: "holder", workerId: "w-a", at: ENDED });
  });

  it("UNEXPLAINED: a row the worker closed as lease_lost (nobody emits that holder: a different gap), illegal_transition, or a handed-off phase", () => {
    const a = findOrphans([span("1111111111111111", "job.dequeue", attemptSpanId(TRACE, 1))]);
    for (const closing of ["lease_lost", "illegal_transition"]) expect(explainOrphans(a, [attempt({ closing })]).unexplained, closing).toHaveLength(1);
    const p = findOrphans([span("1111111111111111", "verify.lookup", phaseSpanId(TRACE, 2), "w-b")]);
    expect(explainOrphans(p, [phase({ closing: "handed_off" })]).unexplained).toHaveLength(1);
  });

  it("UNEXPLAINED: another worker's orphan, an open row, a parent that is no holder id, and an orphan with no instance id", () => {
    const a1 = attemptSpanId(TRACE, 1);
    expect(explainOrphans(findOrphans([span("1111111111111111", "job.dequeue", a1, "w-zombie")]), [attempt()]).unexplained[0]!.why).toMatch(/held by w-a, the orphan came from w-zombie/);
    expect(explainOrphans(findOrphans([span("1111111111111111", "job.dequeue", a1)]), [attempt({ endedAt: null, closing: null })]).unexplained[0]!.why).toMatch(/still open/);
    expect(explainOrphans(findOrphans([span("1111111111111111", "job.recover", ROOT)]), [attempt()]).unexplained[0]!.why).toMatch(/no attempt's or phase's holder id/);
    const noInstance = findOrphans([{ traceId: TRACE, spanId: "1111111111111111", name: "job.dequeue", parentSpanId: a1 }]);
    expect(explainOrphans(noInstance, [attempt()]).unexplained).toHaveLength(1);
  });

  it("the token and the trace both matter: attempt 2's orphan is not explained by attempt 1's row, nor by the same token in another trace", () => {
    const orphans = findOrphans([span("1111111111111111", "job.dequeue", attemptSpanId(TRACE, 2))]);
    expect(explainOrphans(orphans, [attempt({ fencingToken: 1 }), attempt({ traceId: OTHER, fencingToken: 2 })]).unexplained).toHaveLength(1);
  });
});

describe("holderRowsFrom", () => {
  it("maps Postgres rows and saved-JSON rows alike: bigint tokens as strings, timestamps as Date or ISO text", () => {
    const rows = holderRowsFrom(
      [{ id: "j-1", trace_id: TRACE }],
      [
        { job_id: "j-1", fencing_token: "1", worker_id: "w-a", ended_at: "2026-12-09T10:00:00.000Z", outcome: "crashed" },
        { job_id: "j-unknown", fencing_token: 1, worker_id: "w-a", ended_at: null, outcome: null },
      ],
      [{ job_id: "j-1", fencing_token: 2, worker_id: "w-b", ended_at: ENDED, decision: "already_done" }],
    );
    expect(rows).toEqual([
      { kind: "attempt", jobId: "j-1", traceId: TRACE, fencingToken: 1, workerId: "w-a", endedAt: ENDED, closing: "crashed" },
      { kind: "phase", jobId: "j-1", traceId: TRACE, fencingToken: 2, workerId: "w-b", endedAt: ENDED, closing: "already_done" },
    ]);
  });
});

describe("closedByHolder and holderIdOf", () => {
  it("names the holder-closed outcomes; an open row is never closed", () => {
    for (const closing of ["success", "business_outcome", "needs_human", "failure", "aborted"]) expect(closedByHolder({ kind: "attempt", endedAt: ENDED, closing }), closing).toBe(true);
    for (const closing of ["crashed", "lease_lost", "illegal_transition"]) expect(closedByHolder({ kind: "attempt", endedAt: ENDED, closing }), closing).toBe(false);
    for (const closing of ["already_done", "resubmitted", "exhausted", "not_committed_final", "escalated", "deferred", "reconciled", "duplicate_suspected"]) {
      expect(closedByHolder({ kind: "phase", endedAt: ENDED, closing }), closing).toBe(true);
    }
    for (const closing of ["crashed", "lease_lost", "illegal_transition", "handed_off"]) expect(closedByHolder({ kind: "phase", endedAt: ENDED, closing }), closing).toBe(false);
    expect(closedByHolder({ kind: "attempt", endedAt: null, closing: null })).toBe(false);
  });

  it("is D68's deterministic id (jobTrace.ts)", () => {
    expect(holderIdOf(attempt())).toBe(attemptSpanId(TRACE, 1));
    expect(holderIdOf(phase())).toBe(phaseSpanId(TRACE, 2));
  });
});

describe("recovererOf and emitterOf (D92)", () => {
  it("reads the recoverer from the three texts recovery writes (recover.ts T6.x, reconcile.ts R1 and R3)", () => {
    expect(recovererOf("lease expired in committing; recovered by fb4e3c8f3192-7-cd5c (T6.4 verify)")).toBe("fb4e3c8f3192-7-cd5c");
    expect(recovererOf("lease expired in running; recovered by 766e328ebc03-7-3bb2 (T6.1 requeue)")).toBe("766e328ebc03-7-3bb2");
    expect(recovererOf("reconcile lease expired; re-claimed by 0f715756d9df-7-b7a3")).toBe("0f715756d9df-7-b7a3");
    expect(recovererOf("reconcile lease expired; the pass abandoned the job's reconcile (R3, 0f715756d9df-7-b7a3)")).toBe("0f715756d9df-7-b7a3");
    for (const none of [null, undefined, "", "lease lost", "recovered by", "re-claimed by w-1 and more"]) expect(recovererOf(none), String(none)).toBeNull();
  });

  it("nobody for an open row, lease_lost, illegal_transition or handed_off, even when the text names a worker", () => {
    const error = "recovered by w-b (T6.4 verify)";
    expect(emitterOf(attempt({ endedAt: null, closing: null, error }))).toBeNull();
    for (const closing of ["lease_lost", "illegal_transition"]) expect(emitterOf(attempt({ closing, error })), closing).toBeNull();
    expect(emitterOf(phase({ closing: "handed_off", error }))).toBeNull();
  });

  it("holderRowsFrom carries `error` when the rows have it, and leaves it out when they do not", () => {
    const [withError] = holderRowsFrom([{ id: "j-1", trace_id: TRACE }], [{ job_id: "j-1", fencing_token: 1, worker_id: "w-a", ended_at: ENDED, outcome: "crashed", error: "recovered by w-b (T6.1 requeue)" }], []);
    expect(withError).toMatchObject({ error: "recovered by w-b (T6.1 requeue)" });
    const [without] = holderRowsFrom([{ id: "j-1", trace_id: TRACE }], [{ job_id: "j-1", fencing_token: 1, worker_id: "w-a", ended_at: ENDED, outcome: "crashed" }], []);
    expect(without).not.toHaveProperty("error");
  });
});

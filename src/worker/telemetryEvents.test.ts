// rote_recoveries_total's kind label (step-13.md "Reviewer decisions on 13b", decision 1; docs/history/plans/step-13c.md
// section 2): own_verify for the worker's verify of its own run (T5), recovered for every phase the recovery sweep
// claimed (T6.4, T6.5, T6.7) and for T6.6's escalation. A fake Telemetry records the counts; no OpenTelemetry.
import { describe, expect, it } from "vitest";
import type { VerifyDecision } from "../fleet/stateMachine.js";
import { NO_TELEMETRY, OtelTelemetry, attemptSpanId, phaseSpanId, recoveryKind, seedCombinations, type Labels, type Telemetry } from "../telemetry/index.js";
import type { RecoveredJob } from "./recover.js";
import { recordReconcileClaimSpans, recordRecovery, recordRecoverySpans, recordVerifyDecision, replicaOfWorkerId } from "./telemetryEvents.js";

function counting(): { telemetry: Telemetry; counts: Array<{ name: string; labels?: Labels }> } {
  const counts: Array<{ name: string; labels?: Labels }> = [];
  return { telemetry: { ...NO_TELEMETRY, count: (name, labels) => void counts.push({ name, labels }) }, counts };
}

const decision = (d: VerifyDecision["decision"], to: string): VerifyDecision => ({ decision: d, to }) as unknown as VerifyDecision;
const recoveries = (counts: Array<{ name: string; labels?: Labels }>) => counts.filter((c) => c.name === "rote_recoveries_total").map((c) => c.labels);

describe("rote_recoveries_total{result, kind}", () => {
  it("T5 (the worker's own verify) is own_verify; T6.4, T6.5 and T6.7 (claimed by the sweep) are recovered", () => {
    for (const [label, kind] of [["T5", "own_verify"], ["T6.4", "recovered"], ["T6.5", "recovered"], ["T6.7", "recovered"]] as const) {
      const { telemetry, counts } = counting();
      recordVerifyDecision(telemetry, decision("already_done", "succeeded"), undefined, label);
      expect(recoveries(counts), label).toEqual([{ result: "already_done", kind }]);
    }
  });

  it("each of the brief's three results carries the kind; deferred and the other decisions are not recoveries", () => {
    const { telemetry, counts } = counting();
    recordVerifyDecision(telemetry, decision("resubmitted", "queued"), undefined, "T5");
    recordVerifyDecision(telemetry, decision("escalated", "needs_human"), undefined, "T6.4");
    recordVerifyDecision(telemetry, decision("deferred", "verifying"), undefined, "T6.4");
    recordVerifyDecision(telemetry, decision("exhausted", "failed"), undefined, "T6.4");
    expect(recoveries(counts)).toEqual([
      { result: "resubmitted", kind: "own_verify" },
      { result: "escalated", kind: "recovered" },
    ]);
  });

  it("T6.6's escalation is a recovery's: escalated / recovered", () => {
    const { telemetry, counts } = counting();
    const r = { from: "verifying", action: { kind: "escalate", crash: true, label: "T6.6", to: "needs_human", outcome: "crash_limit" } } as unknown as RecoveredJob;
    recordRecovery(telemetry, r);
    expect(recoveries(counts)).toEqual([{ result: "escalated", kind: "recovered" }]);
  });

  it("recoveryKind: only T5 is own_verify (an absent label is a recovery's, the conservative reading)", () => {
    expect([recoveryKind("T5"), recoveryKind("T6.4"), recoveryKind("T6.7"), recoveryKind(undefined)]).toEqual(["own_verify", "recovered", "recovered", "recovered"]);
  });

  it("seedCombinations: the cartesian product for two labels, one series per value for one, nothing for none", () => {
    expect(seedCombinations({ result: ["a", "b"], kind: ["x", "y"] })).toEqual([
      { result: "a", kind: "x" },
      { result: "a", kind: "y" },
      { result: "b", kind: "x" },
      { result: "b", kind: "y" },
    ]);
    expect(seedCombinations({ kind: ["p", "q"] })).toEqual([{ kind: "p" }, { kind: "q" }]);
    expect(seedCombinations({})).toEqual([]);
  });
});

// D83's amendment (Step 17b): a synthesized holder describes the DEAD worker, so its `replica` is the dead worker's
// (from its worker id) and the recovering process's own replica is `emitted_by_replica`. The rest stays the recoverer's.
describe("a synthesized span's replica", () => {
  const TRACE = "0af7651916cd43dd8448eb211c80319c";
  const ROOT = "b7ad6b7169203331";
  const RECOVERER = "fb4e3c8f3192-7-cd5c";
  const recovererTelemetry = () => new OtelTelemetry({ serviceName: "rote-worker", instanceId: RECOVERER, replica: "fb4e3c8f3192", traces: { kind: "memory" }, metrics: false });
  const recovered = (deadAttemptWorker: string, deadPhaseWorker: string) =>
    ({
      jobId: "j-1",
      from: "verifying",
      action: { kind: "verify", label: "T6.5", crash: true },
      crashes: 2,
      leaseCrashes: 0,
      previousToken: 3,
      fencingToken: 4,
      trace: { traceId: TRACE, rootSpanId: ROOT },
      leaseExpiresAt: new Date(Date.now() - 1000),
      deadAttempt: { attempt: 1, workerId: deadAttemptWorker, startedAt: new Date(Date.now() - 5000), commitIntent: true },
      deadPhase: { workerId: deadPhaseWorker, startedAt: new Date(Date.now() - 4000), reason: "lease_expired_in_committing" },
    }) as unknown as RecoveredJob;
  const byName = async (t: OtelTelemetry) => {
    await t.flush(1000);
    return new Map(t.finishedSpans().map((s) => [s.name, s]));
  };

  it("replicaOfWorkerId: the hostname of <hostname>-<pid>-<4 hex> (a hostname may hold hyphens); null for any other shape", () => {
    expect(replicaOfWorkerId("766e328ebc03-7-3bb2")).toBe("766e328ebc03");
    expect(replicaOfWorkerId("my-laptop-12345-0a9f")).toBe("my-laptop");
    for (const other of ["w-1", "dead-worker", "rescuer", "766e328ebc03-7-3bb", "766e328ebc03-x-3bb2", "-7-3bb2", ""]) expect(replicaOfWorkerId(other), other).toBeNull();
  });

  it("job.attempt.recovered and the synthesized commit.verify carry their dead worker's replica; job.recover keeps the recoverer's", async () => {
    const t = recovererTelemetry();
    recordRecoverySpans(t, recovered("766e328ebc03-7-3bb2", "0f715756d9df-7-b7a3"), RECOVERER);
    const spans = await byName(t);
    expect(spans.get("job.attempt.recovered")).toMatchObject({ spanId: attemptSpanId(TRACE, 3), attributes: { worker_id: "766e328ebc03-7-3bb2", synthesized: true, replica: "766e328ebc03", emitted_by_replica: "fb4e3c8f3192" } });
    expect(spans.get("commit.verify")).toMatchObject({ spanId: phaseSpanId(TRACE, 3), attributes: { worker_id: "0f715756d9df-7-b7a3", synthesized: true, replica: "0f715756d9df", emitted_by_replica: "fb4e3c8f3192" } });
    expect(spans.get("job.recover")!.attributes).toMatchObject({ worker_id: RECOVERER, replica: "fb4e3c8f3192" });
    expect(spans.get("job.recover")!.attributes).not.toHaveProperty("emitted_by_replica");
    await t.shutdown(100);
  });

  it("a dead worker id of another shape: no `replica` (never the recoverer's), still `emitted_by_replica`", async () => {
    const t = recovererTelemetry();
    recordRecoverySpans(t, recovered("w-1", "w-2"), RECOVERER);
    const spans = await byName(t);
    for (const name of ["job.attempt.recovered", "commit.verify"]) {
      expect(spans.get(name)!.attributes, name).not.toHaveProperty("replica");
      expect(spans.get(name)!.attributes, name).toMatchObject({ emitted_by_replica: "fb4e3c8f3192" });
    }
    await t.shutdown(100);
  });

  it("a dead reconciler's job.reconcile, synthesized by the next claim: the same", async () => {
    const t = recovererTelemetry();
    recordReconcileClaimSpans(t, { trace: { traceId: TRACE, rootSpanId: ROOT }, previousToken: 6, leaseExpiresAt: new Date(), state: "succeeded", deadPhase: { workerId: "06b9c4843677-7-0c1d", startedAt: new Date(Date.now() - 3000) } });
    const spans = await byName(t);
    expect(spans.get("job.reconcile")).toMatchObject({ spanId: phaseSpanId(TRACE, 6), attributes: { synthesized: true, replica: "06b9c4843677", emitted_by_replica: "fb4e3c8f3192" } });
    await t.shutdown(100);
  });
});

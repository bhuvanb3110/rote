// scripts/lib/jaeger.ts: Jaeger's trace JSON read back, the kill-window check with the clock offset, and the orphan
// measurement chaos runs (docs/history/plans/step-13c.md sections 4 and 6; D71, D92).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attemptSpanId, phaseSpanId } from "../../src/telemetry/jobTrace.js";
import { clockOffset, countLogLinesAfter, killInWindow, measureOrphans, parseJaegerTraces, type KillEventLike } from "./jaeger.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const ROOT = "b7ad6b7169203331";
const A = "worker-host-a-1-77";
const B = "worker-host-b-1-12";

function raw(spans: Array<{ id: string; name: string; parent?: string; proc: string; tags?: Record<string, unknown> }>) {
  return {
    data: [
      {
        traceID: TRACE,
        spans: spans.map((s) => ({
          traceID: TRACE,
          spanID: s.id,
          operationName: s.name,
          references: s.parent ? [{ refType: "CHILD_OF", traceID: TRACE, spanID: s.parent }] : [],
          startTime: 1_765_000_000_000_000,
          duration: 1000,
          tags: Object.entries(s.tags ?? {}).map(([key, value]) => ({ key, type: typeof value === "boolean" ? "bool" : "string", value })),
          processID: s.proc,
        })),
        processes: {
          p1: { serviceName: "rote-api", tags: [] },
          p2: { serviceName: "rote-worker", tags: [{ key: "service.instance.id", type: "string", value: A }] },
          p3: { serviceName: "rote-worker", tags: [{ key: "service.instance.id", type: "string", value: B }] },
        },
      },
    ],
  };
}

describe("parseJaegerTraces", () => {
  it("reads ids, the CHILD_OF parent, the process's service.instance.id and the span's tags", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: holder, name: "job.attempt", parent: ROOT, proc: "p2", tags: { "commit.intent": true } },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
      ]),
    );
    expect(spans.map((s) => [s.name, s.parentSpanId, s.instanceId, s.serviceName])).toEqual([
      ["job", null, null, "rote-api"],
      ["job.attempt", ROOT, A, "rote-worker"],
      ["job.dequeue", holder, A, "rote-worker"],
    ]);
    expect(spans[1]!.attributes["commit.intent"]).toBe(true);
  });

  it("pads ids Jaeger printed without leading zeros, and ignores a FOLLOWS_FROM reference", () => {
    const [s] = parseJaegerTraces({
      data: [{ spans: [{ traceID: "1c80319c", spanID: "aa", operationName: "x", references: [{ refType: "FOLLOWS_FROM", traceID: "1c80319c", spanID: "bb" }] }], processes: {} }],
    });
    expect(s).toMatchObject({ traceId: "0".repeat(24) + "1c80319c", spanId: "00000000000000aa", parentSpanId: null, instanceId: null });
  });

  it("an answer without data is no spans", () => {
    expect(parseJaegerTraces({ data: null, errors: [{ code: 404, msg: "trace not found" }] })).toEqual([]);
    expect(parseJaegerTraces(null)).toEqual([]);
  });
});

describe("clockOffset", () => {
  it("takes the sample with the shortest round trip; half of it is the error", () => {
    expect(
      clockOffset([
        { hostBeforeMs: 1000, dbMs: 1700, hostAfterMs: 1400 },
        { hostBeforeMs: 2000, dbMs: 2510, hostAfterMs: 2020 },
      ]),
    ).toEqual({ offsetMs: 500, errorMs: 10 });
  });
  it("refuses no samples", () => {
    expect(() => clockOffset([])).toThrow(/no samples/);
  });
});

describe("killInWindow", () => {
  const hosts = new Map([
    [1, "worker-host-a"],
    [2, "worker-host-b"],
  ]);
  const ended = new Date("2026-12-09T10:00:10.000Z"); // database clock
  const kill = (replica: number, issued: string, returned: string): KillEventLike => ({ kind: "kill", replica, container: `rote-worker-${replica}`, issuedAt: issued, returnedAt: returned });

  it("finds the kill of the row's worker's replica inside [ended_at, ended_at + window], on the host clock", () => {
    // The database is 2 s ahead: ended_at 10:00:10 db = 10:00:08 host.
    const e = kill(1, "2026-12-09T10:00:08.300Z", "2026-12-09T10:00:09.100Z");
    expect(killInWindow({ workerId: A, endedAt: ended }, [e], hosts, { offsetMs: 2000, windowMs: 3000 })).toBe(e);
    // Without the offset the same kill is 1.7 s before ended_at: outside.
    expect(killInWindow({ workerId: A, endedAt: ended }, [e], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
  });

  it("a kill of another replica, or one too late, or one before the close, does not count", () => {
    const row = { workerId: A, endedAt: ended };
    expect(killInWindow(row, [kill(2, "2026-12-09T10:00:10.100Z", "2026-12-09T10:00:10.900Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:13.500Z", "2026-12-09T10:00:14.000Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:08.000Z", "2026-12-09T10:00:09.900Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    // The tolerance (the offset's error bound) widens both ends.
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:08.000Z", "2026-12-09T10:00:09.900Z")], hosts, { offsetMs: 0, windowMs: 3000, toleranceMs: 150 })).not.toBeNull();
  });

  it("an event without issuedAt / returnedAt (a pre-13c run), a pause, or an open row never counts", () => {
    const row = { workerId: A, endedAt: ended };
    expect(killInWindow(row, [{ kind: "kill", replica: 1 }], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [{ kind: "pause", replica: 1, issuedAt: "2026-12-09T10:00:10.100Z", returnedAt: "2026-12-09T10:00:10.200Z" }], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow({ workerId: A, endedAt: null }, [kill(1, "2026-12-09T10:00:10.100Z", "2026-12-09T10:00:10.200Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
  });
});

describe("measureOrphans", () => {
  const hosts = new Map([
    [1, "worker-host-a"],
    [2, "worker-host-b"],
  ]);
  const job = { id: "j1", trace_id: TRACE, root_span_id: ROOT };
  const attempt = (o: Partial<{ fencing_token: number; worker_id: string; ended_at: string | null; outcome: string | null; error: string | null }>) => ({
    job_id: "j1",
    fencing_token: 1,
    worker_id: A,
    ended_at: "2026-12-09T10:00:10.000Z",
    outcome: "success",
    ...o,
  });
  const base = { jobs: [job], phases: [], hostnameOfReplica: hosts, offsetMs: 0, toleranceMs: 0, windowMs: 3000 };
  const killA = { kind: "kill", replica: 1, container: "rote-worker-1", issuedAt: "2026-12-09T10:00:10.200Z", returnedAt: "2026-12-09T10:00:11.000Z" };

  it("a complete trace: no orphans, measured, no problem", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: holder, name: "job.attempt", parent: ROOT, proc: "p2" },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
      ]),
    );
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [] });
    expect(r).toMatchObject({ measured: true, jobs: 1, spans: 3, count: 0, explained: 0, unexplained: 0, tracesMissing: [], rootsMissing: [], problems: [] });
  });

  it("the after-complete window: the holder is missing, the row was closed by A, A was killed in the window -> explained", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
        { id: "00000000000000ab", name: "job.complete", parent: holder, proc: "p2" },
      ]),
    );
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(r).toMatchObject({ count: 2, explained: 2, unexplained: 0, orphanJobs: ["j1"], problems: [] });
    expect(r.findings[0]!.explanation).toMatch(/after-complete window: attempt token 1 of worker-host-a-1-77, closed success .* killed by the kill of rote-worker-1/);
  });

  it("the same orphans with no kill in the window are unexplained, and fail", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" }]));
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [] });
    expect(r).toMatchObject({ count: 1, explained: 0, unexplained: 1 });
    expect(r.findings[0]!.explanation).toMatch(/no kill of worker-host-a-1-77's replica/);
    expect(r.problems).toEqual(["1 unexplained orphan span(s) (jobs j1)"]);
  });

  it("an orphan under a row the holder did not close (lease_lost), or held by another worker, is unexplained even with a kill", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" }]));
    const lost = measureOrphans({ ...base, attempts: [attempt({ outcome: "lease_lost" })], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(lost.findings[0]).toMatchObject({ explained: false, explanation: "attempt token 1 was not closed by its holder (lease_lost)" });
    const other = measureOrphans({ ...base, attempts: [attempt({ worker_id: B })], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(other.findings[0]!.explanation).toMatch(/held by worker-host-b-1-12, the orphan came from worker-host-a-1-77/);
  });

  it("a phase holder: explained the same way", () => {
    const holder = phaseSpanId(TRACE, 2);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000ac", name: "bank.lookup", parent: holder, proc: "p2" }]));
    const r = measureOrphans({
      ...base,
      attempts: [attempt({ outcome: "crashed" })],
      phases: [{ job_id: "j1", fencing_token: "2", worker_id: A, ended_at: "2026-12-09T10:00:10.000Z", decision: "already_done" }],
      spansByJob: new Map([["j1", spans]]),
      events: [killA],
    });
    expect(r).toMatchObject({ explained: 1, unexplained: 0 });
  });

  // D92: the recovery's window. A's attempt was closed `crashed` by B's recovery, which synthesizes A's holder right
  // after its transaction; B killed inside that window loses it, and A's exported children are orphans.
  const killB = { kind: "kill", replica: 2, container: "rote-worker-2", issuedAt: "2026-12-09T10:00:10.700Z", returnedAt: "2026-12-09T10:00:11.300Z" };
  const recovered = (error: string | null) => attempt({ outcome: "crashed", error });
  const childrenOfA = () => {
    const holder = attemptSpanId(TRACE, 1);
    return parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000aa", name: "commit.intent", parent: holder, proc: "p2" }, { id: "00000000000000ab", name: "capability.step", parent: holder, proc: "p2" }]));
  };

  it("the recovery window (D92): a `crashed` row, its recoverer B killed within the window after the recovery write -> explained", () => {
    const r = measureOrphans({ ...base, attempts: [recovered("lease expired in committing; recovered by worker-host-b-1-12 (T6.4 verify)")], spansByJob: new Map([["j1", childrenOfA()]]), events: [killB] });
    expect(r).toMatchObject({ count: 2, explained: 2, unexplained: 0, problems: [] });
    expect(r.findings[0]!.explanation).toMatch(
      /^recovery window: attempt token 1 of worker-host-a-1-77, closed crashed at .* by the recovery of worker-host-b-1-12, which synthesizes the holder; killed by the kill of rote-worker-2/,
    );
  });

  it("the same shape fails without the recoverer's kill: none at all, only the DEAD holder's, or B's too late", () => {
    const row = recovered("lease expired in committing; recovered by worker-host-b-1-12 (T6.4 verify)");
    const late = { ...killB, issuedAt: "2026-12-09T10:00:13.200Z", returnedAt: "2026-12-09T10:00:13.900Z" };
    for (const [what, events] of [["no kill", []], ["the dead holder's kill only", [killA]], ["B killed 3.2 s after", [late]]] as const) {
      const r = measureOrphans({ ...base, attempts: [row], spansByJob: new Map([["j1", childrenOfA()]]), events });
      expect(r, what).toMatchObject({ count: 2, explained: 0, unexplained: 2, problems: ["2 unexplained orphan span(s) (jobs j1)"] });
      expect(r.findings[0]!.explanation, what).toMatch(/no kill of worker-host-b-1-12's replica overlaps/);
    }
  });

  it("a `crashed` row that names no recoverer is unexplained, whoever was killed", () => {
    const r = measureOrphans({ ...base, attempts: [recovered(null)], spansByJob: new Map([["j1", childrenOfA()]]), events: [killA, killB] });
    expect(r).toMatchObject({ explained: 0, unexplained: 2 });
    expect(r.findings[0]!.explanation).toBe("attempt token 1 was closed crashed by a recovery that names no recoverer");
  });

  it("a missing root shows up (rootsMissing) and its children are unexplained; a missing trace fails", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: holder, name: "job.attempt", parent: ROOT, proc: "p2" }]));
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(r.rootsMissing).toEqual(["j1"]);
    expect(r.findings[0]).toMatchObject({ explained: false, explanation: "its missing parent is no attempt's or phase's holder id" });
    const none = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map(), events: [] });
    expect(none.tracesMissing).toEqual(["j1"]);
    expect(none.problems).toEqual(["1 job(s) with no trace in Jaeger (j1)"]);
  });
});

// The real run (D92): Step 17's observability attempt 10 failed on 13 orphans while its ledger read 300/300 ok. Its saved
// rows, events and orphan traces, judged again: the generalized rule excuses them by the recovering worker's kill, and
// the same files without that kill fail on the 13 the run failed on (and on the 15 that same kill explained before).
describe("measureOrphans on Step 17's attempt 10 (the recovering worker killed in its own export window)", () => {
  const DIR = path.join("evidence", "history", "step-17", "observability-attempt-10-orphans-recovering-worker-killed", "chaos");
  const read = (f: string) => readFileSync(path.join(DIR, f), "utf8");
  const JOB = "a88b7e71-312c-4858-b3f3-f9f02a235d1b";
  // From the run's check.txt: "replicas: rote-worker-1=0f715756d9df, ..." and "Database clock - host clock: 0.5 ms (+/- 1 ms)".
  const hosts = new Map([
    [1, "0f715756d9df"],
    [2, "fb4e3c8f3192"],
    [3, "06b9c4843677"],
    [4, "766e328ebc03"],
  ]);
  const traces = JSON.parse(read("orphan-traces.json")) as Record<string, unknown>;
  const jobs = (JSON.parse(read("jobs.json")) as Array<{ id: string; trace_id: string; root_span_id: string | null }>).filter((j) => j.id in traces);
  const events = read("events.jsonl")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as KillEventLike);
  // The kill of rote-worker-2 (fb4e3c8f3192-7-cd5c, the recoverer): issued 155 ms after its recovery write at
  // 11:20:03.993Z, returned at 11:20:04.739Z (the event's `at`, 11:20:04.744Z, is when chaos logged it).
  const isRecovererKill = (e: KillEventLike) => e.kind === "kill" && e.replica === 2 && e.issuedAt === "2026-12-14T11:20:04.148Z";
  const judge = (evs: readonly KillEventLike[]) =>
    measureOrphans({
      jobs,
      attempts: JSON.parse(read("attempts.json")) as Parameters<typeof measureOrphans>[0]["attempts"],
      phases: JSON.parse(read("verifications.json")) as Parameters<typeof measureOrphans>[0]["phases"],
      spansByJob: new Map(Object.entries(traces).map(([id, t]) => [id, parseJaegerTraces(t)])),
      events: evs,
      hostnameOfReplica: hosts,
      offsetMs: 0.5,
      toleranceMs: 1,
      windowMs: 3000,
    });
  const runFailedOn = (JSON.parse(read("orphans.json")) as { findings: Array<{ spanId: string; explained: boolean }> }).findings.filter((f) => !f.explained).map((f) => f.spanId);

  it("the saved run is what this test assumes: 5 orphan traces, exactly one kill of the recoverer, 13 orphans the run failed on", () => {
    expect(jobs).toHaveLength(5);
    expect(events.filter(isRecovererKill)).toHaveLength(1);
    expect(runFailedOn).toHaveLength(13);
  });

  it("EXCUSED: all 70 orphans explained, the 13 on job a88b7e71 by the kill of the worker that recovered it", () => {
    const r = judge(events);
    expect(r).toMatchObject({ count: 70, explained: 70, unexplained: 0, problems: [] });
    const recovery = r.findings.filter((f) => f.jobId === JOB);
    expect(recovery.map((f) => f.spanId).sort()).toEqual([...runFailedOn].sort());
    for (const f of recovery) {
      expect(f.explanation).toMatch(
        /^recovery window: attempt token 3 of 766e328ebc03-7-3bb2, closed crashed at 2026-12-14T11:20:03\.993Z by the recovery of fb4e3c8f3192-7-cd5c, which synthesizes the holder; killed by the kill of rote-worker-2 issued 2026-12-14T11:20:04\.148Z, returned 2026-12-14T11:20:04\.739Z$/,
      );
    }
  });

  it("FAILS without that kill: the same 13 orphans unexplained, plus the 15 that kill already explained under D71", () => {
    // The same kill also took the recoverer's own job 717a0aa8, 15 ms after its `success` write (11:20:03.978Z): the
    // run explained those 15 orphans by it (the after-complete window). Without the kill, both fail.
    const originallyByThatKill = (JSON.parse(read("orphans.json")) as { findings: Array<{ jobId: string; spanId: string; explanation: string }> }).findings
      .filter((f) => f.explanation.includes("issued 2026-12-14T11:20:04.148Z"))
      .map((f) => f.spanId);
    expect(originallyByThatKill).toHaveLength(15);
    const r = judge(events.filter((e) => !isRecovererKill(e)));
    expect(r).toMatchObject({ count: 70, explained: 42, unexplained: 28 });
    const failed = r.findings.filter((f) => !f.explained);
    expect(failed.filter((f) => f.jobId === JOB).map((f) => f.spanId).sort()).toEqual([...runFailedOn].sort());
    expect(failed.filter((f) => f.jobId !== JOB).map((f) => f.spanId).sort()).toEqual([...originallyByThatKill].sort());
    for (const f of failed) expect(f.explanation).toMatch(/no kill of fb4e3c8f3192-7-cd5c's replica overlaps/);
    expect(r.problems).toEqual([`28 unexplained orphan span(s) (jobs ${JOB}, 717a0aa8-a07c-456f-8fe3-db497c302fae)`]);
  });
});

describe("countLogLinesAfter", () => {
  it("counts matching lines whose compose timestamp (nanoseconds) is at or after the moment", () => {
    const logs = [
      "worker-1  | 2026-12-09T10:00:00.999999999Z {\"msg\":\"telemetry: degraded\"}",
      "worker-2  | 2026-12-09T10:00:01.000000001Z {\"msg\":\"telemetry: degraded\"}",
      "api-1  | 2026-12-09T10:00:05.5Z {\"msg\":\"telemetry: degraded\"}",
      "worker-1  | 2026-12-09T10:00:06.000000000Z {\"msg\":\"job done\"}",
    ].join("\n");
    expect(countLogLinesAfter(logs, /telemetry: degraded/, Date.parse("2026-12-09T10:00:01.000Z"))).toBe(2);
  });
});

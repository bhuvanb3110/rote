// The breaker demo's judge (docs/history/plans/step-14.md section 7): every item, with a passing and a failing case each.
import { describe, expect, it } from "vitest";
import { judgeBreakerDemo, openWindows, type DemoAttempt, type DemoBreakerEvent, type DemoObservation } from "./breakerJudge.js";

const T = (s: number) => 1_000_000 + s * 1000;
const att = (jobId: string, tenant: string, start: number, end: number | null, outcome: string | null, capability = "transfer"): DemoAttempt => ({
  jobId,
  capability,
  tenant,
  startedAt: T(start),
  endedAt: end === null ? null : T(end),
  outcome,
});
const ev = (at: number, from: string, to: string, reason: string, jobId: string | null = null, tenant = "tenant-b", capability = "transfer"): DemoBreakerEvent => ({
  at: T(at),
  capability,
  tenant,
  from,
  to,
  reason,
  jobId,
});

/** A clean hard-mode run: 5 tenant-b failures open it at 25 s, one probe fails at 86 s, the break goes off at 90 s, the next probe closes it. */
function clean(over: Partial<DemoObservation> = {}): DemoObservation {
  return {
    target: { capability: "transfer", tenant: "tenant-b" },
    controls: [
      { capability: "transfer", tenant: "tenant-a" },
      { capability: "transfer", tenant: "tenant-c" },
      { capability: "member-lookup", tenant: "tenant-b" },
    ],
    failures: 5,
    maxConcurrent: { "tenant-a": 2, "tenant-b": 2, "tenant-c": 2 },
    breakOffAt: T(90),
    attempts: [
      att("b1", "tenant-b", 20, 21, "failure"),
      att("b2", "tenant-b", 20, 21, "failure"),
      att("b3", "tenant-b", 21, 22, "failure"),
      att("b4", "tenant-b", 22, 23, "failure"),
      att("b5", "tenant-b", 23, 25, "failure"),
      att("b6", "tenant-b", 24, 26, "failure"), // in flight when it tripped
      att("b1", "tenant-b", 85, 86, "failure"), // the first probe
      att("b2", "tenant-b", 147, 149, "success"), // the second probe
      att("b3", "tenant-b", 150, 152, "success"),
      att("a1", "tenant-a", 30, 32, "success"),
      att("c1", "tenant-c", 40, 42, "success"),
      att("l1", "tenant-b", 50, 51, "success", "member-lookup"),
    ],
    events: [
      ev(25, "closed", "open", "consecutive_failures", "b5"),
      ev(85, "open", "half_open", "cooldown_elapsed", "b1"),
      ev(86, "half_open", "open", "probe_failed", "b1"),
      ev(147, "open", "half_open", "cooldown_elapsed", "b2"),
      ev(149, "half_open", "closed", "probe_succeeded", "b2"),
    ],
    finalStates: { "transfer/tenant-a": "closed", "transfer/tenant-b": "closed", "transfer/tenant-c": "closed", "member-lookup/tenant-b": "closed" },
    jobs: ["b1", "b2", "b3", "b4", "b5", "b6", "a1", "c1"].map((id) => ({ id, capability: "transfer", tenant: `tenant-${id[0]}`, state: "succeeded", outcome: "success", settled: true })),
    samples: [
      { at: T(20), active: { "tenant-a": 2, "tenant-b": 2, "tenant-c": 1 } },
      { at: T(60), active: { "tenant-a": 1, "tenant-b": 0, "tenant-c": 2 } },
    ],
    oracle: { pass: true, bad: {} },
    counterfactual: false,
    ...over,
  };
}

const item = (o: DemoObservation, n: number) => judgeBreakerDemo(o).items.find((i) => i.item === n)!;

describe("judgeBreakerDemo", () => {
  it("a clean hard-mode run passes every item, with the numbers the README quotes", () => {
    const v = judgeBreakerDemo(clean());
    expect(v.items.map((i) => [i.item, i.pass])).toEqual([[1, true], [2, true], [3, true], [4, true], [5, true], [6, true], [7, true]]);
    expect(v.pass).toBe(true);
    expect(v.numbers).toMatchObject({
      failedTargetAttemptsBeforeOpen: 5,
      failedTargetAttempts: 7,
      failedJobs: 0,
      opens: 2,
      openWindows: [{ from: T(25), to: T(149) }],
      controlCompletionsDuringOpen: { "transfer/tenant-a": 1, "transfer/tenant-c": 1, "member-lookup/tenant-b": 1 },
      maxActive: { "tenant-a": 2, "tenant-b": 2, "tenant-c": 2 },
    });
    expect(item(clean(), 1).detail).toBe("first open (consecutive_failures) after 5 failed transfer/tenant-b attempt(s); bound 5 + 2 - 1 = 6");
  });

  it("item 1: more than K + (max_concurrent - 1) failures before the first open fails; never opening fails", () => {
    const late = clean({ events: clean().events.map((e, i) => (i === 0 ? { ...e, at: T(87) } : e)) });
    expect(item(late, 1)).toMatchObject({ pass: false });
    expect(item(late, 1).detail).toMatch(/after 7 failed transfer\/tenant-b attempt\(s\); bound 5 \+ 2 - 1 = 6/);
    expect(item(clean({ events: [] }), 1)).toMatchObject({ pass: false, detail: "transfer/tenant-b never opened (7 failed attempt(s) in all)" });
    // A low-confidence open (drift) counts no failure at all.
    const drift = clean({ events: [ev(25, "closed", "open", "low_confidence", "b5"), ...clean().events.slice(1)] });
    expect(item(drift, 1).pass).toBe(true);
  });

  it("item 2: a target attempt that starts in an open window and is not its probe fails", () => {
    const leaked = clean({ attempts: [...clean().attempts, att("b4", "tenant-b", 60, 61, "failure")] });
    expect(item(leaked, 2)).toMatchObject({ pass: false });
    expect(item(leaked, 2).detail).toMatch(/NOT probes: b4$/);
    // A probe's job that starts BEFORE its claim is not that probe.
    const early = clean({ attempts: [...clean().attempts, att("b2", "tenant-b", 100, 101, "failure")] });
    expect(item(early, 2).pass).toBe(false);
  });

  it("item 3: a control with no completion during the open windows fails; so does any other breaker opening", () => {
    const starved = clean({ attempts: clean().attempts.filter((a) => a.tenant !== "tenant-c") });
    expect(item(starved, 3)).toMatchObject({ pass: false });
    expect(item(starved, 3).detail).toMatch(/transfer\/tenant-c 0/);
    const otherOpen = clean({ events: [...clean().events, ev(60, "closed", "open", "consecutive_failures", "a1", "tenant-a")] });
    expect(item(otherOpen, 3).detail).toMatch(/other breakers opened: transfer\/tenant-a \(consecutive_failures\)/);
    expect(item(otherOpen, 3).pass).toBe(false);
    // A completion outside the window does not count.
    const outside = clean({ attempts: clean().attempts.map((a) => (a.jobId === "a1" ? { ...a, startedAt: T(10), endedAt: T(12) } : a)) });
    expect(item(outside, 3).pass).toBe(false);
  });

  it("item 4: closed before the break was off, by the operator, ending open, or a job unsettled fails", () => {
    expect(item(clean({ breakOffAt: T(150) }), 4).pass).toBe(false);
    expect(item(clean({ breakOffAt: null }), 4).pass).toBe(false);
    const operator = clean({ events: [...clean().events.slice(0, 3), ev(147, "open", "closed", "operator")] });
    expect(item(operator, 4).pass).toBe(false);
    expect(item(clean({ finalStates: { "transfer/tenant-b": "open" } }), 4).pass).toBe(false);
    const unsettled = clean({ jobs: clean().jobs.map((j, i) => (i === 0 ? { ...j, settled: false } : j)) });
    expect(item(unsettled, 4).detail).toMatch(/1 job\(s\) not settled/);
    expect(item(unsettled, 4).pass).toBe(false);
  });

  it("item 5: the oracle's failure is named", () => {
    expect(item(clean({ oracle: { pass: false, bad: { DUPLICATE: 1, LOST: 0 } } }), 5)).toMatchObject({ pass: false, detail: "DUPLICATE 1" });
  });

  it("item 6: a failed or needs_human transfer fails; a member-lookup's does not count", () => {
    const failed = clean({ jobs: clean().jobs.map((j, i) => (i === 0 ? { ...j, state: "failed", outcome: "failure" } : j)) });
    expect(item(failed, 6)).toMatchObject({ pass: false, detail: "1 failed, 0 needs_human of 8" });
    const human = clean({ jobs: [...clean().jobs, { id: "b9", capability: "transfer", tenant: "tenant-b", state: "needs_human", outcome: "verify_exhausted", settled: true }] });
    expect(item(human, 6).pass).toBe(false);
    const lookup = clean({ jobs: [...clean().jobs, { id: "l9", capability: "member-lookup", tenant: "tenant-b", state: "failed", outcome: "failure", settled: true }] });
    expect(item(lookup, 6).pass).toBe(true);
  });

  it("item 7: a sample over a tenant's cap fails; no samples fails", () => {
    const over = clean({ samples: [...clean().samples, { at: T(70), active: { "tenant-b": 3 } }] });
    expect(item(over, 7)).toMatchObject({ pass: false });
    expect(item(over, 7).detail).toMatch(/tenant-b 3\/2/);
    expect(item(clean({ samples: [] }), 7).pass).toBe(false);
  });

  it("the counterfactual is judged on items 5 and 7 only; 1-4 and 6 are recorded", () => {
    const noBreaker = clean({
      counterfactual: true,
      events: [],
      jobs: clean().jobs.map((j) => (j.tenant === "tenant-b" ? { ...j, state: "failed", outcome: "failure" } : j)),
    });
    const v = judgeBreakerDemo(noBreaker);
    expect(v.items.filter((i) => i.judged).map((i) => i.item)).toEqual([5, 7]);
    expect(v.pass).toBe(true);
    expect(v.numbers.failedJobs).toBe(6);
    expect(judgeBreakerDemo({ ...noBreaker, oracle: { pass: false, bad: { LOST: 1 } } }).pass).toBe(false);
  });
});

describe("openWindows", () => {
  it("from each closed -> open to the next close; a reopen by a failed probe stays in the same window; still open -> to null", () => {
    const target = { capability: "transfer", tenant: "tenant-b" };
    expect(openWindows(clean().events, target)).toEqual([{ from: T(25), to: T(149) }]);
    expect(openWindows([ev(1, "closed", "open", "low_confidence"), ev(2, "open", "half_open", "cooldown_elapsed", "x"), ev(3, "half_open", "closed", "probe_succeeded", "x"), ev(4, "closed", "open", "consecutive_failures")], target)).toEqual([
      { from: T(1), to: T(3) },
      { from: T(4), to: null },
    ]);
    expect(openWindows([ev(1, "closed", "open", "low_confidence", null, "tenant-a")], target)).toEqual([]);
  });
});

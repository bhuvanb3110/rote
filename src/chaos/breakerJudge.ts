// The breaker demo's judge (docs/history/plans/step-14.md section 7; D74, D75; scripts/breaker-demo.ts). Pure: it reads the
// run's rows (jobs, job_attempts, breaker_events, the breakers' final states), the harness's 1 s samples of the
// active count per tenant, and the oracle's verdict. It never reads logs. Each item fails the run if it does not hold:
//
//   1  the target breaker (one capability, one tenant) first opens after at most K + (max_concurrent - 1) failed
//      attempts of the target: the extra ones were already in flight when it tripped (the tenant cap bounds them)
//   2  while it is open or half-open, every target attempt that STARTS is that window's probe
//   3  the other tenants keep running: each control (capability, tenant) completed > 0 attempts during the open
//      windows; and no other breaker opens
//   4  after the break is turned off, the target breaker closes (probe_succeeded), ends closed, and every job settles
//   5  the oracle passes (0 duplicates, 0 lost, 0 mismatches)
//   6  0 failed and 0 needs_human jobs of the target capability: the breaker made them wait instead
//   7  the per-tenant cap held: the maximum active count per tenant over every sample is <= max_concurrent (D18 at
//      fleet level)
//
// The counterfactual (--no-breaker) is judged on 5 and 7 only; 1-4 and 6 are recorded for the contrast.

export interface DemoAttempt {
  jobId: string;
  capability: string;
  tenant: string;
  startedAt: number;
  endedAt: number | null;
  /** job_attempts.outcome: success, business_outcome, failure, needs_human, lease_lost, aborted, crashed, ... */
  outcome: string | null;
}

export interface DemoBreakerEvent {
  at: number;
  capability: string;
  tenant: string;
  from: string;
  to: string;
  reason: string;
  jobId: string | null;
}

export interface DemoJob {
  id: string;
  capability: string;
  tenant: string;
  state: string;
  outcome: string | null;
  settled: boolean;
}

export interface DemoObservation {
  /** The broken (capability, tenant). */
  target: { capability: string; tenant: string };
  /** The (capability, tenant) pairs that must keep completing during the open windows. */
  controls: ReadonlyArray<{ capability: string; tenant: string }>;
  /** The breaker's K (consecutive failures). */
  failures: number;
  /** tenants.max_concurrent, per tenant. */
  maxConcurrent: Readonly<Record<string, number>>;
  /** When the harness turned the break off (host clock already mapped to the database's); null if it never did. */
  breakOffAt: number | null;
  attempts: readonly DemoAttempt[];
  events: readonly DemoBreakerEvent[];
  finalStates: Readonly<Record<string, string>>;
  jobs: readonly DemoJob[];
  /** The harness's samples: tenant -> active jobs (running, committing, verifying). */
  samples: ReadonlyArray<{ at: number; active: Readonly<Record<string, number>> }>;
  oracle: { pass: boolean; bad: Readonly<Record<string, number>> };
  /** --no-breaker: judge items 5 and 7 only. */
  counterfactual: boolean;
}

export interface DemoItem {
  item: number;
  name: string;
  pass: boolean;
  /** What was measured, always (the numbers the README quotes). */
  detail: string;
  /** false: recorded, not judged (the counterfactual's 1-4 and 6). */
  judged: boolean;
}

export interface DemoVerdict {
  items: DemoItem[];
  pass: boolean;
  /** The headline numbers. */
  numbers: {
    failedTargetAttemptsBeforeOpen: number | null;
    failedTargetAttempts: number;
    failedJobs: number;
    needsHumanJobs: number;
    opens: number;
    openWindows: Array<{ from: number; to: number | null }>;
    controlCompletionsDuringOpen: Record<string, number>;
    maxActive: Record<string, number>;
  };
}

const key = (x: { capability: string; tenant: string }) => `${x.capability}/${x.tenant}`;
const COMPLETED = new Set(["success", "business_outcome"]);

/** The target breaker's open windows: from each open to the next close (null: still open at the end). */
export function openWindows(events: readonly DemoBreakerEvent[], target: { capability: string; tenant: string }): Array<{ from: number; to: number | null }> {
  const windows: Array<{ from: number; to: number | null }> = [];
  let current: { from: number; to: number | null } | null = null;
  for (const e of events) {
    if (key(e) !== key(target)) continue;
    if (e.from === "closed" && e.to === "open") {
      current = { from: e.at, to: null };
      windows.push(current);
    } else if (e.to === "closed" && current) {
      current.to = e.at;
      current = null;
    }
  }
  return windows;
}

export function judgeBreakerDemo(o: DemoObservation): DemoVerdict {
  const items: DemoItem[] = [];
  const add = (item: number, name: string, pass: boolean, detail: string) =>
    items.push({ item, name, pass, detail, judged: !o.counterfactual || item === 5 || item === 7 });
  const targetKey = key(o.target);
  const targetEvents = o.events.filter((e) => key(e) === targetKey);
  const targetAttempts = o.attempts.filter((a) => key(a) === targetKey).sort((a, b) => a.startedAt - b.startedAt);
  const failedTarget = targetAttempts.filter((a) => a.outcome === "failure");
  const windows = openWindows(o.events, o.target);
  const opens = targetEvents.filter((e) => e.to === "open").length;
  const tenantCap = o.maxConcurrent[o.target.tenant] ?? 1;

  // 1. The first open's cost, bounded by K + (max_concurrent - 1).
  const firstOpen = targetEvents.find((e) => e.from === "closed" && e.to === "open");
  const bound = o.failures + tenantCap - 1;
  let beforeOpen: number | null = null;
  if (firstOpen) {
    beforeOpen = failedTarget.filter((a) => a.endedAt !== null && a.endedAt <= firstOpen.at).length;
    add(1, "opens within K + (max_concurrent - 1) failures", beforeOpen <= bound, `first open (${firstOpen.reason}) after ${beforeOpen} failed ${targetKey} attempt(s); bound ${o.failures} + ${tenantCap} - 1 = ${bound}`);
  } else {
    add(1, "opens within K + (max_concurrent - 1) failures", false, `${targetKey} never opened (${failedTarget.length} failed attempt(s) in all)`);
  }

  // 2. While open / half-open, only probes start.
  const probeIds = new Set(targetEvents.filter((e) => e.to === "half_open" && e.jobId).map((e) => e.jobId!));
  const inWindow = (t: number) => windows.some((w) => t > w.from && (w.to === null || t < w.to));
  const startedInWindows = targetAttempts.filter((a) => inWindow(a.startedAt));
  const nonProbes = startedInWindows.filter((a) => !probeIds.has(a.jobId) || !targetEvents.some((e) => e.to === "half_open" && e.jobId === a.jobId && e.at <= a.startedAt));
  add(
    2,
    "only probes start while open or half-open",
    windows.length > 0 && nonProbes.length === 0,
    `${startedInWindows.length} ${targetKey} attempt(s) started in ${windows.length} open window(s), ${startedInWindows.length - nonProbes.length} of them probes` +
      (nonProbes.length ? `; NOT probes: ${nonProbes.map((a) => a.jobId).join(", ")}` : ""),
  );

  // 3. The control group keeps completing; no other breaker opens.
  const controlCompletions: Record<string, number> = {};
  for (const c of o.controls) {
    controlCompletions[key(c)] = o.attempts.filter((a) => key(a) === key(c) && COMPLETED.has(a.outcome ?? "") && a.endedAt !== null && inWindow(a.endedAt)).length;
  }
  const otherOpens = o.events.filter((e) => e.to === "open" && key(e) !== targetKey);
  const starved = Object.entries(controlCompletions).filter(([, n]) => n === 0);
  add(
    3,
    "the other tenants keep running",
    windows.length > 0 && starved.length === 0 && otherOpens.length === 0,
    `completed during the open windows: ${Object.entries(controlCompletions).map(([k, n]) => `${k} ${n}`).join(", ")}; ` +
      `other breakers opened: ${otherOpens.length ? otherOpens.map((e) => `${key(e)} (${e.reason})`).join(", ") : "none"}`,
  );

  // 4. Closed by a probe after the break was turned off; ends closed; every job settled.
  const lastClose = [...targetEvents].reverse().find((e) => e.to === "closed");
  const finalState = o.finalStates[targetKey] ?? "closed";
  const unsettled = o.jobs.filter((j) => !j.settled).length;
  const closedAfterOff = lastClose !== undefined && lastClose.reason === "probe_succeeded" && o.breakOffAt !== null && lastClose.at >= o.breakOffAt;
  add(
    4,
    "closes after the break is off; every job settles",
    closedAfterOff && finalState === "closed" && unsettled === 0,
    `break off ${o.breakOffAt === null ? "never" : "yes"}; last close: ${lastClose ? `${lastClose.reason}${o.breakOffAt !== null ? ` ${((lastClose.at - o.breakOffAt) / 1000).toFixed(1)} s after the break was off` : ""}` : "none"}; ` +
      `final state ${finalState}; ${unsettled} job(s) not settled`,
  );

  // 5. The oracle.
  const bad = Object.entries(o.oracle.bad).filter(([, n]) => n > 0);
  add(5, "the oracle passes", o.oracle.pass, o.oracle.pass ? "0 duplicates, 0 lost, 0 mismatches" : bad.map(([v, n]) => `${v} ${n}`).join(", ") || "failed");

  // 6. No target-capability job failed or went to a human.
  const capJobs = o.jobs.filter((j) => j.capability === o.target.capability);
  const failedJobs = capJobs.filter((j) => j.state === "failed").length;
  const needsHuman = capJobs.filter((j) => j.state === "needs_human").length;
  add(6, `0 failed and 0 needs_human ${o.target.capability} jobs`, failedJobs === 0 && needsHuman === 0, `${failedJobs} failed, ${needsHuman} needs_human of ${capJobs.length}`);

  // 7. The per-tenant cap.
  const maxActive: Record<string, number> = {};
  for (const s of o.samples) for (const [t, n] of Object.entries(s.active)) maxActive[t] = Math.max(maxActive[t] ?? 0, n);
  const over = Object.entries(maxActive).filter(([t, n]) => n > (o.maxConcurrent[t] ?? Infinity));
  add(
    7,
    "the per-tenant cap held",
    o.samples.length > 0 && over.length === 0,
    `max active over ${o.samples.length} samples: ${Object.entries(maxActive).sort().map(([t, n]) => `${t} ${n}/${o.maxConcurrent[t] ?? "?"}`).join(", ") || "no samples"}`,
  );

  return {
    items,
    pass: items.every((i) => i.pass || !i.judged),
    numbers: {
      failedTargetAttemptsBeforeOpen: beforeOpen,
      failedTargetAttempts: failedTarget.length,
      failedJobs,
      needsHumanJobs: needsHuman,
      opens,
      openWindows: windows,
      controlCompletionsDuringOpen: controlCompletions,
      maxActive,
    },
  };
}

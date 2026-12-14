// Redaction of span attributes (CLAUDE.md non-negotiable; step-13.md section 2 rule 10, section 7 row 2). A span
// carries only the keys on its name's allowlist (names.ts SPAN_ATTRIBUTES), and only values that are numbers,
// booleans or plain identifiers. Params, credentials, memo text, URLs and error messages are never copied in,
// whoever offers them. No browser and no database here, so the mutation check can run it anywhere (mutant 16:
// the allowlist skipped). The spans of a FULL transfer run are checked the same way in the equivalence test's
// in-memory mode (src/worker/telemetry.db.test.ts).
import { describe, expect, it } from "vitest";
import type { ReplayObservation } from "../replay/index.js";
import { OtelTelemetry, PROCESS_SPAN_ATTRIBUTES, SPAN_ATTRIBUTES, allowedAttributes, idempotencyKeyDigest, stepObserver, type SpanRecord } from "./index.js";

const TRACE = "fedcba9876543210fedcba9876543210";
/** A transfer job's params, the tenant's fake credentials, and its memo key: none may reach a span. */
const PARAMS = { memberId: "10001", toMemberId: "10002", amount: "1.00" };
const CREDS = { username: "fleet-op-a-x91", password: "pw-a-Zq83-fake" };
const MEMO = "rote-6f1c2a9e-memo-key";
const FORBIDDEN_VALUES = [...Object.values(PARAMS), ...Object.values(CREDS), MEMO, "http://localhost:4100/member/10001?q=1", "refused: insufficient funds for 10001"];

function expectClean(spans: SpanRecord[]): void {
  expect(spans.length).toBeGreaterThan(0);
  for (const span of spans) {
    const listed: readonly string[] | undefined = SPAN_ATTRIBUTES[span.name as keyof typeof SPAN_ATTRIBUTES];
    expect(listed, `span name ${span.name} has an allowlist`).toBeDefined();
    // Plus the instance's own attributes (the replica, D83), which no caller can set.
    const allowed: readonly string[] = [...listed!, ...PROCESS_SPAN_ATTRIBUTES];
    for (const key of Object.keys(span.attributes)) expect(allowed, `${span.name}: attribute ${key}`).toContain(key);
    // Name, attributes and events (random hex ids could contain a digit string like "10001" by chance).
    const text = JSON.stringify({ name: span.name, attributes: span.attributes, events: span.events });
    for (const value of FORBIDDEN_VALUES) expect(text, `${span.name} carries "${value}"`).not.toContain(value);
  }
}

describe("span attributes: the allowlist", () => {
  it("allowedAttributes keeps only the span's allowlisted keys", () => {
    expect(
      allowedAttributes("capability.step", { step_index: 2, step_id: "step-02", irreversible: true, ...PARAMS, ...CREDS, memo: MEMO, params: PARAMS, url: "http://x/", error: "boom" }),
    ).toEqual({ step_index: 2, step_id: "step-02", irreversible: true });
  });

  it("a caller cannot set the instance's own `replica` / `emitted_by_replica` attributes (D83 and its amendment): they are on no span's allowlist", () => {
    expect(allowedAttributes("job.attempt", { replica: "spoofed", attempt: 1 })).toEqual({ attempt: 1 });
    expect(allowedAttributes("job.attempt.recovered", { emitted_by_replica: "spoofed", replica: "spoofed", attempt: 1 })).toEqual({ attempt: 1 });
    expect(PROCESS_SPAN_ATTRIBUTES).toEqual(["replica", "emitted_by_replica"]);
    for (const name of Object.keys(SPAN_ATTRIBUTES) as Array<keyof typeof SPAN_ATTRIBUTES>) {
      for (const key of PROCESS_SPAN_ATTRIBUTES) expect(SPAN_ATTRIBUTES[name] as readonly string[], name).not.toContain(key);
    }
  });

  it("an allowlisted key with a value that is not a plain identifier (a URL, text with spaces, an object) is dropped too", () => {
    expect(
      allowedAttributes("capability.step", { step_id: "http://localhost:4100/member/10001?q=1", locator_strategy: "refused: insufficient funds", retries: { n: 1 }, ended: ["x"], step_index: Number.NaN }),
    ).toEqual({});
  });

  it("a caller that spreads the params and credentials onto a span's attributes gets none of them exported", async () => {
    const t = new OtelTelemetry({ serviceName: "t", traces: { kind: "memory" }, metrics: false });
    const span = t.startSpan("capability.step", { traceId: TRACE, attributes: { ...PARAMS, ...CREDS, memo: MEMO, step_index: 0, step_id: "step-01" } });
    span.setAttributes({ ...PARAMS, ...CREDS, memo: MEMO, locator_strategy: "roleName" });
    span.addEvent(`memo ${MEMO}`); // not an identifier-shaped event name: dropped
    span.end();
    await t.flush(1000);
    const spans = t.finishedSpans();
    expectClean(spans);
    expect(spans[0]!.attributes).toEqual({ step_index: 0, step_id: "step-01", locator_strategy: "roleName" });
    expect(spans[0]!.events).toEqual([]);
    await t.shutdown(100);
  });

  it("the step observer turns a run's events into capability.step spans with allowlisted attributes only", async () => {
    const t = new OtelTelemetry({ serviceName: "t", traces: { kind: "memory" }, metrics: true });
    const observe = stepObserver(t, TRACE);
    const events: ReplayObservation[] = [];
    let at = Date.now();
    for (let i = 0; i < 12; i += 1) {
      const irreversible = i === 10;
      events.push({ kind: "step_start", stepIndex: i, stepId: `step-${String(i + 1).padStart(2, "0")}`, irreversible, at: at++ });
      events.push({ kind: "step_end", stepIndex: i, stepId: `step-${String(i + 1).padStart(2, "0")}`, irreversible, ended: "completed", locatorStrategy: i % 2 ? "roleName" : null, screenshotRetries: i === 3 ? 1 : 0, at: at++ });
    }
    events.push({ kind: "run_end", screenshotRetries: 1, at: at++ });
    for (const e of events) observe(e);
    await t.flush(1000);
    const spans = t.finishedSpans();
    expect(spans).toHaveLength(12);
    expectClean(spans);
    expect(spans.every((s) => s.traceId === TRACE)).toBe(true);
    expect(spans.filter((s) => s.attributes.irreversible === true).map((s) => s.attributes.step_id)).toEqual(["step-11"]);
    expect(spans.find((s) => s.attributes.step_index === 3)!.events).toEqual(["screenshot.retry"]);
    expect(await t.metricsText()).toMatch(/^rote_screenshot_retries_total 1$/m);
    await t.shutdown(100);
  });
});

// Step 13b (D69): every span of step-13.md section 4. A span carries no param, amount, member id, credential, raw
// client Idempotency-Key, URL or error message, whoever offers them; the memo only as commit.intent's memo_key.
const SECTION_4 = [
  "job.enqueue",
  "job.dequeue",
  "job.attempt",
  "browser.acquire",
  "capability.step",
  "commit.intent",
  "commit.verify",
  "verify.lookup",
  "job.recover",
  "job.attempt.recovered",
  "job.reconcile",
  "reconcile.lookup",
  "job.complete",
] as const;
const RAW_KEY = "client-Idem-Key-8f2c-SECRET";
/** Everything a careless caller could spread onto a span. */
const OFFERED = { ...PARAMS, ...CREDS, memo: MEMO, params: PARAMS, idempotencyKey: RAW_KEY, idempotency_key_raw: RAW_KEY, url: "http://localhost:4100/member/10001?q=1", error: "boom", message: "refused", body: "{}", amount: "1.00" };
/** Keys no allowlist may ever name. */
const NEVER_ALLOWED = ["memberId", "toMemberId", "amount", "params", "memo", "username", "password", "url", "error", "message", "body", "idempotencyKey", "idempotency_key_raw", "request", "headers"];

describe("Step 13b: every span's allowlist", () => {
  it("every section 4 span has an allowlist, and nothing else has one", () => {
    expect(Object.keys(SPAN_ATTRIBUTES).sort()).toEqual([...SECTION_4].sort());
  });

  it("no allowlist names a param, an amount, a credential, the memo text, a URL, an error or the raw key", () => {
    for (const name of SECTION_4) {
      const allowed: readonly string[] = SPAN_ATTRIBUTES[name];
      for (const key of NEVER_ALLOWED) expect(allowed, `${name} allows ${key}`).not.toContain(key);
    }
    // The memo appears once: commit.intent's memo_key (reviewer decision 3: raw).
    expect(SECTION_4.filter((n) => (SPAN_ATTRIBUTES[n] as readonly string[]).includes("memo_key"))).toEqual(["commit.intent"]);
    expect(SECTION_4.filter((n) => (SPAN_ATTRIBUTES[n] as readonly string[]).includes("idempotency_key"))).toEqual(["commit.intent"]);
  });

  it("every span, offered the params, credentials, memo, raw key, a URL and an error, exports none of them", async () => {
    const t = new OtelTelemetry({ serviceName: "t", traces: { kind: "memory" }, metrics: false });
    for (const name of SECTION_4) {
      const span = t.startSpan(name, { traceId: TRACE, attributes: { ...OFFERED, job_id: "job-1" } });
      span.setAttributes({ ...OFFERED, worker_id: "w-1" });
      span.addEvent(`key ${RAW_KEY}`);
      span.end();
    }
    await t.flush(1000);
    const spans = t.finishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual([...SECTION_4].sort());
    expectClean(spans);
    for (const span of spans) {
      const text = JSON.stringify({ attributes: span.attributes, events: span.events });
      expect(text, span.name).not.toContain(RAW_KEY);
      expect(text, span.name).not.toContain(MEMO);
    }
    await t.shutdown(100);
  });

  it("commit.intent carries the key's sha256 prefix and the memo_key, and nothing it was not given", async () => {
    const t = new OtelTelemetry({ serviceName: "t", traces: { kind: "memory" }, metrics: false });
    const memoKey = "rote-6f1c2a9e-0000-4000-8000-000000000001";
    t.startSpan("commit.intent", { traceId: TRACE, attributes: { idempotency_key: idempotencyKeyDigest(RAW_KEY), memo_key: memoKey, fencing_token: 3, result: "written", ...PARAMS } }).end();
    await t.flush(1000);
    const [s] = t.finishedSpans();
    expect(s!.attributes).toEqual({ idempotency_key: idempotencyKeyDigest(RAW_KEY), memo_key: memoKey, fencing_token: 3, result: "written" });
    expect(String(s!.attributes.idempotency_key)).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(JSON.stringify(s!.attributes)).not.toContain(RAW_KEY);
    await t.shutdown(100);
  });
});

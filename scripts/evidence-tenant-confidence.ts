// Evidence for Step 14's reviewer decision 1 (docs/history/plans/step-14.md section 2, item 2): every capability a fleet job
// runs, on every tenant, through invokeCapability (the worker's path: param validation, the tenant override from
// overrides/, the approval gate), with each run's confidence read from its own evidence log (the number the
// breaker's rolling window will hold). Then the mock bank's ledger is checked by script.
//
//   npm run evidence:tenant-confidence -- --label before                      (the committed overrides and approvals)
//   npm run evidence:tenant-confidence -- --label after --pre-approval        (the new overrides, before their approval)
//   npm run evidence:tenant-confidence -- --label approved --expect-confident (the committed gate, after `catalog approve`)
//
// --pre-approval: the evidence an approval cites is necessarily taken BEFORE the approval, so this mode passes
// approveUnattended (the per-run human opt-in) and a throwaway statusDir: the committed status/ is neither read by
// the gate nor written. Without it, every run goes through the committed status/ files (no approveUnattended).
//
// --expect-confident: also require every run's confidence >= DEFAULT_CONFIDENCE_THRESHOLD (the bar the breaker
// shares with auto-promotion). Without it, confidence is reported, not judged (the "before" run records the finding).
//
// Writes evidence/runs/evidence-tenant-confidence/<label>/ (git-ignored: D93; Step 14's runs:
// evidence/history/step-14/tenant-confidence/): approval.txt, results.json, ledger.json, check.txt, output.txt
// and runs/<n>-<capability>-<tenant>/ (each run's own log and screenshots). Needs port 4100 free. Exits 1 if any check
// fails.
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import app from "../mock-app/app.js";
import { TENANTS } from "../mock-app/tenants.js";
import { DEFAULT_ENTRY_URL, findCapability, invokeCapability } from "../src/catalog/index.js";
import { checkApproval, DEFAULT_CONFIDENCE_THRESHOLD, readRunConfidence } from "../src/confidence/index.js";
import { resolveTenant } from "../src/tenant/index.js";
import { defaultRunDir } from "../src/evidence/runs.js";
import type { ReplayResult } from "../src/artifact/index.js";

const PORT = 4100;
const BANK = `http://localhost:${PORT}`;
const CREDS = { username: "operator", password: "operator" };
const CAPABILITIES = ["member-lookup", "transfer", "transfer-history-lookup"] as const;

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
const LABEL = argValue("--label");
const PRE_APPROVAL = process.argv.includes("--pre-approval");
const EXPECT_CONFIDENT = process.argv.includes("--expect-confident");

interface LedgerRow {
  id: string;
  tenantId: string;
  fromMemberId: string;
  toMemberId: string;
  amount: number;
  memo: string;
}

interface Run {
  capability: string;
  tenant: string;
  params: Record<string, unknown>;
  status: ReplayResult["status"];
  outputs: Record<string, unknown> | null;
  confidence: number | null;
  /** Each step whose resolved strategy was not its top-ranked one: step id -> "expected->actual". */
  drift: Record<string, string>;
  evidence: string;
}

const transcript: string[] = [];
function log(line: string): void {
  transcript.push(line);
  console.log(line);
}

async function main(): Promise<void> {
  if (!LABEL || !/^[a-z0-9-]+$/.test(LABEL)) throw new Error("--label <name> is required (lower-case letters, digits, dashes)");
  const out = defaultRunDir("evidence-tenant-confidence", LABEL);
  const runsDir = path.join(out, "runs");
  const capabilities = await Promise.all(CAPABILITIES.map(async (id) => [id, await findCapability(id)] as const));
  for (const [id, cap] of capabilities) if (!cap) throw new Error(`capability ${id} not found`);

  const statusDir = PRE_APPROVAL ? await mkdtemp(path.join(tmpdir(), "rote-evidence-preapproval-")) : undefined;
  const runOpts = PRE_APPROVAL ? { approveUnattended: true, statusDir } : {};

  // What the committed gate says for each (capability, tenant), before anything runs.
  const gateLines: string[] = [];
  for (const [id, cap] of capabilities) {
    for (const tenant of TENANTS) {
      const { override } = await resolveTenant(cap!, tenant.id, DEFAULT_ENTRY_URL);
      const decision = await checkApproval(cap!, { tenantOverride: override });
      gateLines.push(`  ${id} ${cap!.version} / ${tenant.id}: allowed=${decision.allowed} -- ${decision.reason}`);
    }
  }

  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err) => reject(new Error(`port ${PORT} is busy (stop \`npm run mock\`): ${err.message}`)));
    server.listen(PORT, resolve);
  });

  await rm(out, { recursive: true, force: true });
  await mkdir(runsDir, { recursive: true });
  await fetch(`${BANK}/control/ledger/reset`);
  const mode = PRE_APPROVAL
    ? "PRE-APPROVAL: approveUnattended on every run, a throwaway statusDir (the committed status/ is neither read by the gate nor written)"
    : "the committed status/ files decide every run (no approveUnattended)";
  log(`# tenant confidence (${LABEL}), ${new Date().toISOString()}; bank ${BANK}, ledger reset`);
  log(`# mode: ${mode}`);
  log(`# threshold: DEFAULT_CONFIDENCE_THRESHOLD = ${DEFAULT_CONFIDENCE_THRESHOLD}${EXPECT_CONFIDENT ? " (judged)" : " (reported, not judged)"}`);
  await writeFile(path.join(out, "approval.txt"), [`mode: ${mode}`, "", "checkApproval from the committed status/ files, before the run:", ...gateLines].join("\n") + "\n");
  for (const line of gateLines) log(`# gate${line}`);

  const runs: Run[] = [];
  let n = 0;
  for (const tenant of TENANTS) {
    const memo = `rote-conf-${LABEL}-${tenant.id}`;
    const plan: Array<[string, Record<string, unknown>, boolean]> = [
      ["member-lookup", { memberId: "10001" }, false],
      ["transfer", { memberId: "10001", toMemberId: "10002", amount: "12.34", memo }, true],
      ["transfer-history-lookup", { memberId: "10001", memo }, false],
    ];
    for (const [id, params, risky] of plan) {
      n += 1;
      const result = await invokeCapability({ id, tenant: tenant.id, params: { ...CREDS, ...params }, approveRisky: risky, ...runOpts });
      const ref = result.status === "needs_human" ? result.contextRef : result.evidenceRef;
      const dest = path.join(runsDir, `${String(n).padStart(2, "0")}-${id}-${tenant.id}`);
      await rename(path.dirname(ref.replace("evidence://", "")), dest);
      const logPath = path.join(dest, "run.jsonl");
      const confidence = (await readRunConfidence(logPath)) ?? null;
      const drift: Record<string, string> = {};
      for (const line of (await readFile(logPath, "utf8")).trim().split("\n")) {
        const entry = JSON.parse(line) as { kind: string; detail?: { stepId?: string; expectedStrategy?: string; actualStrategy?: string } };
        if (entry.kind === "drift" && entry.detail?.stepId) drift[entry.detail.stepId] = `${entry.detail.expectedStrategy}->${entry.detail.actualStrategy}`;
      }
      const run: Run = {
        capability: id,
        tenant: tenant.id,
        params,
        status: result.status,
        outputs: result.status === "success" ? result.outputs : null,
        confidence,
        drift,
        evidence: dest.replace(/\\/g, "/"),
      };
      runs.push(run);
      log(`${tenant.id} ${id}: ${result.status}, confidence ${confidence}, ${Object.keys(drift).length} drift step(s)${Object.keys(drift).length ? ` ${JSON.stringify(drift)}` : ""}`);
    }
  }

  const ledgerJson = (await (await fetch(`${BANK}/control/ledger`)).json()) as { entries: LedgerRow[] };
  await new Promise<void>((resolve) => server.close(() => resolve()));

  // --- script checks: the ledger is the judge of the transfers, each run's own log of its confidence ---
  const checks: Array<[string, boolean]> = [];
  const info: string[] = [];
  const rows = ledgerJson.entries;
  checks.push([`ledger has exactly ${TENANTS.length} rows, one transfer per tenant (got ${rows.length})`, rows.length === TENANTS.length]);
  for (const run of runs) {
    const name = `${run.tenant} ${run.capability}`;
    checks.push([`${name}: status success (got ${run.status})`, run.status === "success"]);
    if (run.capability === "transfer") {
      const mine = rows.filter((r) => r.memo === run.params.memo);
      const ref = String(run.outputs?.confirmationRef ?? "(none)");
      checks.push([`${name}: exactly one ledger row for its memo, and confirmationRef ${ref} is its id`, mine.length === 1 && mine[0]!.tenantId === run.tenant && mine[0]!.id === ref]);
    }
    if (run.capability === "transfer-history-lookup") {
      checks.push([`${name}: matchingCount "1" (got ${String(run.outputs?.matchingCount)})`, String(run.outputs?.matchingCount) === "1"]);
    }
    if (run.capability === "member-lookup") {
      checks.push([`${name}: a savingsBalance was read (got ${JSON.stringify(run.outputs?.savingsBalance ?? null)})`, typeof run.outputs?.savingsBalance === "string" && /\d/.test(run.outputs.savingsBalance)]);
    }
    const line = `${name}: confidence ${run.confidence} (threshold ${DEFAULT_CONFIDENCE_THRESHOLD})`;
    if (EXPECT_CONFIDENT) checks.push([line, run.confidence !== null && run.confidence >= DEFAULT_CONFIDENCE_THRESHOLD]);
    else info.push(`INFO  ${line}${run.confidence !== null && run.confidence < DEFAULT_CONFIDENCE_THRESHOLD ? "  <-- below the threshold" : ""}`);
  }
  const allPass = checks.every(([, ok]) => ok);
  const table = [
    "confidence by capability and tenant:",
    `  ${"capability".padEnd(26)}${TENANTS.map((t) => t.id.padEnd(10)).join("")}`,
    ...CAPABILITIES.map((id) => `  ${id.padEnd(26)}${TENANTS.map((t) => {
      const c = runs.find((r) => r.capability === id && r.tenant === t.id)?.confidence;
      return (c === null || c === undefined ? "-" : String(Math.round(c * 1000) / 1000)).padEnd(10);
    }).join("")}`),
  ];
  const checkText = [...table, "", ...checks.map(([label, ok]) => `${ok ? "PASS" : "FAIL"}  ${label}`), ...info, "", allPass ? "RESULT: PASS" : "RESULT: FAIL"].join("\n");
  log("");
  for (const line of checkText.split("\n")) log(line);

  await writeFile(path.join(out, "ledger.json"), JSON.stringify(ledgerJson, null, 2) + "\n");
  await writeFile(path.join(out, "results.json"), JSON.stringify(runs, null, 2) + "\n");
  await writeFile(path.join(out, "check.txt"), checkText + "\n");
  await writeFile(path.join(out, "output.txt"), transcript.join("\n") + "\n");
  if (statusDir) await rm(statusDir, { recursive: true, force: true });
  if (!allPass) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

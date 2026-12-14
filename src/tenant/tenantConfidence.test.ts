// Every capability a fleet job runs scores confidence 1 on every tenant with its COMMITTED override (Step 14,
// reviewer decision 1, D77). The circuit breaker opens when a (capability, tenant)'s recent runs average below
// DEFAULT_CONFIDENCE_THRESHOLD, so a tenant whose healthy runs score low would trip it with nothing broken: tenant-c's
// transfers scored 0 before their override ranked the strategy that resolves there first
// (evidence/history/step-14/tenant-confidence/before/check.txt). This pins the score per (capability, tenant).
//
// The artifacts and overrides are the committed files, with only the entry URL's port relaxed (the mock bank runs on
// an ephemeral port here, as in multiTenant.test.ts). The approval is a throwaway one (approveUnattended, a temp
// status dir): the committed approvals are checked by committedApprovals.test.ts.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../../mock-app/app.js";
import { TENANTS } from "../../mock-app/tenants.js";
import { deserializeCapability, type Capability } from "../artifact/index.js";
import { DEFAULT_CONFIDENCE_THRESHOLD, readRunConfidence } from "../confidence/index.js";
import { runReplay } from "../replay/index.js";
import { applyTenantOverride } from "./apply.js";
import { deserializeTenantOverride } from "./types.js";
import { listenOnSafePort } from "../testing/listen.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, "../..");
const CREDS = { username: "operator", password: "operator" };

let server: Server;
let baseUrl: string;
let scratch: string;

async function load(id: string): Promise<Capability> {
  const recorded = deserializeCapability(await readFile(path.join(repo, "artifacts", `${id}.json`), "utf8"));
  return { ...recorded, target: { ...recorded.target, entryUrlPattern: "^http://localhost:\\d+/" } };
}

async function confidenceOf(id: string, tenantId: string, params: Record<string, unknown>, risky: boolean): Promise<{ status: string; confidence: number | undefined }> {
  const base = await load(id);
  const tenant = TENANTS.find((t) => t.id === tenantId)!;
  const override = deserializeTenantOverride(await readFile(path.join(repo, "overrides", `${id}.${tenantId}.json`), "utf8"));
  const result = await runReplay({
    capability: applyTenantOverride(base, override),
    approvalArtifact: base,
    params: { ...CREDS, ...params },
    entryUrl: `${baseUrl}${tenant.pathPrefix}/`,
    headless: true,
    approveRisky: risky,
    approveUnattended: true,
    statusDir: path.join(scratch, "status"),
    evidenceBaseDir: path.join(scratch, "evidence"),
  });
  const ref = result.status === "needs_human" ? result.contextRef : result.evidenceRef;
  return { status: result.status, confidence: await readRunConfidence(ref) };
}

beforeAll(async () => {
  server = createServer(app);
  await listenOnSafePort(server); // never a port Chromium/fetch refuse (D31)
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
  scratch = await mkdtemp(path.join(tmpdir(), "rote-tenant-confidence-"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(scratch, { recursive: true, force: true });
});

describe("each capability's committed override scores confidence 1 on each tenant (D77)", () => {
  for (const tenant of TENANTS) {
    it(`${tenant.id}: member-lookup, transfer and transfer-history-lookup all resolve their top-ranked strategy`, async () => {
      const memo = `rote-s14-confidence-${tenant.id}`;
      const runs = [
        ["member-lookup", await confidenceOf("member-lookup", tenant.id, { memberId: "10001" }, false)],
        ["transfer", await confidenceOf("transfer", tenant.id, { memberId: "10001", toMemberId: "10002", amount: "1.00", memo }, true)],
        ["transfer-history-lookup", await confidenceOf("transfer-history-lookup", tenant.id, { memberId: "10001", memo }, false)],
      ] as const;
      for (const [id, run] of runs) {
        expect(run.status, `${id} on ${tenant.id}`).toBe("success");
        expect(run.confidence, `${id} on ${tenant.id}`).toBe(1);
      }
      // The bar the breaker uses is the auto-promotion one, imported, never copied (section 4 of the plan).
      expect(DEFAULT_CONFIDENCE_THRESHOLD).toBe(0.8);
    }, 120_000);
  }
});

// The breaker demo's faults (/control/ui-break, docs/history/plans/step-14.md section 7), measured here before the demo relies
// on them. Scoped to tenant-b: tenant-a is the control, and tenant-b's member-lookup must not notice.
describe("/control/ui-break: what the breaker demo's faults do to a replay", () => {
  const control = async (route: string) => {
    const res = await fetch(`${baseUrl}/control/${route}`);
    expect(res.status, route).toBe(200);
  };
  const ledgerMemos = async () => ((await (await fetch(`${baseUrl}/control/ledger`)).json()) as { entries: Array<{ memo: string }> }).entries.map((e) => e.memo);
  const transferAt = (tenant: string, memo: string) => confidenceOf("transfer", tenant, { memberId: "10001", toMemberId: "10002", amount: "1.00", memo }, true);

  it("hard: tenant-b's transfer fails at step-06 (the renamed button), before anything irreversible; tenant-a and tenant-b's member-lookup are untouched", async () => {
    await control("ui-break/hard?tenant=tenant-b");
    try {
      const base = await load("transfer");
      const override = deserializeTenantOverride(await readFile(path.join(repo, "overrides", "transfer.tenant-b.json"), "utf8"));
      const broken = await runReplay({
        capability: applyTenantOverride(base, override),
        approvalArtifact: base,
        params: { ...CREDS, memberId: "10001", toMemberId: "10002", amount: "1.00", memo: "rote-s14-hard-b" },
        entryUrl: `${baseUrl}/tenant-b/`,
        headless: true,
        approveRisky: true,
        approveUnattended: true,
        statusDir: path.join(scratch, "status"),
        evidenceBaseDir: path.join(scratch, "evidence"),
      });
      expect(broken.status, JSON.stringify(broken)).toBe("failure");
      if (broken.status === "failure") {
        expect(broken.atStepId).toBe("step-06");
        expect(broken.commitUncertain).toBeUndefined();
      }
      expect(await ledgerMemos()).not.toContain("rote-s14-hard-b");
      expect(await transferAt("tenant-a", "rote-s14-hard-a")).toEqual({ status: "success", confidence: 1 });
      expect(await confidenceOf("member-lookup", "tenant-b", { memberId: "10001" }, false)).toEqual({ status: "success", confidence: 1 });
    } finally {
      await control("ui-break/off");
    }
    expect(await transferAt("tenant-b", "rote-s14-hard-b-after")).toEqual({ status: "success", confidence: 1 });
  }, 180_000);

  it("drift: tenant-b's transfer still succeeds, at a confidence below θ; its member-lookup stays at 1", async () => {
    await control("ui-break/drift?tenant=tenant-b");
    try {
      const drifted = await transferAt("tenant-b", "rote-s14-drift-b");
      expect(drifted.status).toBe("success");
      expect(drifted.confidence).toBeDefined();
      expect(drifted.confidence!).toBeLessThan(DEFAULT_CONFIDENCE_THRESHOLD);
      // Measured, so the demo's expectation rests on a number: steps 1-6 resolve their first strategy, the six on the
      // transfer pages their last (index-based stepConfidence 0): 6 / 12.
      expect(drifted.confidence).toBe(0.5);
      expect(await ledgerMemos()).toContain("rote-s14-drift-b");
      expect(await confidenceOf("member-lookup", "tenant-b", { memberId: "10001" }, false)).toEqual({ status: "success", confidence: 1 });
    } finally {
      await control("ui-break/off");
    }
  }, 180_000);
});

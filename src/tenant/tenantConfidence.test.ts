// Every capability a fleet job runs scores confidence 1 on every tenant with its COMMITTED override (Step 14,
// reviewer decision 1, D77). The circuit breaker opens when a (capability, tenant)'s recent runs average below
// DEFAULT_CONFIDENCE_THRESHOLD, so a tenant whose healthy runs score low would trip it with nothing broken: tenant-c's
// transfers scored 0 before their override ranked the strategy that resolves there first
// (evidence/step-14/tenant-confidence/before/check.txt). This pins the score per (capability, tenant).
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

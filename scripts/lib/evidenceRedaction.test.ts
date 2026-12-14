// worker-inspect.json and the evidence credential gate (step-13.md reviewer decision 11, D67). No Docker here: the
// container object is the shape `docker inspect` returns, with every Env key the committed chaos evidence shows.
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_CREDS } from "../../src/testing/workerProcess.js";
import {
  REDACTED,
  credentialKeysIn,
  credentialValuesFromEnvText,
  envExampleCredentials,
  evidenceCredentialGate,
  filesUnder,
  isCredentialLikeKey,
  redactContainerInspect,
  redactEnvEntry,
  scanFilesForCredentials,
  writtenEvidenceFromNameStatus,
} from "./evidenceRedaction.js";

/** Every Env line of a worker container in evidence/history/step-13a/chaos-seed-412432443/worker-inspect.json (fake values). */
const WORKER_ENV = [
  "ROTE_METRICS_HOST=0.0.0.0",
  "ROTE_CRED_TENANT_B_PASSWORD=fake-pass-b",
  "ROTE_LEASE_SECONDS=30",
  "ROTE_HEARTBEAT_SECONDS=10",
  "ROTE_CRED_TENANT_A_USERNAME=fleet-op-a",
  "ROTE_CRED_TENANT_C_PASSWORD=fake-pass-c",
  "OTEL_SERVICE_NAME=rote-worker",
  "ROTE_DATABASE_URL=postgres://rote:rote_dev_only@postgres:5432/rote",
  "ROTE_SHUTDOWN_GRACE_MS=30000",
  "ROTE_HEALTH_FILE=/tmp/rote-worker-alive",
  "OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318",
  "ROTE_CRED_TENANT_B_USERNAME=fleet-op-b",
  "ROTE_CRED_TENANT_A_PASSWORD=fake-pass-a",
  "ROTE_EVIDENCE_DIR=/evidence",
  "ROTE_CRED_TENANT_C_USERNAME=fleet-op-c",
  "ROTE_METRICS_PORT=9464",
  "ROTE_BANK_FORWARD=bank:4100",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "LANG=C.UTF-8",
  "LC_ALL=C.UTF-8",
  "PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
  "NODE_ENV=production",
  "PLAYWRIGHT_VERSION=1.65.1",
];

function container(env: string[]) {
  return { Name: "/rote-worker-1", State: { Status: "running", OOMKilled: false, ExitCode: 0 }, Config: { Hostname: "abc123", Env: env, Cmd: ["node", "dist/src/worker/main.js"] } };
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "rote-evidence-gate-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("worker-inspect.json: Config.Env redacted by an allowlist", () => {
  it("keeps the plain configuration, masks every ROTE_CRED_* value and the database URL (it carries the password)", () => {
    const original = container(WORKER_ENV);
    const redacted = redactContainerInspect(original);
    const env = redacted.Config.Env;
    expect(env).toHaveLength(WORKER_ENV.length);
    // Every key is still there, in order: the file still shows what was set.
    expect(env.map((e) => e.split("=")[0])).toEqual(WORKER_ENV.map((e) => e.split("=")[0]));
    const creds = env.filter((x) => x.startsWith("ROTE_CRED_"));
    expect(creds).toHaveLength(6);
    for (const e of creds) expect(e.endsWith(`=${REDACTED}`), e).toBe(true);
    expect(env).toContain(`ROTE_DATABASE_URL=${REDACTED}`);
    for (const kept of ["ROTE_LEASE_SECONDS=30", "OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318", "PLAYWRIGHT_VERSION=1.65.1", "ROTE_BANK_FORWARD=bank:4100", "NODE_ENV=production"]) {
      expect(env).toContain(kept);
    }
    const text = JSON.stringify(redacted);
    expect(credentialKeysIn(text, FAKE_CREDS)).toEqual([]);
    expect(text).not.toContain("rote_dev_only");
    // The input is not changed, and the rest of the object is kept.
    expect(original.Config.Env).toEqual(WORKER_ENV);
    expect(redacted.State).toEqual(original.State);
    expect(redacted.Config.Cmd).toEqual(original.Config.Cmd);
  });

  it("an unknown key's value is masked, and a credential-shaped key is masked even when allowlisted", () => {
    expect(redactEnvEntry("SOME_NEW_SETTING=hello")).toBe(`SOME_NEW_SETTING=${REDACTED}`);
    const allow = new Set(["MY_API_TOKEN", "ROTE_CRED_X_PASSWORD", "BANK_SECRET", "SIGNING_KEY", "PLAIN"]);
    for (const key of ["MY_API_TOKEN", "ROTE_CRED_X_PASSWORD", "BANK_SECRET", "SIGNING_KEY"]) {
      expect(isCredentialLikeKey(key), key).toBe(true);
      expect(redactEnvEntry(`${key}=v4lue`, allow)).toBe(`${key}=${REDACTED}`);
    }
    expect(redactEnvEntry("PLAIN=v4lue", allow)).toBe("PLAIN=v4lue");
    expect(redactEnvEntry("no-equals-sign")).toBe(REDACTED);
    // A container without Config.Env is returned as is.
    expect(redactContainerInspect({ Name: "/x" })).toEqual({ Name: "/x" });
  });
});

describe("the evidence credential gate", () => {
  it("reads every ROTE_CRED_* value of the repo's .env.example: the fakes the harnesses run with", async () => {
    const creds = await envExampleCredentials();
    expect(Object.keys(creds).sort()).toEqual(Object.keys(FAKE_CREDS).sort());
    for (const [key, value] of Object.entries(creds)) expect(value, key).toBe(FAKE_CREDS[key]);
    expect(credentialValuesFromEnvText("ROTE_CRED_A=\nROTE_CRED_B='quoted'\n# ROTE_CRED_C=x\nOTHER=y")).toEqual({ ROTE_CRED_B: "quoted" });
  });

  it("matches whole tokens only: the test-only fleet-op-a-x91 is not the .env.example's fleet-op-a", () => {
    const creds = { ROTE_CRED_TENANT_A_USERNAME: "fleet-op-a", ROTE_CRED_TENANT_A_PASSWORD: "fake-pass-a" };
    expect(credentialKeysIn('+   "username": "fleet-op-a-x91",', creds)).toEqual([]);
    expect(credentialKeysIn("xfleet-op-a", creds)).toEqual([]);
    expect(credentialKeysIn('"ROTE_CRED_TENANT_A_USERNAME=fleet-op-a",', creds)).toEqual(["ROTE_CRED_TENANT_A_USERNAME"]);
    expect(credentialKeysIn('{"password":"fake-pass-a"}', creds)).toEqual(["ROTE_CRED_TENANT_A_PASSWORD"]);
    expect(credentialKeysIn("typed fake-pass-a.", creds)).toEqual(["ROTE_CRED_TENANT_A_PASSWORD"]);
  });

  it("finds a value in a plain file and inside a .gz, names the file and the key, never the value", async () => {
    const out = path.join(dir, "run");
    await mkdir(path.join(out, "sub"), { recursive: true });
    await writeFile(path.join(out, "clean.json"), JSON.stringify(redactContainerInspect(container(WORKER_ENV))));
    await writeFile(path.join(out, "leaky.json"), JSON.stringify(container(WORKER_ENV)));
    await writeFile(path.join(out, "sub", "compose-logs.txt.gz"), gzipSync("worker | typed fake-pass-b into the form\n"));
    await writeFile(path.join(out, "check.txt"), "fake-pass-c");
    const { hits, scanned } = await evidenceCredentialGate(out, FAKE_CREDS, new Set(["check.txt"]));
    expect(scanned).toBe(3);
    expect(hits.map((h) => path.relative(out, h.file).split(path.sep).join("/"))).toEqual(["leaky.json", "sub/compose-logs.txt.gz"]);
    expect(hits[0]!.keys.sort()).toEqual(Object.keys(FAKE_CREDS).sort());
    expect(hits[1]!.keys).toEqual(["ROTE_CRED_TENANT_B_PASSWORD"]);
    expect(JSON.stringify(hits)).not.toMatch(/fake-pass|fleet-op-[abc]\b/);
    expect(await filesUnder(out)).toHaveLength(4);
  });

  it("control: it sees the leak in a worker-inspect.json committed before this fix, and none once that file is redacted", async () => {
    const committed = path.join("evidence", "history", "step-13a", "chaos-seed-412432443", "worker-inspect.json");
    const creds = await envExampleCredentials();
    const [hit] = await scanFilesForCredentials([committed], creds);
    expect(hit?.keys.sort()).toEqual(Object.keys(creds).sort());
    const redacted = (JSON.parse(await readFile(committed, "utf8")) as unknown[]).map((c) => redactContainerInspect(c));
    const file = path.join(dir, "worker-inspect.json");
    await writeFile(file, JSON.stringify(redacted, null, 2));
    expect(await scanFilesForCredentials([file], creds)).toEqual([]);
  });
});

describe("the gate's git mode: the evidence a branch wrote", () => {
  it("keeps added, modified and copied files and renames with a change; skips a pure move (R100)", () => {
    const z = ["A", "evidence/new.txt", "M", "evidence/changed.md", "R100", "evidence/old/x.json", "evidence/proof/x.json", "R094", "evidence/a.md", "evidence/b.md", "C075", "evidence/c.md", "evidence/d.md", ""].join("\0");
    expect(writtenEvidenceFromNameStatus(z)).toEqual(["evidence/new.txt", "evidence/changed.md", "evidence/b.md", "evidence/d.md"]);
  });

  it("an empty diff writes nothing", () => {
    expect(writtenEvidenceFromNameStatus("")).toEqual([]);
  });
});

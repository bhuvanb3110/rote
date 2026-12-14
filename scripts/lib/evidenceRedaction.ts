// What the fleet harnesses write as evidence must never carry a credential (CLAUDE.md: credentials never land in
// artifacts, logs or screenshots; step-13.md reviewer decision 11; D67). Two parts:
//
//   1. Redaction where the environment is written. `docker inspect` returns each container's Config.Env, and the
//      chaos and Day-1 harnesses saved it verbatim in worker-inspect.json (the fake ROTE_CRED_* values and the dev
//      database URL with its password, in every folder since Day 1). Now an ALLOWLIST keeps the values of plain
//      configuration keys; every other value is masked, and so is any credential-shaped key (ROTE_CRED_*,
//      *PASSWORD*, *SECRET*, *TOKEN*, *KEY*...) even if someone adds it to the allowlist.
//   2. A gate. The values of every ROTE_CRED_* line in .env.example (the fakes the harnesses run with) are searched
//      for in newly written evidence, as whole tokens. A hit fails the run (the scripts) or the job (CI,
//      scripts/check-evidence-credentials.ts). The report names the file and the KEY, never the value.
//
// Whole tokens, because a test-only credential like "fleet-op-a-x91" (src/worker/testEnv.ts) contains the
// .env.example value "fleet-op-a" and is printed by the mutation check's failing tests: a substring match would
// flag it. A value counts when the characters around it are not [A-Za-z0-9_-].
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const REDACTED = "[redacted]";

/**
 * Environment keys whose VALUES are kept in worker-inspect.json: the fleet's plain configuration (docker-compose.yml's
 * worker environment and the image's ENV lines). Anything else, ROTE_DATABASE_URL included (it carries the database
 * password), is written as KEY=[redacted]. The key itself is always kept, so the file still shows what was set.
 */
const ENV_VALUE_ALLOWLIST: ReadonlySet<string> = new Set([
  // the worker (src/worker/main.ts) and Compose
  "ROTE_WORKER_ID",
  "ROTE_LEASE_SECONDS",
  "ROTE_HEARTBEAT_SECONDS",
  "ROTE_VERIFY_SETTLE_MS",
  "ROTE_VERIFY_DEFER_BUDGET_SECONDS",
  "ROTE_VERIFY_DEFER_BACKOFF_SECONDS",
  "ROTE_RECONCILE_MARGIN_SECONDS",
  "ROTE_SHUTDOWN_GRACE_MS",
  "ROTE_EVIDENCE_DIR",
  "ROTE_BANK_FORWARD",
  "ROTE_HEALTH_FILE",
  "ROTE_METRICS_PORT",
  "ROTE_METRICS_HOST",
  "ROTE_WORKERS",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_SERVICE_NAME",
  // the image (Dockerfile, the Playwright base)
  "PATH",
  "LANG",
  "LC_ALL",
  "NODE_ENV",
  "NODE_VERSION",
  "PLAYWRIGHT_VERSION",
  "PLAYWRIGHT_BROWSERS_PATH",
  "HOME",
  "HOSTNAME",
]);

/** A key whose value is masked whatever the allowlist says. */
const CREDENTIAL_KEY_RE = /^ROTE_CRED_|PASSWORD|PASSWD|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|_URL$|^DATABASE_URL$/i;

export function isCredentialLikeKey(key: string): boolean {
  return CREDENTIAL_KEY_RE.test(key);
}

/** "KEY=value" -> itself when KEY is allowlisted and not credential-shaped, else "KEY=[redacted]". */
export function redactEnvEntry(entry: string, allowlist: ReadonlySet<string> = ENV_VALUE_ALLOWLIST): string {
  const eq = entry.indexOf("=");
  if (eq <= 0) return REDACTED; // not KEY=value: nothing to keep
  const key = entry.slice(0, eq);
  return allowlist.has(key) && !isCredentialLikeKey(key) ? entry : `${key}=${REDACTED}`;
}

/** A `docker inspect` container object with Config.Env redacted (a copy; the input is not changed). */
export function redactContainerInspect<T>(container: T, allowlist: ReadonlySet<string> = ENV_VALUE_ALLOWLIST): T {
  const copy = structuredClone(container) as T & { Config?: { Env?: unknown } };
  const env = copy.Config?.Env;
  if (Array.isArray(env)) copy.Config!.Env = env.map((e) => (typeof e === "string" ? redactEnvEntry(e, allowlist) : REDACTED));
  return copy;
}

/** The ROTE_CRED_* values in a .env-format text (.env.example): key -> value, empty values skipped. */
export function credentialValuesFromEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(ROTE_CRED_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    const value = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    if (value !== "") out[m[1]!] = value;
  }
  return out;
}

/** The ROTE_CRED_* values of the repo's .env.example (the fakes every harness runs with). */
export async function envExampleCredentials(file = ".env.example"): Promise<Record<string, string>> {
  return credentialValuesFromEnvText(await readFile(file, "utf8"));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The KEYS whose values occur in `text` as whole tokens (not inside a longer [A-Za-z0-9_-] run). */
export function credentialKeysIn(text: string, credentials: Record<string, string>): string[] {
  const hits: string[] = [];
  for (const [key, value] of Object.entries(credentials)) {
    if (value.length < 4) continue; // credentials.ts refuses shorter ones; a 1-3 char "value" would match noise
    if (new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(value)}(?![A-Za-z0-9_-])`).test(text)) hits.push(key);
  }
  return hits;
}

/** A file's text for the gate: gunzipped when it ends in .gz; bytes as latin1 (any byte sequence decodes). */
async function textOf(file: string): Promise<string> {
  const bytes = await readFile(file);
  return (file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("latin1");
}

/**
 * The evidence files a branch WROTE, from `git diff --name-status -z -M --diff-filter=ACMR <base> HEAD -- evidence`:
 * added, copied and modified files, and renamed ones only when their content changed (a score below 100). A pure move
 * (R100) writes nothing: the repo tidy (D90) moved 11,190 evidence files unchanged, 37 of them the worker-inspect.json
 * files committed before D67 with the public fakes, which past evidence keeps as recorded.
 */
export function writtenEvidenceFromNameStatus(nameStatusZ: string): string[] {
  const parts = nameStatusZ.split("\0");
  const out: string[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++]!;
    if (status === "") continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const to = parts[i + 1];
      i += 2;
      if (to && !(status[0] === "R" && status.slice(1) === "100")) out.push(to);
      continue;
    }
    const file = parts[i++];
    if (file) out.push(file);
  }
  return out;
}

export interface CredentialHit {
  file: string;
  keys: string[];
}

/** Every file in `files` that holds a credential value; paths as given. */
export async function scanFilesForCredentials(files: string[], credentials: Record<string, string>): Promise<CredentialHit[]> {
  const hits: CredentialHit[] = [];
  for (const file of files) {
    const keys = credentialKeysIn(await textOf(file), credentials);
    if (keys.length > 0) hits.push({ file, keys });
  }
  return hits;
}

/** Every file under `dir`, recursively (files only), minus any whose base name is in `except`. */
export async function filesUnder(dir: string, except: ReadonlySet<string> = new Set()): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((e) => e.isFile() && !except.has(e.name))
    .map((e) => path.join(e.parentPath, e.name))
    .sort();
}

/** One line per hit for a log or check.txt: the file and the keys, never a value. */
export function describeHits(hits: CredentialHit[]): string[] {
  return hits.map((h) => `${h.file}: the value of ${h.keys.join(", ")}`);
}

/**
 * The evidence scripts' gate (chaos.ts, evidence-day1-exit.ts): the .env.example values plus any the run itself
 * used (FAKE_CREDS can be overridden from the environment), searched for in every file under `dir` but `except`.
 */
export async function evidenceCredentialGate(
  dir: string,
  runCredentials: Record<string, string>,
  except: ReadonlySet<string> = new Set(),
): Promise<{ hits: CredentialHit[]; scanned: number }> {
  const credentials = { ...(await envExampleCredentials()) };
  for (const [key, value] of Object.entries(runCredentials)) if (!Object.values(credentials).includes(value)) credentials[`${key} (this run)`] = value;
  const files = await filesUnder(dir, except);
  return { hits: await scanFilesForCredentials(files, credentials), scanned: files.length };
}

// The Playwright pin (D28, its Step 12c amendment). The worker image is built FROM the Playwright image whose tag is
// the Dockerfile's `ARG PLAYWRIGHT_VERSION`, and the browsers inside it only match the npm package when the versions
// are equal (the worker re-checks this at startup: src/worker/playwrightVersion.ts). These pure functions compare the
// Dockerfile with the lockfile, so a bump that forgets one of them fails in `npm test` and in CI's first step
// (`npm run check:playwright-pin`), not at worker startup inside a container.

/** The default of `ARG PLAYWRIGHT_VERSION=<v>`. Throws on none, on an ARG with no default, or on two that disagree. */
export function dockerfilePlaywrightVersion(dockerfile: string): string {
  const defaults = new Set<string>();
  let declared = false;
  for (const raw of dockerfile.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^ARG\s+PLAYWRIGHT_VERSION(?:=(\S*))?\s*$/i.exec(line);
    if (!m) continue;
    declared = true;
    if (m[1] !== undefined && m[1] !== "") defaults.add(m[1]);
  }
  if (!declared) throw new Error("Dockerfile: no ARG PLAYWRIGHT_VERSION");
  if (defaults.size === 0) throw new Error("Dockerfile: ARG PLAYWRIGHT_VERSION has no default value");
  if (defaults.size > 1) throw new Error(`Dockerfile: ARG PLAYWRIGHT_VERSION has conflicting defaults: ${[...defaults].join(", ")}`);
  const [version] = defaults;
  if (!/^\d+\.\d+\.\d+$/.test(version!)) throw new Error(`Dockerfile: ARG PLAYWRIGHT_VERSION=${version} is not an exact x.y.z version`);
  return version!;
}

/** The base image the Dockerfile builds FROM, for a given version (both stages use this tag). */
export function playwrightBaseImage(version: string): string {
  return `mcr.microsoft.com/playwright:v${version}-noble`;
}

export interface LockfilePlaywright {
  playwright: string | undefined;
  playwrightCore: string | undefined;
}

/** `node_modules/playwright` and `node_modules/playwright-core` from a lockfileVersion 2/3 package-lock.json. */
export function lockfilePlaywrightVersions(lockfile: unknown): LockfilePlaywright {
  const packages = (lockfile as { packages?: Record<string, { version?: unknown }> } | null)?.packages;
  if (!packages || typeof packages !== "object") throw new Error("package-lock.json: no `packages` map (lockfileVersion 2 or 3 expected)");
  const version = (key: string) => {
    const v = packages[key]?.version;
    return typeof v === "string" ? v : undefined;
  };
  return { playwright: version("node_modules/playwright"), playwrightCore: version("node_modules/playwright-core") };
}

/** Empty when the pin holds; otherwise one line per problem. */
export function checkPlaywrightPin(dockerfileVersion: string, lock: LockfilePlaywright): string[] {
  const problems: string[] = [];
  if (lock.playwright === undefined) problems.push("package-lock.json has no node_modules/playwright");
  if (lock.playwrightCore === undefined) problems.push("package-lock.json has no node_modules/playwright-core");
  if (lock.playwright !== undefined && lock.playwright !== dockerfileVersion) {
    problems.push(`package-lock.json has playwright ${lock.playwright}, the Dockerfile's PLAYWRIGHT_VERSION is ${dockerfileVersion}`);
  }
  if (lock.playwrightCore !== undefined && lock.playwrightCore !== dockerfileVersion) {
    problems.push(`package-lock.json has playwright-core ${lock.playwrightCore}, the Dockerfile's PLAYWRIGHT_VERSION is ${dockerfileVersion}`);
  }
  return problems;
}

// --- Digests (13c reviewer decision 2, D82) ----------------------------------------------------------------------
// Every base image is pinned by digest, like the observability images: a tag can be re-pushed, a digest cannot.

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** The default of `ARG PLAYWRIGHT_DIGEST=sha256:<64 hex>`. Throws on none, no default, two that disagree, or a bad form. */
export function dockerfilePlaywrightDigest(dockerfile: string): string {
  const defaults = new Set<string>();
  let declared = false;
  for (const raw of dockerfile.split(/\r?\n/)) {
    const m = /^ARG\s+PLAYWRIGHT_DIGEST(?:=(\S*))?\s*$/i.exec(raw.trim());
    if (!m) continue;
    declared = true;
    if (m[1] !== undefined && m[1] !== "") defaults.add(m[1]);
  }
  if (!declared) throw new Error("Dockerfile: no ARG PLAYWRIGHT_DIGEST");
  if (defaults.size === 0) throw new Error("Dockerfile: ARG PLAYWRIGHT_DIGEST has no default value");
  if (defaults.size > 1) throw new Error(`Dockerfile: ARG PLAYWRIGHT_DIGEST has conflicting defaults: ${[...defaults].join(", ")}`);
  const [digest] = defaults;
  if (!DIGEST_RE.test(digest!)) throw new Error(`Dockerfile: ARG PLAYWRIGHT_DIGEST=${digest} is not sha256:<64 lower-case hex>`);
  return digest!;
}

/** The exact FROM every stage must use: the version's tag AND the digest. */
export const PLAYWRIGHT_FROM = "mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@${PLAYWRIGHT_DIGEST}";

/** Empty when every FROM is the Playwright image by version and digest (at least one FROM); else one line per problem. */
export function checkDockerfileFroms(dockerfile: string): string[] {
  const problems: string[] = [];
  let froms = 0;
  for (const [i, raw] of dockerfile.split(/\r?\n/).entries()) {
    const m = /^FROM\s+(\S+)(?:\s+AS\s+\S+)?\s*$/i.exec(raw.trim());
    if (!m) continue;
    froms += 1;
    if (m[1] !== PLAYWRIGHT_FROM) problems.push(`Dockerfile line ${i + 1}: FROM ${m[1]} is not ${PLAYWRIGHT_FROM}`);
  }
  if (froms === 0) problems.push("Dockerfile: no FROM line");
  return problems;
}

/** A Postgres image reference found in a Compose or workflow file. */
export interface PostgresImageRef {
  file: string;
  line: number;
  image: string;
}

/** Every `image: postgres...` in a YAML text (Compose services, workflow service containers). */
export function postgresImageRefs(file: string, text: string): PostgresImageRef[] {
  const refs: PostgresImageRef[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const m = /^\s*image:\s*["']?((?:docker\.io\/)?(?:library\/)?postgres[:@]\S*?)["']?\s*(?:#.*)?$/.exec(raw);
    if (m) refs.push({ file, line: i + 1, image: m[1]! });
  }
  return refs;
}

/**
 * Empty when there is at least one reference and every one is `postgres:<major>@sha256:<64 hex>`, all with the
 * same tag and digest; else one line per problem. Returns the pin it found as well.
 */
export function checkPostgresPins(refs: PostgresImageRef[]): { pin: string | undefined; problems: string[] } {
  const problems: string[] = [];
  if (refs.length === 0) return { pin: undefined, problems: ["no postgres image reference found"] };
  const pins = new Set<string>();
  for (const r of refs) {
    if (!/^postgres:\d+@sha256:[0-9a-f]{64}$/.test(r.image)) problems.push(`${r.file}:${r.line}: ${r.image} is not postgres:<major>@sha256:<64 hex>`);
    else pins.add(r.image);
  }
  if (pins.size > 1) problems.push(`the postgres pins disagree: ${[...pins].join(", ")}`);
  return { pin: pins.size === 1 ? [...pins][0] : undefined, problems };
}

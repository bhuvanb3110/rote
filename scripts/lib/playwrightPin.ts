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

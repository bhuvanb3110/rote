// npm run check:playwright-pin -- the base images are pinned, and agree:
//   - the lockfile's playwright / playwright-core equal the Dockerfile's PLAYWRIGHT_VERSION (D28, Step 12c amendment);
//   - both Dockerfile stages are FROM the Playwright image by that version AND `ARG PLAYWRIGHT_DIGEST`, a well-formed
//     sha256 digest (13c reviewer decision 2, D82);
//   - every `image: postgres...` in docker-compose.yml and .github/workflows/*.yml is postgres:<major>@sha256:<digest>,
//     all the same (D82).
// Offline, so CI runs it right after `npm ci` (the `docker` job's build proves the digest exists). The same
// comparisons are tests in scripts/lib/playwrightPin.test.ts. Exit 1 on any problem.
//
//   --online   also asks the registry (`docker buildx imagetools inspect`) that each pinned digest exists, and whether
//              its tag still points at it. A moved tag is reported, not failed: it is news for a human, and adopting
//              the new image is a reviewed step. A pinned digest that does not resolve fails.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  checkDockerfileFroms,
  checkPlaywrightPin,
  checkPostgresPins,
  dockerfilePlaywrightDigest,
  dockerfilePlaywrightVersion,
  lockfilePlaywrightVersions,
  playwrightBaseImage,
  postgresImageRefs,
} from "./lib/playwrightPin.js";

const run = promisify(execFile);

/** The index digest a reference resolves to at the registry. */
async function registryDigest(ref: string): Promise<string> {
  const { stdout } = await run("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"], { maxBuffer: 16 * 1024 * 1024 });
  const digest = (JSON.parse(stdout) as { digest?: unknown }).digest;
  if (typeof digest !== "string") throw new Error(`no digest in the registry's answer for ${ref}`);
  return digest;
}

async function online(lines: string[], problems: string[], pins: Array<{ tag: string; digest: string }>): Promise<void> {
  for (const { tag, digest } of pins) {
    const repo = tag.slice(0, tag.lastIndexOf(":"));
    try {
      const pinned = await registryDigest(`${repo}@${digest}`);
      if (pinned !== digest) problems.push(`${repo}@${digest} resolves to ${pinned}`);
    } catch (err) {
      problems.push(`${repo}@${digest} does not resolve: ${(err as Error).message.split("\n")[0]}`);
      continue;
    }
    try {
      const now = await registryDigest(tag);
      lines.push(now === digest ? `online: ${tag} still points at the pinned ${digest}` : `online: ${tag} has MOVED: it now points at ${now}; pinned ${digest} (reported, not failed)`);
    } catch (err) {
      lines.push(`online: ${tag} could not be resolved (${(err as Error).message.split("\n")[0]}); the pinned digest exists`);
    }
  }
}

async function main(): Promise<void> {
  const lines: string[] = [];
  const problems: string[] = [];
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const version = dockerfilePlaywrightVersion(dockerfile);
  const digest = dockerfilePlaywrightDigest(dockerfile);
  const lock = lockfilePlaywrightVersions(JSON.parse(readFileSync("package-lock.json", "utf8")));
  problems.push(...checkPlaywrightPin(version, lock), ...checkDockerfileFroms(dockerfile));
  lines.push(`playwright pin: package-lock.json playwright ${lock.playwright}, playwright-core ${lock.playwrightCore}; Dockerfile ${playwrightBaseImage(version)}@${digest}`);

  const yamlFiles = ["docker-compose.yml", ...readdirSync(path.join(".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => path.join(".github", "workflows", f))];
  const refs = yamlFiles.flatMap((f) => postgresImageRefs(f.split(path.sep).join("/"), readFileSync(f, "utf8")));
  const postgres = checkPostgresPins(refs);
  problems.push(...postgres.problems);
  lines.push(`postgres pin: ${postgres.pin ?? "(none)"} in ${refs.length} place(s): ${refs.map((r) => `${r.file}:${r.line}`).join(", ")}`);

  if (process.argv.includes("--online")) {
    const pins = [{ tag: playwrightBaseImage(version), digest }];
    if (postgres.pin) {
      const [tag, pgDigest] = postgres.pin.split("@") as [string, string];
      pins.push({ tag, digest: pgDigest });
    }
    await online(lines, problems, pins);
  }

  for (const line of lines) console.log(line);
  if (problems.length > 0) {
    console.error(`image pins: MISMATCH\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log("image pins: OK");
  }
}

main().catch((err) => {
  console.error(`image pins: ERROR -- ${(err as Error).message}`);
  process.exitCode = 1;
});

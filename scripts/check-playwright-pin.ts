// npm run check:playwright-pin -- the lockfile's playwright / playwright-core must equal the Dockerfile's
// PLAYWRIGHT_VERSION (D28, Step 12c amendment). CI runs it right after `npm ci`; the same comparison is a test in
// scripts/lib/playwrightPin.test.ts. Prints one line; exit 1 on a mismatch.
import { readFileSync } from "node:fs";
import { checkPlaywrightPin, dockerfilePlaywrightVersion, lockfilePlaywrightVersions, playwrightBaseImage } from "./lib/playwrightPin.js";

try {
  const dockerfileVersion = dockerfilePlaywrightVersion(readFileSync("Dockerfile", "utf8"));
  const lock = lockfilePlaywrightVersions(JSON.parse(readFileSync("package-lock.json", "utf8")));
  const problems = checkPlaywrightPin(dockerfileVersion, lock);
  if (problems.length > 0) {
    console.error(`playwright pin: MISMATCH\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log(`playwright pin: OK -- package-lock.json playwright ${lock.playwright}, playwright-core ${lock.playwrightCore}; Dockerfile ${playwrightBaseImage(dockerfileVersion)}`);
  }
} catch (err) {
  console.error(`playwright pin: ERROR -- ${(err as Error).message}`);
  process.exitCode = 1;
}

// Where a run writes when it is not told where (D93): evidence/runs/<script>/..., which .gitignore ignores. A routine
// run never recreates a pre-tidy top-level folder (evidence/chaos/, evidence/mutation-check/...) and never leaves
// untracked clutter in a clone. Evidence that a document will cite is moved there deliberately: into evidence/proof/
// when the README or FLEET_DESIGN cites it, into evidence/history/<step>/ otherwise.
//
// Every default output folder is built here; runs.test.ts fails on a script or module that builds one under
// evidence/ any other way.
import path from "node:path";

/** The git-ignored folder every default output lives under. */
export const RUNS_DIR = path.join("evidence", "runs");

/** `evidence/runs/<script>/<parts...>`: `script` is the script's file name without `.ts` (or `cli` for the CLI). */
export function defaultRunDir(script: string, ...parts: string[]): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(script)) throw new Error(`defaultRunDir: "${script}" is not a script name (lower-case letters, digits, dashes)`);
  for (const p of parts) if (p === "" || p.includes("..") || path.isAbsolute(p)) throw new Error(`defaultRunDir: "${p}" is not a folder name under ${script}/`);
  return path.join(RUNS_DIR, script, ...parts);
}

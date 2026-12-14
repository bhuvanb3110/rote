// The clean-clone check's last step (kept with its output in evidence/proof/clean-clone-check/): with the stack still
// up after the Quickstart's chaos run, open the README's two URLs, record their HTTP status and page titles, and take
// one screenshot of each. Run from the clone (its own node_modules): npx tsx ui-check.ts <out dir>
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const out = process.argv[2];
if (!out) throw new Error("usage: npx tsx ui-check.ts <out dir>");
const lines: string[] = [];
const log = (l: string) => {
  console.log(l);
  lines.push(l);
};

async function status(url: string): Promise<number> {
  const res = await fetch(url);
  await res.arrayBuffer();
  return res.status;
}

const browser = await chromium.launch();
try {
  log(`UI check, ${new Date().toISOString()}`);
  for (const url of ["http://127.0.0.1:3000/", "http://127.0.0.1:3000/api/health", "http://127.0.0.1:16686/"]) log(`GET ${url} -> HTTP ${await status(url)}`);

  const page = await browser.newPage({ viewport: { width: 1600, height: 1160 } });
  await page.goto("http://127.0.0.1:3000/", { waitUntil: "networkidle" });
  await page.locator('[data-testid^="data-testid Panel header"]').first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(5000);
  log(`Grafana home: title "${await page.title()}", ${await page.locator('[data-testid^="data-testid Panel header"]').count()} panels, login form: ${(await page.locator('input[name="password"]').count()) > 0 ? "yes" : "no"}`);
  await page.screenshot({ path: path.join(out, "grafana-home.png") });

  await page.goto("http://127.0.0.1:16686/search?service=rote-api&limit=20", { waitUntil: "networkidle" });
  await page.getByText("rote-api", { exact: false }).first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(3000);
  log(`Jaeger search: title "${await page.title()}", service rote-api`);
  await page.screenshot({ path: path.join(out, "jaeger-search.png") });
  log("RESULT: PASS");
} catch (err) {
  log(`ERROR: ${(err as Error).message}`);
  log("RESULT: FAIL");
  process.exitCode = 1;
} finally {
  await browser.close();
  await writeFile(path.join(out, "07-ui-check.txt"), lines.join("\n") + "\n");
}

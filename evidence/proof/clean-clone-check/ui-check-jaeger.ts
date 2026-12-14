// The clean-clone check's Jaeger step as the README's reader does it: open http://127.0.0.1:16686, choose the
// service rote-api, click Find Traces. Appends to <out>/07-ui-check.txt and saves jaeger-search.png.
// Run from the clone: npx tsx ui-check-jaeger.ts <out dir>
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const out = process.argv[2];
if (!out) throw new Error("usage: npx tsx ui-check-jaeger.ts <out dir>");
const lines: string[] = [];
const log = (l: string) => {
  console.log(l);
  lines.push(l);
};
const browser = await chromium.launch();
try {
  log(`Jaeger, the reader's path, ${new Date().toISOString()}`);
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  await page.goto("http://127.0.0.1:16686/", { waitUntil: "networkidle" });
  const service = page.locator('[data-testid="select-service"], #service, [aria-label="Service"]').first();
  await page.getByText("Service", { exact: false }).first().waitFor({ timeout: 30_000 });
  // The service picker: click it, then the rote-api option.
  await page.locator(".ant-select").first().click().catch(() => service.click());
  await page.getByText("rote-api", { exact: true }).last().click();
  await page.getByRole("button", { name: "Find Traces" }).click();
  await page.getByText("traces", { exact: false }).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  const error = await page.getByText("There was an error loading traces").count();
  const header = (await page.locator("text=/\\d+ Traces?/i").first().textContent().catch(() => null)) ?? "(no count)";
  log(`Jaeger search via the form: service rote-api, Find Traces -> ${error > 0 ? "ERROR shown" : `no error; "${header.trim()}"`}`);
  await page.screenshot({ path: path.join(out, "jaeger-search.png") });
  log(error > 0 ? "RESULT: FAIL" : "RESULT: PASS");
  if (error > 0) process.exitCode = 1;
} catch (err) {
  log(`ERROR: ${(err as Error).message}`);
  log("RESULT: FAIL");
  process.exitCode = 1;
} finally {
  await browser.close();
  await appendFile(path.join(out, "07-ui-check.txt"), "\n" + lines.join("\n") + "\n");
}

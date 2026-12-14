// Screenshot masking on a real Chromium (docs/DECISIONS.md D81, REPO_NOTES known limitation 1): every element that
// shows a mask value is painted over in the mask colour, and a screenshot whose masks cannot be trusted is replaced by
// a solid image. The pixels are read back from the PNG itself (src/testing/pngPixels.ts), inside each element's box
// as measured on the page.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { countColour, insideOf } from "../testing/pngPixels.js";
import { SCREENSHOT_MASK_RGB } from "./screenshotMask.js";
import { WebSurface } from "./webSurface.js";

const SECRET = "op-secret-7";

let browser: Browser;
const open: WebSurface[] = [];

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

afterAll(async () => {
  await browser.close();
});

async function surfaceWith(maskValues: string[] | undefined, html: string): Promise<{ surface: WebSurface; page: Page }> {
  const surface = await WebSurface.launch({ browser, maskValues });
  open.push(surface);
  const page = surface.playwrightPage;
  await page.setContent(html);
  return { surface, page };
}

const PAGE = `<!doctype html><html><body style="margin:0;padding:8px;font:16px sans-serif;background:#fff">
<div id="who" style="display:inline-block;padding:4px">Signed in as ${SECRET}</div>
<p id="plain" style="display:inline-block;padding:4px">Member Lookup</p>
<div><input id="user" type="text" style="width:220px;height:24px" /></div>
<div><input id="pass" type="password" style="width:220px;height:24px" /></div>
</body></html>`;

/** The mask-coloured share of the pixels wholly inside `selector`'s box. */
async function maskedShare(png: Buffer, page: Page, selector: string, frame?: string): Promise<number> {
  const locator = frame ? page.frameLocator(frame).locator(selector) : page.locator(selector);
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${selector} has no box`);
  const count = await countColour(browser, png, SCREENSHOT_MASK_RGB, insideOf(box));
  return count.matching / count.total;
}

async function maskedPixels(png: Buffer): Promise<number> {
  return (await countColour(browser, png, SCREENSHOT_MASK_RGB)).matching;
}

describe("screenshot masking (D81)", () => {
  it("masks the element that shows the value and the inputs that hold it; leaves other text alone", async () => {
    const { surface, page } = await surfaceWith([SECRET], PAGE);
    await page.fill("#user", SECRET);
    await page.fill("#pass", SECRET);
    const { screenshot } = await surface.perceive();
    expect(await maskedShare(screenshot, page, "#who")).toBe(1);
    expect(await maskedShare(screenshot, page, "#user")).toBe(1);
    expect(await maskedShare(screenshot, page, "#pass")).toBe(1);
    expect(await maskedShare(screenshot, page, "#plain")).toBe(0);
    expect(surface.screenshotFullMasks).toBe(0);
  }, 30_000);

  it("the control: the same page with no mask values has no mask colour anywhere", async () => {
    const { surface, page } = await surfaceWith(undefined, PAGE);
    await page.fill("#user", SECRET);
    const { screenshot } = await surface.perceive();
    expect(await maskedPixels(screenshot)).toBe(0);
  }, 30_000);

  it("a value split across elements masks their smallest common element", async () => {
    const { surface, page } = await surfaceWith([SECRET], `<body style="margin:8px;font:16px sans-serif"><div id="who" style="display:inline-block;padding:4px">Signed in as <b>op-sec</b>ret-7</div></body>`);
    const { screenshot } = await surface.perceive();
    expect(await maskedShare(screenshot, page, "#who")).toBe(1);
  }, 30_000);

  it("matching ignores case (a value shown upper-cased is still masked)", async () => {
    const { surface, page } = await surfaceWith([SECRET], `<body style="margin:8px;font:16px sans-serif"><div id="who" style="display:inline-block;padding:4px">SIGNED IN AS ${SECRET.toUpperCase()}</div></body>`);
    const { screenshot } = await surface.perceive();
    expect(await maskedShare(screenshot, page, "#who")).toBe(1);
  }, 30_000);

  it("masks inside an iframe too", async () => {
    const inner = `<body style='margin:8px;font:16px sans-serif'><div id='who' style='display:inline-block;padding:4px'>Signed in as ${SECRET}</div></body>`;
    const { surface, page } = await surfaceWith([SECRET], `<body style="margin:8px"><iframe id="f" srcdoc="${inner}" style="width:400px;height:80px;border:0"></iframe></body>`);
    await page.frameLocator("#f").locator("#who").waitFor();
    const { screenshot } = await surface.perceive();
    expect(await maskedShare(screenshot, page, "#who", "#f")).toBe(1);
  }, 30_000);

  it("fails closed: text overflowing its box makes the whole screenshot one solid mask colour, and is counted", async () => {
    const { surface, page } = await surfaceWith([SECRET], `<body style="margin:8px;font:16px sans-serif"><div id="who" style="width:30px;white-space:nowrap">Signed in as ${SECRET}</div></body>`);
    const { screenshot } = await surface.perceive();
    const count = await countColour(browser, screenshot, SCREENSHOT_MASK_RGB);
    expect(count.matching).toBe(count.total);
    expect({ width: count.width, height: count.height }).toEqual(page.viewportSize());
    expect(surface.screenshotFullMasks).toBe(1);
  }, 30_000);

  it("an overflow the element clips does not count as escaping (no full mask)", async () => {
    const { surface, page } = await surfaceWith([SECRET], `<body style="margin:8px;font:16px sans-serif"><div id="who" style="width:90px;height:22px;white-space:nowrap;overflow:hidden">Signed in as ${SECRET}</div></body>`);
    const { screenshot } = await surface.perceive();
    expect(await maskedShare(screenshot, page, "#who")).toBe(1);
    expect(surface.screenshotFullMasks).toBe(0);
  }, 30_000);

  it("masks nothing for an empty value, or for a value the page does not show", async () => {
    for (const values of [[""], ["not-on-this-page"]]) {
      const { surface, page } = await surfaceWith(values, PAGE);
      await page.fill("#user", SECRET);
      const { screenshot } = await surface.perceive();
      expect(await maskedPixels(screenshot), JSON.stringify(values)).toBe(0);
      expect(surface.screenshotFullMasks).toBe(0);
    }
  }, 30_000);
});

// Unit tests for WebSurface.perceive()'s screenshot retry (docs/DECISIONS.md D8) and its masking gate (D81). No
// browser is launched: a fake Page stands in, so the failure sequence is exact rather than load-dependent. The real
// pixels are tested in mask.test.ts.
import { describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { SCREENSHOT_MASK_COLOR, solidPng } from "./screenshotMask.js";
import { WebSurface } from "./webSurface.js";

const TRANSIENT = "page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot";

/** A fake Page whose screenshot() fails with the given messages, in order, then succeeds. */
function fakePage(failures: string[]): { page: Page; screenshotCalls: () => number } {
  let calls = 0;
  const page = {
    url: () => "http://localhost:4100/",
    screenshot: async () => {
      calls += 1;
      const failure = failures[calls - 1];
      if (failure !== undefined) throw new Error(failure);
      return Buffer.from("fake-png");
    },
    locator: () => ({
      ariaSnapshot: async () => "- heading \"Member Lookup\"",
      innerText: async () => "Member Lookup",
      allInnerTexts: async () => ["Member Lookup"],
    }),
  };
  return { page: page as unknown as Page, screenshotCalls: () => calls };
}

// The constructor is private (callers use WebSurface.launch()); a test may reach it directly to
// inject the fake page.
function surfaceFor(page: Page): WebSurface {
  const Ctor = WebSurface as unknown as new (b: Browser, c: BrowserContext, p: Page) => WebSurface;
  return new Ctor({} as Browser, {} as BrowserContext, page);
}

describe("WebSurface.perceive screenshot retry", () => {
  it("retries a transient 'Unable to capture screenshot' once and returns the screenshot", async () => {
    const { page, screenshotCalls } = fakePage([TRANSIENT]);
    const surface = surfaceFor(page);
    expect(surface.screenshotRetries).toBe(0);

    const observation = await surface.perceive();

    expect(observation.screenshot.toString()).toBe("fake-png");
    expect(observation.visibleText).toBe("Member Lookup");
    expect(surface.screenshotRetries).toBe(1);
    expect(screenshotCalls()).toBe(2);
  });

  it("throws the original error after 3 failed attempts", async () => {
    const { page, screenshotCalls } = fakePage([TRANSIENT, TRANSIENT, TRANSIENT]);
    const surface = surfaceFor(page);

    await expect(surface.perceive()).rejects.toThrow(/Unable to capture screenshot/);
    expect(screenshotCalls()).toBe(3);
    expect(surface.screenshotRetries).toBe(2);
  });

  it("does not retry a different error", async () => {
    const { page, screenshotCalls } = fakePage(["Target page, context or browser has been closed"]);
    const surface = surfaceFor(page);

    await expect(surface.perceive()).rejects.toThrow(/has been closed/);
    expect(screenshotCalls()).toBe(1);
    expect(surface.screenshotRetries).toBe(0);
  });
});

/**
 * A fake Page for the masking path: one frame whose planner returns `plans` in order (the last one repeats), or
 * throws when a plan is an Error. screenshot() records the options it got.
 */
function fakeMaskPage(plans: Array<{ indices: number[]; escaped: number } | Error>, url = () => "http://localhost:4100/home") {
  let planCalls = 0;
  const shots: Array<Record<string, unknown> | undefined> = [];
  const candidates = {
    evaluateAll: async () => {
      const plan = plans[Math.min(planCalls, plans.length - 1)]!;
      planCalls += 1;
      if (plan instanceof Error) throw plan;
      return plan;
    },
    nth: (i: number) => ({ nth: i }),
  };
  const page = {
    url,
    frames: () => [{ locator: () => candidates }],
    viewportSize: () => ({ width: 4, height: 3 }),
    screenshot: async (options?: Record<string, unknown>) => {
      shots.push(options);
      return Buffer.from("masked-png");
    },
    locator: () => ({
      ariaSnapshot: async () => "",
      innerText: async () => "",
      allInnerTexts: async () => [],
    }),
  };
  return { page: page as unknown as Page, shots, planCalls: () => planCalls };
}

function maskedSurfaceFor(page: Page, maskValues: string[]): WebSurface {
  const Ctor = WebSurface as unknown as new (b: Browser, c: BrowserContext, p: Page, owns: boolean, m: string[]) => WebSurface;
  return new Ctor({} as Browser, {} as BrowserContext, page, false, maskValues);
}

describe("WebSurface screenshot masking: the gate (D81)", () => {
  it("no mask values: one plain screenshot, no planning", async () => {
    const { page, shots, planCalls } = fakeMaskPage([{ indices: [1], escaped: 0 }]);
    await maskedSurfaceFor(page, []).perceive();
    expect(shots).toEqual([undefined]);
    expect(planCalls()).toBe(0);
  });

  it("a plan that holds across the screenshot: the screenshot is kept, masked by nth() of the planned candidates", async () => {
    const { page, shots, planCalls } = fakeMaskPage([{ indices: [2, 5], escaped: 0 }]);
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.toString()).toBe("masked-png");
    expect(shots).toEqual([{ mask: [{ nth: 2 }, { nth: 5 }], maskColor: SCREENSHOT_MASK_COLOR }]);
    expect(planCalls()).toBe(2); // before and after
    expect(surface.screenshotFullMasks).toBe(0);
    expect(surface.screenshotMaskedElements).toBe(2);
  });

  it("the page changed under the screenshot: it is taken again, and kept once the plan holds", async () => {
    const { page, shots } = fakeMaskPage([{ indices: [2], escaped: 0 }, { indices: [3], escaped: 0 }]);
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.toString()).toBe("masked-png");
    expect(shots.map((s) => (s?.mask as unknown[]).length)).toEqual([1, 1]);
    expect(surface.screenshotFullMasks).toBe(0);
  });

  it("a plan that never holds (the URL keeps changing): fail closed, a solid mask-colour image, counted", async () => {
    let n = 0;
    const { page, shots } = fakeMaskPage([{ indices: [2], escaped: 0 }], () => `http://localhost:4100/p${(n += 1)}`);
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.equals(solidPng(4, 3))).toBe(true);
    expect(shots).toHaveLength(3);
    expect(surface.screenshotFullMasks).toBe(1);
  });

  it("text escaping its box: no screenshot is taken at all; the solid image instead", async () => {
    const { page, shots } = fakeMaskPage([{ indices: [2], escaped: 1 }]);
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.equals(solidPng(4, 3))).toBe(true);
    expect(shots).toHaveLength(0);
    expect(surface.screenshotFullMasks).toBe(1);
  });

  it("planning throws every time: the solid image, never an unmasked screenshot", async () => {
    const { page, shots } = fakeMaskPage([new Error("Execution context was destroyed")]);
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.equals(solidPng(4, 3))).toBe(true);
    expect(shots).toHaveLength(0);
    expect(surface.screenshotFullMasks).toBe(1);
  });

  it("the transient screenshot retry (D8) still applies to a masked screenshot", async () => {
    const { page, shots } = fakeMaskPage([{ indices: [1], escaped: 0 }]);
    let failed = false;
    const original = (page as unknown as { screenshot: (o?: Record<string, unknown>) => Promise<Buffer> }).screenshot;
    (page as unknown as { screenshot: (o?: Record<string, unknown>) => Promise<Buffer> }).screenshot = async (o) => {
      if (!failed) {
        failed = true;
        throw new Error(TRANSIENT);
      }
      return original(o);
    };
    const surface = maskedSurfaceFor(page, ["secret"]);
    const { screenshot } = await surface.perceive();
    expect(screenshot.toString()).toBe("masked-png");
    expect(shots).toHaveLength(1);
    expect(surface.screenshotRetries).toBe(1);
  });
});

describe("solidPng", () => {
  it("is a valid PNG signature with an IHDR of the given size", () => {
    const png = solidPng(7, 5);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(7);
    expect(png.readUInt32BE(20)).toBe(5);
  });

  it("refuses a non-positive size", () => {
    expect(() => solidPng(0, 5)).toThrow(/positive integers/);
  });
});

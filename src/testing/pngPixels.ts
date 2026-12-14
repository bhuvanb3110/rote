// Test helper: count the pixels of one colour in a PNG, decoded by Chromium itself (an <img> drawn on a canvas), so
// no PNG decoder is added to the dependencies. Used by the screenshot-masking tests (docs/DECISIONS.md D81).
import type { Browser } from "playwright";

// The repo's tsconfig has no DOM lib: the page globals used below, typed for this module only (nothing is emitted).
declare const Image: new () => { src: string; decode(): Promise<void>; naturalWidth: number; naturalHeight: number };
declare const document: {
  createElement(tag: "canvas"): {
    width: number;
    height: number;
    getContext(kind: "2d"): {
      drawImage(image: unknown, x: number, y: number): void;
      getImageData(x: number, y: number, width: number, height: number): { data: ArrayLike<number> };
    } | null;
  };
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ColourCount {
  /** Pixels looked at (the whole image, or the rect). */
  total: number;
  /** Of those, the ones exactly `rgb`. */
  matching: number;
  /** The image's size. */
  width: number;
  height: number;
}

/**
 * How many pixels of `png` (inside `rect`, else everywhere) are exactly `rgb`. Opens and closes its own page on
 * `browser`. A screenshot is lossless, so an exact match is the right test.
 */
export async function countColour(browser: Browser, png: Buffer, rgb: readonly [number, number, number], rect?: Rect): Promise<ColourCount> {
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ({ b64, rgb, rect }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        const r = rect ?? { x: 0, y: 0, width: img.naturalWidth, height: img.naturalHeight };
        const data = ctx.getImageData(r.x, r.y, r.width, r.height).data;
        let matching = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] === rgb[0] && data[i + 1] === rgb[1] && data[i + 2] === rgb[2]) matching += 1;
        }
        return { total: data.length / 4, matching, width: img.naturalWidth, height: img.naturalHeight };
      },
      { b64: png.toString("base64"), rgb: [...rgb], rect },
    );
  } finally {
    await page.close();
  }
}

/** `box` shrunk by `inset` px on every side and rounded inwards: pixels wholly inside the element. */
export function insideOf(box: Rect, inset = 1): Rect {
  const x = Math.ceil(box.x) + inset;
  const y = Math.ceil(box.y) + inset;
  const right = Math.floor(box.x + box.width) - inset;
  const bottom = Math.floor(box.y + box.height) - inset;
  if (right <= x || bottom <= y) throw new Error(`insideOf: box ${JSON.stringify(box)} is too small for an inset of ${inset}`);
  return { x, y, width: right - x, height: bottom - y };
}

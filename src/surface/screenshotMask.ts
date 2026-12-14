// Masking credential values out of screenshots (REPO_NOTES known limitation 1, docs/DECISIONS.md D81).
//
// What to mask comes from the capability, not from selectors: runReplay passes the values of the inputs marked
// `redact: true` (the operator's username and password), and WebSurface masks every element that shows one:
//   - an input, textarea or select whose current value (or, for a select, its text) contains a value;
//   - the smallest element whose text contains a value: its textContent does, and no child element's does. So
//     "Signed in as <b>al</b>ice" masks the whole line, not nothing.
// Matching ignores case (CSS text-transform cannot hide a match); masking too much is the safe direction.
//
// The gate (fail closed): Playwright paints each mask over its element's box. Before a masked screenshot is kept:
//   - every flagged element's rendered text must lie inside its own box (text can overflow a box; a clipping
//     overflow on that axis counts as inside);
//   - the plan made again AFTER the screenshot must equal the one made before it (the page did not change under
//     the screenshot, so each `nth(i)` mask still covered the element it was planned for).
// If either fails twice, or planning throws, the screenshot is replaced by a solid image in the mask colour.
import { deflateSync } from "node:zlib";

/** Playwright's default mask colour, named so the tests can count it. */
export const SCREENSHOT_MASK_COLOR = "#FF00FF";
export const SCREENSHOT_MASK_RGB: readonly [number, number, number] = [0xff, 0x00, 0xff];

/** Every element of a frame's document that can show text, in the order Playwright's `nth` counts them. */
export const MASK_CANDIDATES_SELECTOR = "body, body *";

// The slice of the DOM the in-page planner reads. The build has no DOM lib (tsconfig "lib": ["ES2022"]), so these
// are declared here, for this module only; nothing is emitted for them.
interface DomRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}
export interface DomElement {
  tagName: string;
  textContent: string | null;
  children: ArrayLike<DomElement>;
  getBoundingClientRect(): DomRect;
  value?: unknown;
}
interface DomRange {
  selectNodeContents(node: DomElement): void;
  getClientRects(): ArrayLike<DomRect>;
  detach(): void;
}
declare const document: { createRange(): DomRange };
declare function getComputedStyle(el: DomElement): { overflowX: string; overflowY: string };

/** The plan for one frame: which candidates to mask, and how many of them have text escaping their box. */
export interface FrameMaskPlan {
  indices: number[];
  escaped: number;
}

/**
 * Runs IN THE PAGE (Locator.evaluateAll over MASK_CANDIDATES_SELECTOR), so it must be self-contained: Playwright
 * sends its source text. No inner named functions and no `const f = () => ...`: tsx (esbuild keepNames) would wrap
 * those in a `__name(...)` helper that does not exist in the page. Callbacks passed straight to a call are fine.
 */
export function planFrameMasks(elements: DomElement[], values: string[]): FrameMaskPlan {
  const needles = values.map((v) => v.toLowerCase()).filter((v) => v.length > 0);
  const textMatches = new Set<DomElement>();
  for (const el of elements) {
    const text = (el.textContent ?? "").toLowerCase();
    if (needles.some((n) => text.includes(n))) textMatches.add(el);
  }
  const indices: number[] = [];
  let escaped = 0;
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]!;
    const tag = el.tagName;
    let flag = false;
    let isField = false;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      isField = true;
      const value = String(el.value ?? "").toLowerCase();
      flag = needles.some((n) => value.includes(n));
    } else if (tag === "SELECT") {
      isField = true;
      flag = textMatches.has(el);
    } else if (textMatches.has(el)) {
      flag = !Array.from(el.children).some((child) => textMatches.has(child));
    }
    if (!flag) continue;
    indices.push(i);
    if (isField) continue; // a field draws its value inside its own box
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = Array.from(range.getClientRects());
    range.detach();
    const out = rects.some(
      (r) =>
        (r.width > 0 || r.height > 0) &&
        ((!clipsX && (r.left < box.left - 1 || r.right > box.right + 1)) ||
          (!clipsY && (r.top < box.top - 1 || r.bottom > box.bottom + 1))),
    );
    if (out) escaped += 1;
  }
  return { indices, escaped };
}

// --- A solid PNG (the fail-closed screenshot) -----------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** An 8-bit RGB PNG of `width` × `height` pixels, every one `rgb`. */
export function solidPng(width: number, height: number, rgb: readonly [number, number, number] = SCREENSHOT_MASK_RGB): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`solidPng: width and height must be positive integers (got ${width} × ${height})`);
  }
  const row = Buffer.alloc(1 + width * 3); // filter byte 0, then RGB triples
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y += 1) row.copy(raw, y * row.length);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The non-empty mask values, de-duplicated (an empty value would match every element). */
export function normalizeMaskValues(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).filter((v) => typeof v === "string" && v.length > 0))];
}

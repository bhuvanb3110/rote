// scripts/lib/pngText.ts: a PNG's text chunks, for the proof screenshots' credential gate (D72).
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pngTextChunks } from "./pngText.js";

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]); // CRC not checked
}
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = chunk("IHDR", Buffer.alloc(13));
const IEND = chunk("IEND", Buffer.alloc(0));

describe("pngTextChunks", () => {
  it("a PNG with no text chunks (what Playwright writes) has none", () => {
    expect(pngTextChunks(Buffer.concat([SIG, IHDR, chunk("IDAT", Buffer.from([1, 2, 3])), IEND]))).toEqual([]);
  });

  it("reads tEXt, zTXt and iTXt (plain and compressed)", () => {
    const png = Buffer.concat([
      SIG,
      IHDR,
      chunk("tEXt", Buffer.from("Comment\0plain words", "latin1")),
      chunk("zTXt", Buffer.concat([Buffer.from("Software\0\0", "latin1"), deflateSync(Buffer.from("zipped words"))])),
      chunk("iTXt", Buffer.concat([Buffer.from("Title\0\0\0en\0Titel\0", "latin1"), Buffer.from("unicode words ✓", "utf8")])),
      chunk("iTXt", Buffer.concat([Buffer.from("Description\0\x01\0\0\0", "latin1"), deflateSync(Buffer.from("deflated words"))])),
      IEND,
    ]);
    expect(pngTextChunks(png)).toEqual([
      { chunk: "tEXt", keyword: "Comment", text: "plain words" },
      { chunk: "zTXt", keyword: "Software", text: "zipped words" },
      { chunk: "iTXt", keyword: "Title", text: "unicode words ✓" },
      { chunk: "iTXt", keyword: "Description", text: "deflated words" },
    ]);
  });

  it("refuses a file that is not a PNG, or one cut short", () => {
    expect(() => pngTextChunks(Buffer.from("GIF89a..."))).toThrow(/not a PNG/);
    expect(() => pngTextChunks(Buffer.concat([SIG, IHDR.subarray(0, 10)]))).toThrow(/cut short/);
  });
});

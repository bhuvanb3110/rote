// The text a PNG carries besides its pixels: its tEXt, zTXt and iTXt chunks (keyword + text). The proof screenshots'
// credential gate reads them (docs/history/plans/step-13c.md section 5, D72): Playwright writes none, which is checked, not
// assumed.
import { inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PngText {
  chunk: "tEXt" | "zTXt" | "iTXt";
  keyword: string;
  text: string;
}

/** Every text chunk of a PNG, in file order. Throws on a file that is not a PNG or is cut short. */
export function pngTextChunks(png: Buffer): PngText[] {
  if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG (bad signature)");
  const out: PngText[] = [];
  let at = 8;
  while (at + 8 <= png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const start = at + 8;
    const end = start + length;
    if (end + 4 > png.length) throw new Error(`PNG cut short in chunk ${type}`);
    const data = png.subarray(start, end);
    const nul = data.indexOf(0);
    if (type === "tEXt" && nul >= 0) {
      out.push({ chunk: "tEXt", keyword: data.toString("latin1", 0, nul), text: data.toString("latin1", nul + 1) });
    } else if (type === "zTXt" && nul >= 0) {
      out.push({ chunk: "zTXt", keyword: data.toString("latin1", 0, nul), text: inflateSync(data.subarray(nul + 2)).toString("latin1") });
    } else if (type === "iTXt" && nul >= 0) {
      const compressed = data[nul + 1] === 1;
      let p = nul + 3;
      const langEnd = data.indexOf(0, p);
      p = langEnd + 1;
      const transEnd = data.indexOf(0, p);
      const body = data.subarray(transEnd + 1);
      out.push({ chunk: "iTXt", keyword: data.toString("latin1", 0, nul), text: (compressed ? inflateSync(body) : body).toString("utf8") });
    }
    at = end + 4; // + CRC
    if (type === "IEND") break;
  }
  return out;
}

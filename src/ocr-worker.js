import { createWorker } from "tesseract.js";
import { linesToItems } from "./ocr";
import { GOOD_MATCH, cssName, matchFonts } from "./font-match";

// Everything tesseract needs is served from /tesseract/ (see vite.config.js),
// so OCR works offline, in the browser and in the Electron build.
const base = new URL("tesseract/", document.baseURI).href;
let worker;

// Reads a pdf.js page with no text layer. Returns { items, styles } like the
// pdf.js text content the rest of the app uses.
export async function ocrPage(page, pageNum) {
  worker ??= createWorker("eng", 1, {
    workerPath: `${base}worker.min.js`,
    corePath: `${base}tesseract-core-simd-lstm.wasm.js`,
    langPath: base.slice(0, -1),
    workerBlobURL: false,
    cacheMethod: "none",
  });
  const vp = page.getViewport({ scale: 2 }); // OCR reads small print better at 2x
  const canvas = document.createElement("canvas");
  canvas.width = vp.width;
  canvas.height = vp.height;
  await page.render({ canvas, viewport: vp }).promise;
  const { data } = await (await worker).recognize(canvas, {}, { blocks: true });
  const lines = data.blocks
    .flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
    .filter((l) => l.text.trim());
  const matches = await matchFonts(canvas, lines);
  const styles = Object.fromEntries(
    matches.map(({ font }) => [font.file, { fontFamily: `"${cssName(font)}"` }]),
  );
  return { items: linesToItems(lines, matches, vp, pageNum, GOOD_MATCH), styles };
}

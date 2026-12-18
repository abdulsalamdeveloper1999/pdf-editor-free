import { createWorker } from "tesseract.js";
import { linesToItems } from "./ocr";
import { GOOD_MATCH, cssName, matchFonts } from "./font-match";
import { hasImageMark } from "./unmark";

// Everything tesseract needs is served from /tesseract/ (see vite.config.js),
// so OCR works offline, in the browser and in the Electron build.
const base = new URL("tesseract/", document.baseURI).href;
let worker;

const MIN_CONFIDENCE = 60; // tesseract's 0-100 line confidence

// The page rendered at `rotation` and read: its lines and their mean confidence.
async function read(page, rotation) {
  const vp = page.getViewport({ scale: 2, rotation }); // OCR reads small print better at 2x
  const canvas = document.createElement("canvas");
  canvas.width = vp.width;
  canvas.height = vp.height;
  await page.render({ canvas, viewport: vp }).promise;
  const { data } = await (await worker).recognize(canvas, {}, { blocks: true });
  const lines = data.blocks
    .flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
    .filter((l) => l.text.trim());
  const score = lines.reduce((a, l) => a + l.confidence, 0) / (lines.length || 1);
  return { vp, canvas, lines, score };
}

// Reads a pdf.js page with no text layer. Returns { items, styles } like the
// pdf.js text content the rest of the app uses, and `marked`: whether the scan
// carries a baked-in watermark.
export async function ocrPage(page, pageNum) {
  worker ??= createWorker("eng", 1, {
    workerPath: `${base}worker.min.js`,
    corePath: `${base}tesseract-core-simd-lstm.wasm.js`,
    langPath: base.slice(0, -1),
    workerBlobURL: false,
    cacheMethod: "none",
  });
  let best = await read(page, page.rotate);
  // A poor read is usually sideways text: try the other three turns, keep the best.
  if (best.lines.length && best.score < MIN_CONFIDENCE)
    for (const turn of [90, 180, 270]) {
      const r = await read(page, (page.rotate + turn) % 360);
      if (r.score > best.score) best = r;
    }
  const { vp, canvas } = best;
  const lines = best.lines.filter((l) => l.confidence >= MIN_CONFIDENCE); // drop garbage
  // a watermark baked into the scan: offered for removal like a text one
  const marked = hasImageMark(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  const matches = await matchFonts(canvas, lines);
  const styles = Object.fromEntries(
    matches.map(({ font }) => [font.file, { fontFamily: `"${cssName(font)}"` }]),
  );
  return { items: linesToItems(lines, matches, vp, pageNum, GOOD_MATCH), styles, marked };
}

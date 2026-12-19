import { createWorker } from "tesseract.js";
import { linesToItems } from "./ocr";
import { GOOD_MATCH, cssName, matchFonts } from "./font-match";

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

// The reader holds about 75 MB: it stops once nothing has been read for a
// while (the next page starts it again, a second or so).
const IDLE_MS = 30000;
let idle;
let busy = 0; // pages being read now, by any caller
const stop = () => {
  const w = worker;
  worker = null;
  w?.then((x) => x.terminate()).catch(() => {});
};

// Reads a pdf.js page with no text layer. Returns { items, styles } like the
// pdf.js text content the rest of the app uses.
export async function ocrPage(page, pageNum) {
  clearTimeout(idle);
  busy++;
  try {
    return await readPage(page, pageNum);
  } finally {
    if (!--busy) idle = setTimeout(stop, IDLE_MS);
  }
}
async function readPage(page, pageNum) {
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
      const worse = r.score > best.score ? best : r;
      worse.canvas.width = worse.canvas.height = 0; // a page at 2x is 8 MB: freed now, not when collected
      if (r.score > best.score) best = r;
    }
  const { vp, canvas } = best;
  const lines = best.lines.filter((l) => l.confidence >= MIN_CONFIDENCE); // drop garbage
  // a watermark baked into the scan: offered for removal like a text one
  const matches = await matchFonts(canvas, lines);
  canvas.width = canvas.height = 0;
  const styles = Object.fromEntries(
    matches.map(({ font }) => [font.file, { fontFamily: `"${cssName(font)}"` }]),
  );
  return { items: linesToItems(lines, matches, vp, pageNum, GOOD_MATCH), styles };
}

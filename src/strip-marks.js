import { PDFDocument } from "pdf-lib";
import { applyMarks } from "./watermarks.js";
import { savePdf } from "./pdf.js";

// Page images (see applyMarks) need pdf.js to draw them, which only runs
// here, so they are cleaned here; the rest walk every page's content, seconds
// on a phone, so a worker does them and the screen keeps moving.
const needsPdfjs = (m) => m.image || m.spec?.kind === "raster";

// `bytes` with `marks` removed: { bytes, results } as for applyMarks.
export async function stripMarks(bytes, marks, getDocument) {
  const off = marks.filter((m) => !needsPdfjs(m));
  let done = { bytes, results: [] };
  if (off.length) {
    const worker = new Worker(new URL("./strip-worker.js", import.meta.url), { type: "module" });
    done = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      worker.onerror = (e) => reject(new Error(e.message || "the watermark worker failed"));
      // only what the removal reads: no cut boxes, ids or labels
      worker.postMessage({ bytes, marks: off.map(({ spec, pageIndex, x, y }) => ({ spec, pageIndex, x, y })) });
    }).finally(() => worker.terminate());
  }
  const on = marks.filter(needsPdfjs);
  let onResults = [];
  if (on.length) {
    const doc = await PDFDocument.load(done.bytes);
    onResults = await applyMarks(doc, on, getDocument);
    done = { ...done, bytes: await savePdf(doc) };
  }
  const [a, b] = [done.results[Symbol.iterator](), onResults[Symbol.iterator]()];
  return { bytes: done.bytes, results: marks.map((m) => (needsPdfjs(m) ? b : a).next().value) };
}

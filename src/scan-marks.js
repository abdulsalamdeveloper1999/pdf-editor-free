import { PDFDocument } from "pdf-lib";
import { rasterMarks, shapeMarks } from "./watermarks.js";

// analyseWatermarks for the app. Reading the pages' content takes seconds and
// a few hundred MB on a busy file, and the browser keeps that memory after:
// a worker does it and is closed, which hands the memory back. Marks painted
// into page images need pdf.js, so they are looked for here.
export async function scanMarks(bytes, { getDocument, onProgress }) {
  const worker = new Worker(new URL("./scan-worker.js", import.meta.url), { type: "module" });
  const found = await new Promise((ok, fail) => {
    worker.onmessage = ({ data }) => (data.progress ? onProgress?.(...data.progress) : data.error ? fail(new Error(data.error)) : ok(data));
    worker.onerror = (e) => fail(new Error(e.message || "the watermark scan failed"));
    worker.postMessage({ bytes }); // copied: the caller keeps its bytes
  }).finally(() => worker.terminate());
  const raster = await rasterMarks(await PDFDocument.load(bytes), getDocument, found.drawn);
  return shapeMarks([...found.items, ...raster], found.signed);
}

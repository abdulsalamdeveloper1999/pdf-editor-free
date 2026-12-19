import { PDFDocument } from "pdf-lib";
import { applyMarks } from "./watermarks.js";
import { savePdf } from "./pdf.js";

// See stripMarks: the watermarks that don't need pdf.js, off the main thread.
self.onmessage = async ({ data: { bytes, marks } }) => {
  try {
    const doc = await PDFDocument.load(bytes);
    const results = await applyMarks(doc, marks);
    const out = await savePdf(doc);
    self.postMessage({ bytes: out, results }, [out.buffer]);
  } catch (err) {
    self.postMessage({ error: err.message });
  }
};

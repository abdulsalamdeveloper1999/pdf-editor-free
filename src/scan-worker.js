import { PDFDocument } from "pdf-lib";
import { contentMarks, isSigned } from "./watermarks.js";

// See scanMarks: reading every page's content, in a worker that is closed after.
self.onmessage = async ({ data: { bytes } }) => {
  try {
    const doc = await PDFDocument.load(bytes);
    const { items, drawn } = await contentMarks(doc, { onProgress: (done, total) => self.postMessage({ progress: [done, total] }) });
    self.postMessage({ items, drawn, signed: isSigned(doc) });
  } catch (err) {
    self.postMessage({ error: err.message });
  }
};

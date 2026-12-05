import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, degrees } from "pdf-lib";
import { savePdf } from "./pdf.js";

// order: the pages to keep, in their new order, as [{ i, rot }] with i the
// page's index in `bytes` and rot extra clockwise turns in degrees. Pages left
// out are deleted, and savePdf drops their content from the file.
// ponytail: bookmarks/links to a deleted page are kept (they point nowhere).
export async function arrangePages(bytes, order) {
  const doc = await PDFDocument.load(bytes);
  const pages = doc.getPages();
  if (order.length === pages.length && order.every((o, k) => o.i === k && !o.rot)) return bytes;
  for (let k = pages.length - 1; k >= 0; k--) doc.removePage(k);
  for (const { i, rot } of order) {
    const p = pages[i];
    p.setRotation(degrees((p.getRotation().angle + rot) % 360));
    doc.addPage(p);
  }
  return savePdf(doc);
}

// `bytes` with every page of `more` added at the end. Form fields come along
// and stay fillable.
export async function appendPdf(bytes, more) {
  const doc = await PDFDocument.load(bytes);
  const src = await PDFDocument.load(more);
  const copied = await doc.copyPages(src, src.getPageIndices());
  copied.forEach((p) => doc.addPage(p));

  // copyPages brings the widgets but not the form that lists them
  const ctx = doc.context;
  const roots = new Set();
  for (const p of copied)
    for (const a of p.node.Annots()?.asArray() ?? []) {
      let ref = a;
      let d = ctx.lookup(ref, PDFDict);
      if (d.get(PDFName.of("Subtype"))?.toString() !== "/Widget") continue;
      while (d.get(PDFName.of("Parent")) instanceof PDFRef) {
        ref = d.get(PDFName.of("Parent"));
        d = ctx.lookup(ref, PDFDict);
      }
      if (d.get(PDFName.of("T"))) roots.add(ref);
    }
  if (roots.size) {
    const form = doc.getForm(); // creates the AcroForm if there is none
    const list = form.acroForm.dict.lookup(PDFName.of("Fields"), PDFArray);
    roots.forEach((r) => list.push(r));
  }
  return savePdf(doc);
}

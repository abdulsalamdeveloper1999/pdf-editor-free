import { PDFDocument } from "pdf-lib";
import { savePdf } from "./pdf.js";
import { redact } from "./redact.js";

// Draws copied regions onto pages. A clip is { bytes, pageIndex, box } where
// box = { left, bottom, right, top } in the source page's PDF units; a paste
// is { clip, pageIndex, x, y } with x/y the bottom-left on the target page.
// embedPage keeps the region as real PDF content (vector, text stays text).
export async function applyPastes(bytes, pastes) {
  if (!pastes.length) return bytes;
  const doc = await PDFDocument.load(bytes);
  const sources = new Map(); // clip -> loaded source doc, one load per clip
  for (const { clip, pageIndex, x, y } of pastes) {
    if (!sources.has(clip)) {
      // embedPage copies the whole source page and only clips it to the box,
      // so cut the rest out first: a hidden copy would survive a redaction.
      // ponytail: content redact() can't measure stays (hidden) in the copy.
      const src = await PDFDocument.load(clip.bytes);
      const { left, right, bottom, top } = clip.box;
      const far = 1e5;
      const outside = [
        { left: -far, right: left, bottom: -far, top: far },
        { left: right, right: far, bottom: -far, top: far },
        { left, right, bottom: -far, top: bottom },
        { left, right, bottom: top, top: far },
      ].map((b, i) => ({ ...b, id: i, pageIndex: clip.pageIndex }));
      await redact(src, outside, { cover: false });
      sources.set(clip, src);
    }
    const src = sources.get(clip).getPage(clip.pageIndex);
    const form = await doc.embedPage(src, clip.box);
    doc.getPage(pageIndex).drawPage(form, { x, y });
  }
  return savePdf(doc);
}

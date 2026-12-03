import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { savePdf } from "./pdf.js";
import { matchIndexes } from "./text.js";

// Scanned pages have no text to rewrite, so OCR finds the lines and an edit is
// written as a white box over the old line with the new text on top, in the
// bundled font that best matched the scan (see font-match.js).

// Tesseract lines and their font matches (pixels on a canvas rendered with
// `vp`) -> page items in PDF units, shaped like pdf.js text items.
export function linesToItems(lines, matches, vp, pageNum, goodMatch) {
  return lines.map((l, i) => {
      const m = matches[i];
      const { x0, y0, x1, y1 } = l.bbox;
      const [left, top] = vp.convertToPdfPoint(x0, y0);
      const [right, bottom] = vp.convertToPdfPoint(x1, y1);
      const [x, base] = vp.convertToPdfPoint(m.x, (l.baseline.y0 + l.baseline.y1) / 2);
      const size = m.size / vp.scale;
      return {
        id: `${pageNum}-ocr${i}`,
        page: pageNum,
        str: l.text.trim(),
        transform: [size, 0, 0, size, x, base],
        width: right - left,
        fontName: m.font.file,
        ocr: {
          left, bottom, right, top, x, base, size,
          font: m.font.file,
          family: m.font.family + (m.font.bold ? " Bold" : ""),
          approx: m.score < goodMatch,
        },
      };
    });
}

/**
 * edits: [{ id, pageIndex, to, ocr }] with `ocr` as built by linesToItems;
 * fontBytes(file) resolves to that font's TTF bytes.
 * Returns { bytes, failed: [id] }; failed lists text the font has no glyph for.
 */
export async function applyOcrEdits(bytes, edits, fontBytes) {
  if (!edits.length) return { bytes, failed: [] };
  const doc = await PDFDocument.load(bytes);
  doc.registerFontkit(fontkit);
  const fonts = new Map(); // file -> { font, glyphs }, one embed per font
  const failed = [];
  for (const { id, pageIndex, to, ocr } of edits) {
    if (!fonts.has(ocr.font)) {
      // whole font: pdf-lib's subsetter writes fonts pdf.js can't load
      const font = await doc.embedFont(await fontBytes(ocr.font));
      fonts.set(ocr.font, { font, glyphs: new Set(font.getCharacterSet()) });
    }
    const { font, glyphs } = fonts.get(ocr.font);
    if ([...to].some((ch) => ch.trim() && !glyphs.has(ch.codePointAt(0)))) {
      failed.push(id);
      continue;
    }
    const page = doc.getPage(pageIndex);
    const width = font.widthOfTextAtSize(to, ocr.size);
    page.drawRectangle({
      x: ocr.left - 1,
      y: ocr.bottom - 1,
      width: Math.max(ocr.right, ocr.x + width) - ocr.left + 2,
      height: ocr.top - ocr.bottom + 2,
      color: rgb(1, 1, 1),
    });
    page.drawText(to, { x: ocr.x, y: ocr.base, size: ocr.size, font, color: rgb(0, 0, 0) });
  }
  return { bytes: await savePdf(doc), failed };
}

// Boxes over each match of `find` in an OCR line, in PDF units. The scan has no
// glyph positions, so letters are placed in proportion along the line, with
// one letter's width of margin on each side.
export function ocrMatchBoxes(it, find, matchCase) {
  const { left, right, bottom, top } = it.ocr;
  const per = (right - left) / Math.max(it.str.length, 1);
  return matchIndexes(it.str, find, matchCase).map((i) => ({
    pageIndex: it.page - 1,
    left: Math.max(left, left + (i - 1) * per),
    right: Math.min(right, left + (i + find.length + 1) * per),
    bottom,
    top,
  }));
}

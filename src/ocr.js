import { PDFDocument, degrees, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { OPS } from "pdfjs-dist";
import { savePdf } from "./pdf.js";
import { matchIndexes } from "./text.js";

// Scanned pages have no text to rewrite, so OCR finds the lines and an edit is
// written as a white box over the old line with the new text on top, in the
// bundled font that best matched the scan (see font-match.js).

// Tesseract lines and their font matches (pixels on a canvas rendered with
// `vp`) -> page items in PDF units, shaped like pdf.js text items. On a page
// with /Rotate the lines run along `dir` (a unit vector in PDF units), not +x.
export function linesToItems(lines, matches, vp, pageNum, goodMatch) {
  const [ox, oy] = vp.convertToPdfPoint(0, 0);
  const [ux, uy] = vp.convertToPdfPoint(1, 0);
  const k = Math.hypot(ux - ox, uy - oy);
  const [dx, dy] = [(ux - ox) / k, (uy - oy) / k];
  return lines.map((l, i) => {
      const m = matches[i];
      const { x0, y0, x1, y1 } = l.bbox;
      const [ax, ay] = vp.convertToPdfPoint(x0, y0);
      const [bx, by] = vp.convertToPdfPoint(x1, y1);
      const [left, right, bottom, top] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
      const [x, base] = vp.convertToPdfPoint(m.x, (l.baseline.y0 + l.baseline.y1) / 2);
      const size = m.size / vp.scale;
      return {
        id: `${pageNum}-ocr${i}`,
        page: pageNum,
        str: l.text.trim(),
        transform: [size * dx, size * dy, 0 - size * dy, size * dx, x, base],
        width: (x1 - x0) / vp.scale,
        fontName: m.font.file,
        ocr: {
          left, bottom, right, top, x, base, size, dir: [dx, dy],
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
    // cover the old line and wherever the new one ends, along the line
    const [dx, dy] = ocr.dir ?? [1, 0];
    const [ex, ey] = [ocr.x + dx * width, ocr.base + dy * width];
    const [l, r] = [Math.min(ocr.left, ex), Math.max(ocr.right, ex)];
    const [b, t] = [Math.min(ocr.bottom, ey), Math.max(ocr.top, ey)];
    page.drawRectangle({ x: l - 1, y: b - 1, width: r - l + 2, height: t - b + 2, color: rgb(1, 1, 1) });
    page.drawText(to, {
      x: ocr.x, y: ocr.base, size: ocr.size, font, color: rgb(0, 0, 0),
      rotate: degrees((Math.atan2(dy, dx) * 180) / Math.PI),
    });
  }
  return { bytes: await savePdf(doc), failed };
}

// Boxes over each match of `find` in an OCR line, in PDF units. The scan has no
// glyph positions, so letters are placed in proportion along the line, with
// one letter's width of margin on each side.
export function ocrMatchBoxes(it, find, matchCase) {
  const { left, right, bottom, top, dir: [dx, dy] = [1, 0] } = it.ocr;
  const across = Math.abs(dx) >= Math.abs(dy); // the line runs along x
  const [lo, hi] = across ? [left, right] : [bottom, top];
  const sign = Math.sign(across ? dx : dy);
  const start = sign > 0 ? lo : hi;
  const per = (hi - lo) / Math.max(it.str.length, 1);
  return matchIndexes(it.str, find, matchCase).map((i) => {
    const a = start + sign * (i - 1) * per;
    const b = start + sign * (i + find.length + 1) * per;
    const [p, q] = [Math.max(lo, Math.min(a, b)), Math.min(hi, Math.max(a, b))];
    return { pageIndex: it.page - 1, ...(across ? { left: p, right: q, bottom, top } : { left, right, bottom: p, top: q }) };
  });
}

// What a pdf.js page paints: how much of it images cover, in PDF units², and
// whether any text is visible (render modes 3 and 7 draw nothing).
export async function ink(pdfPage) {
  const { fnArray, argsArray } = await pdfPage.getOperatorList();
  const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ];
  const images = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
  const shows = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
  const stack = [];
  let s = { ctm: [1, 0, 0, 1, 0, 0], mode: 0 };
  let area = 0;
  let text = false;
  fnArray.forEach((fn, i) => {
    const a = argsArray[i];
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) stack.push(s);
    if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) s = stack.pop() ?? s;
    if (fn === OPS.transform) s = { ...s, ctm: mul(s.ctm, a) };
    if (fn === OPS.paintFormXObjectBegin && a?.[0]) s = { ...s, ctm: mul(s.ctm, a[0]) };
    if (fn === OPS.setTextRenderingMode) s = { ...s, mode: a[0] };
    if (shows.has(fn) && s.mode !== 3 && s.mode !== 7) text = true;
    if (images.has(fn)) area += Math.abs(s.ctm[0] * s.ctm[3] - s.ctm[1] * s.ctm[2]); // unit square
  });
  return { area, text };
}

// A page is read with OCR when it has no visible text, or when images cover
// more than a third of it: a scan with a few real lines on top (a stamp, an
// earlier edit) still has text no extraction can see.
export async function needsOcr(pdfPage, items) {
  if (!items.length) return true;
  const [x0, y0, x1, y1] = pdfPage.view;
  return (await ink(pdfPage)).area > ((x1 - x0) * (y1 - y0)) / 3;
}

// The page's own text runs plus the OCR lines that don't sit on one of them
// (those are already editable as real text).
export function mergeOcr(items, ocrItems) {
  const boxes = items.map((it) => {
    const size = Math.hypot(it.transform[2], it.transform[3]);
    const [x, y] = [it.transform[4], it.transform[5]];
    return { left: x, right: x + it.width, bottom: y - 0.2 * size, top: y + 0.8 * size };
  });
  const over = (a, b) => a.left < b.right && b.left < a.right && a.bottom < b.top && b.bottom < a.top;
  return [...items, ...ocrItems.filter((o) => !boxes.some((b) => over(b, o.ocr)))];
}

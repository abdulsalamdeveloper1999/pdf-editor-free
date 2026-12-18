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
      const box = ({ x0, y0, x1, y1 }) => {
        const [p, q] = [vp.convertToPdfPoint(x0, y0), vp.convertToPdfPoint(x1, y1)];
        return { left: Math.min(p[0], q[0]), right: Math.max(p[0], q[0]), bottom: Math.min(p[1], q[1]), top: Math.max(p[1], q[1]) };
      };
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
          ...(l.words?.length && { words: l.words.map((w) => ({ text: w.text, ...box(w.bbox) })) }),
        },
      };
    });
}

/**
 * edits: [{ id, pageIndex, from, to, ocr }] with `ocr` as built by linesToItems;
 * fontBytes(file) resolves to that font's TTF bytes.
 * Returns { bytes, failed: [id] }; failed lists text the font has no glyph for.
 */
export async function applyOcrEdits(bytes, edits, fontBytes) {
  if (!edits.length) return { bytes, failed: [] };
  const doc = await PDFDocument.load(bytes);
  doc.registerFontkit(fontkit);
  const fonts = new Map(); // file -> { font, glyphs }, one embed per font
  const failed = [];
  for (const { id, pageIndex, from, to, ocr } of edits) {
    if (!fonts.has(ocr.font)) {
      // whole font: pdf-lib's subsetter writes fonts pdf.js can't load
      const font = await doc.embedFont(await fontBytes(ocr.font));
      fonts.set(ocr.font, { font, glyphs: new Set(font.getCharacterSet()) });
    }
    const { font, glyphs } = fonts.get(ocr.font);
    const page = doc.getPage(pageIndex);
    const [dx, dy] = ocr.dir ?? [1, 0];
    const part = changedWords(ocr, from, to);
    let { x, base, size, left, right, bottom, top } = ocr;
    let text = to;
    if (part) {
      // only the changed words are covered and redrawn: the rest of the line
      // keeps the scan's own pixels, so its font, bullets and background stay
      ({ left, right, bottom, top } = part.box);
      const along = [[left, bottom], [left, top], [right, bottom], [right, top]].map(([cx, cy]) => (cx - ocr.x) * dx + (cy - ocr.base) * dy);
      const [t0, t1] = [Math.min(...along), Math.max(...along)];
      [x, base] = [ocr.x + dx * t0, ocr.base + dy * t0];
      // sized to the old words' width: a word set bigger than its line stays bigger
      // ponytail: 0.6-1.8x of the line size guards a bad OCR box; widen if real scans need it
      const k = (t1 - t0) / font.widthOfTextAtSize(part.from, ocr.size);
      size = ocr.size * Math.min(1.8, Math.max(0.6, k || 1));
      text = part.to;
    }
    if ([...text].some((ch) => ch.trim() && !glyphs.has(ch.codePointAt(0)))) {
      failed.push(id);
      continue;
    }
    const width = font.widthOfTextAtSize(text, size);
    // cover the old text and wherever the new one ends, along the line
    const [ex, ey] = [x + dx * width, base + dy * width];
    const [l, r] = [Math.min(left, ex), Math.max(right, ex)];
    const [b, t] = [Math.min(bottom, ey), Math.max(top, ey)];
    // no box for a run taken out of the text layer: its background is intact
    if (left != null) page.drawRectangle({ x: l - 1, y: b - 1, width: r - l + 2, height: t - b + 2, color: rgb(1, 1, 1) });
    if (text) page.drawText(text, {
      x, y: base, size, font, color: rgb(0, 0, 0),
      rotate: degrees((Math.atan2(dy, dx) * 180) / Math.PI),
    });
  }
  return { bytes: await savePdf(doc), failed };
}

// The words of an OCR line that an edit from `from` to `to` changes, with the
// box they cover, or null when the whole line should be redrawn (no word boxes,
// OCR words that don't spell `from`, or words only added).
export function changedWords(ocr, from, to) {
  const a = from?.trim().split(/\s+/) ?? [];
  const b = to.trim() ? to.trim().split(/\s+/) : [];
  const w = ocr.words;
  if (!w || w.map((x) => x.text).join(" ") !== a.join(" ")) return null;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a.at(-1 - s) === b.at(-1 - s)) s++;
  if (p + s === a.length) return null; // ponytail: pure insertion redraws the line
  const hit = w.slice(p, a.length - s);
  return {
    from: a.slice(p, a.length - s).join(" "),
    to: b.slice(p, b.length - s).join(" "),
    box: {
      left: Math.min(...hit.map((h) => h.left)), right: Math.max(...hit.map((h) => h.right)),
      bottom: Math.min(...hit.map((h) => h.bottom)), top: Math.max(...hit.map((h) => h.top)),
    },
  };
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

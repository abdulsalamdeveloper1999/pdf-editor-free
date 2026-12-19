import { PDFDocument } from "pdf-lib";
import { applyEdits } from "./rewrite.js";
import fontkit from "@pdf-lib/fontkit";
import { applyOcrEdits, ink } from "./ocr.js";
import { FONTS } from "./fonts.js";

// Shared by the editor and the batch: how a page's text is read, and how an
// edit to one run is described to the rewrite engine.

// A pdf.js page -> { items, styles, left, right }, items being its non-blank
// text runs with ids `${num}-${i}`.
export async function readPage(page, num) {
  const [left, , right] = page.view;
  const { items, styles } = await page.getTextContent();
  // A searchable scan's text layer is invisible: editing it would change
  // nothing on screen, so such a page counts as having no text (OCR reads it).
  // ponytail: per page, a page mixing visible and invisible text keeps both.
  const shown = items.length && (await ink(page)).text;
  return {
    styles,
    left,
    right,
    items: (shown ? items : [])
      .map((it, i) => ({
        id: `${num}-${i}`,
        page: num,
        str: it.str,
        transform: it.transform,
        width: it.width,
        fontName: it.fontName,
      }))
      .filter((it) => it.str?.trim()),
  };
}

// The edit of run `it` on `page` (as from readPage) to `to`, with where the run
// sits, so the engine can keep a longer replacement inside the space it
// already occupies instead of running into the next column.
export function editFor(it, page, to) {
  const size = Math.hypot(it.transform[2], it.transform[3]) || 1;
  const y = it.transform[5];
  const x = it.transform[4];

  // Which edge does this run's column line up on? Numbers in a right-aligned
  // column share a right edge and nothing else, so a longer value has to
  // grow leftwards to stay in the column.
  let onLeft = 0;
  let onRight = 0;
  for (const o of page.items) {
    if (o === it) continue;
    if (Math.abs(o.transform[4] - x) <= 1) onLeft += 1;
    if (Math.abs(o.transform[4] + o.width - (x + it.width)) <= 1) onRight += 1;
  }

  const [a, b] = it.transform;
  const upright = a > 0 && Math.abs(b) < a * 0.01;
  const sameLine = page.items.filter(
    (o) => o !== it && Math.abs(o.transform[5] - y) <= size * 0.35,
  );
  return {
    id: it.id,
    pageIndex: it.page - 1,
    from: it.str,
    to,
    ocr: it.ocr,
    transform: it.transform,
    width: it.width,
    // the column rules below measure along x: rotated text just grows along
    // its own line instead of being squeezed against the wrong edge
    // ponytail: no fitting for rotated runs; measure along the run's direction if they crowd
    geom: !upright ? null : {
      x,
      size,
      rightAligned: onRight > onLeft,
      pageRight: page.right,
      leftLimit: sameLine
        .map((o) => o.transform[4] + o.width)
        .filter((r) => r <= x + 0.5)
        .reduce((a, b) => Math.max(a, b), page.left),
      neighbours: sameLine.map((o) => o.transform[4]).sort((a, b) => a - b),
    },
  };
}

// The bundled font that sets `text` closest to `width` points at `size`.
// ponytail: width only, so a serif and a sans of the same width tie; read the file's font name if they get mixed up
const parsed = new Map(); // file -> fontkit font
const closest = new Map(); // "text|width|size" -> font: every rebuild asks again for the same runs
async function closestFont(text, width, size, fontBytes) {
  const key = `${text}|${width}|${size}`;
  if (!closest.has(key)) closest.set(key, await closestFontNow(text, width, size, fontBytes));
  return closest.get(key);
}
async function closestFontNow(text, width, size, fontBytes) {
  let best = null;
  let gap = Infinity;
  for (const f of FONTS) {
    if (!parsed.has(f.file)) parsed.set(f.file, fontkit.create(new Uint8Array(await fontBytes(f.file))));
    const k = parsed.get(f.file);
    const d = Math.abs((k.layout(text).advanceWidth / k.unitsPerEm) * size - width);
    if (d < gap) [best, gap] = [f, d];
  }
  return best;
}

// Writes a list of editFor() edits into `bytes`: runs in the file's own text
// are rewritten in place, OCR lines (scanned pages) are drawn over in their
// matched font. A run whose font lacks a typed letter (a subset with no J)
// leaves the text layer and is drawn in the closest bundled font instead.
// fontBytes(file) is needed for OCR edits and that fallback.
// Returns { bytes, failed: [id], placed, redrawn: { id: family } }.
export async function writeEdits(bytes, list, fontBytes) {
  const text = list.filter((e) => !e.ocr);
  const r = await applyEdits(await PDFDocument.load(bytes.slice()), text);
  const lack = fontBytes ? text.filter((e) => r.failed.includes(e.id) && e.transform) : [];
  const cut = lack.length
    ? await applyEdits(await PDFDocument.load(r.bytes), lack.map((e) => ({ ...e, to: "", geom: null })))
    : { bytes: r.bytes, failed: [] };
  const redraw = [];
  for (const e of lack.filter((e) => !cut.failed.includes(e.id))) {
    const [a, b, c, d, x, base] = e.transform;
    const n = Math.hypot(a, b) || 1;
    const size = Math.hypot(c, d) || 1;
    const f = await closestFont(e.from, e.width, size, fontBytes);
    redraw.push({ id: e.id, pageIndex: e.pageIndex, from: null, to: e.to, ocr: { font: f.file, family: f.family + (f.bold ? " Bold" : ""), x, base, size, dir: [a / n, b / n] } });
  }
  const o = await applyOcrEdits(cut.bytes, [...list.filter((e) => e.ocr), ...redraw], fontBytes);
  const redrawn = Object.fromEntries(redraw.filter((e) => !o.failed.includes(e.id)).map((e) => [e.id, e.ocr.family]));
  return { bytes: o.bytes, failed: [...r.failed.filter((id) => !(id in redrawn)), ...o.failed], placed: r.placed, redrawn };
}

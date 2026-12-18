import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFOptionList,
  PDFRadioGroup,
  PDFString,
  PDFTextField,
  degrees,
  rgb,
} from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { savePdf } from "./pdf.js";

// Things the user puts on a page, written into the PDF. Coordinates are PDF
// units in the page's own (unrotated) space. Each add is one of:
//   text      { x, y, size, color, text, rot }   x/y = baseline start
//   image     { x, y, w, h, bytes, rot }          x/y = image's own bottom-left
//   highlight { left, bottom, right, top }
//   comment   { x, y, text }                      x/y = top-left of the note icon
// with id and pageIndex. rot is the view rotation (degrees clockwise) the page
// had when it was added, so the content reads upright where it was placed.
// fields maps form field names to values (string, or boolean for checkboxes).
export const TEXT_FONT = "DejaVuSans.ttf"; // covers far more scripts than Helvetica
export const NOTE = 20; // comment icon size
const HIGHLIGHT = [1, 0.85, 0.2];

const hex = (c) => rgb(...[1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255));

// Corners of an image add, in page space: bottom-left, bottom-right, top-right, top-left.
export function corners({ x, y, w, h, rot = 0 }) {
  const a = (rot * Math.PI) / 180; // drawn turned back by the view turn, so it reads upright
  const [c, s] = [Math.cos(a), Math.sin(a)];
  return [
    [x, y],
    [x + w * c, y + w * s],
    [x + w * c - h * s, y + w * s + h * c],
    [x - h * s, y + h * c],
  ];
}

// An image moved fully onto the page box `view` ([x0, y0, x1, y1]): shrunk
// about its centre if it is bigger, then slid in from whichever edge it is over.
export function onPage(a, [x0, y0, x1, y1]) {
  const box = (b) => {
    const c = corners(b);
    const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  let [l, b, r, t] = box(a);
  const k = Math.min(1, (x1 - x0) / (r - l), (y1 - y0) / (t - b));
  let { x, y, w, h } = a;
  if (k < 1) {
    const [cx, cy] = [(l + r) / 2, (b + t) / 2];
    [x, y, w, h] = [cx + (x - cx) * k, cy + (y - cy) * k, w * k, h * k];
    [l, b, r, t] = box({ ...a, x, y, w, h });
  }
  const shift = (lo, hi, min, max) => (lo < min ? min - lo : hi > max ? max - hi : 0);
  return { x: x + shift(l, r, x0, x1), y: y + shift(b, t, y0, y1), w, h };
}

export async function applyAdditions(bytes, adds, fields, fontBytes) {
  if (!adds.length && !Object.keys(fields).length) return { bytes, failed: [] };
  const doc = await PDFDocument.load(bytes);
  doc.registerFontkit(fontkit);
  let font;
  const sans = async () => (font ??= await doc.embedFont(await fontBytes(TEXT_FONT), { subset: true }));
  const images = new Map(); // bytes -> embedded image, one embed per picture
  const failed = [];
  const ctx = doc.context;

  for (const a of adds) {
    const page = doc.getPage(a.pageIndex);
    if (a.kind === "text" && a.text.trim()) {
      // the font has no glyph for some character: it would print as a box
      // ponytail: one Unicode font; add a CJK font if those scripts are needed
      const has = new Set((await sans()).getCharacterSet());
      if (![...a.text].every((ch) => /\s/.test(ch) || has.has(ch.codePointAt(0)))) {
        failed.push(a.id);
        continue;
      }
      page.drawText(a.text, {
        x: a.x, y: a.y, size: a.size, font: await sans(), color: hex(a.color), rotate: degrees(a.rot ?? 0),
      });
    } else if (a.kind === "image") {
      if (!images.has(a.bytes)) {
        const png = a.bytes[0] === 0x89;
        images.set(a.bytes, await (png ? doc.embedPng(a.bytes) : doc.embedJpg(a.bytes)));
      }
      page.drawImage(images.get(a.bytes), { x: a.x, y: a.y, width: a.w, height: a.h, rotate: degrees(a.rot ?? 0) });
    } else if (a.kind === "highlight" || a.kind === "comment") {
      page.node.addAnnot(ctx.register(annot(doc, a)));
    }
  }

  if (Object.keys(fields).length) fill(doc, fields, await sans());
  return { bytes: await savePdf(doc), failed };
}

// A standard annotation, with its own appearance so every reader (and our
// canvas) draws it the same way.
function annot(doc, a) {
  const ctx = doc.context;
  const box =
    a.kind === "highlight"
      ? [a.left, a.bottom, a.right, a.top]
      : [a.x, a.y - NOTE, a.x + NOTE, a.y];
  const [w, h] = [box[2] - box[0], box[3] - box[1]];
  const ops =
    a.kind === "highlight"
      ? `/G gs ${HIGHLIGHT.join(" ")} rg 0 0 ${w} ${h} re f`
      : // a folded yellow note
        `1 0.84 0.25 rg 0.55 0.42 0 RG 1 w 1 1 ${w - 2} ${h - 2} re B 0.55 0.42 0 RG 5 ${h - 7} m ${w - 5} ${h - 7} l 5 ${h - 11} m ${w - 5} ${h - 11} l 5 ${h - 15} m ${w - 8} ${h - 15} l S`;
  const ap = ctx.stream(ops, {
    Type: "XObject",
    Subtype: "Form",
    BBox: [0, 0, w, h],
    Resources: a.kind === "highlight" ? { ExtGState: { G: { BM: "Multiply" } } } : {},
  });
  const dict = {
    Type: "Annot",
    Subtype: a.kind === "highlight" ? "Highlight" : "Text",
    Rect: box,
    F: 4, // print
    AP: { N: ctx.register(ap) },
    NM: PDFString.of(a.id),
  };
  if (a.kind === "highlight") {
    dict.C = HIGHLIGHT;
    dict.QuadPoints = [box[0], box[3], box[2], box[3], box[0], box[1], box[2], box[1]];
  } else {
    dict.C = [1, 0.84, 0.25];
    dict.Name = "Comment";
    dict.Contents = PDFHexString.fromText(a.text); // UTF-16: any script
  }
  return ctx.obj(dict);
}

// Writes values into the form; fields stay fillable. Appearances are redrawn in
// a Unicode font, since Helvetica can't show most non-Latin values.
function fill(doc, fields, font) {
  const form = doc.getForm();
  for (const [name, value] of Object.entries(fields)) {
    const f = form.getFieldMaybe(name);
    if (f instanceof PDFTextField) f.setText(value || undefined);
    else if (f instanceof PDFCheckBox) value ? f.check() : f.uncheck();
    else if (f instanceof PDFRadioGroup) value ? f.select(value) : f.clear();
    else if (f instanceof PDFDropdown || f instanceof PDFOptionList) value ? f.select(value) : f.clear();
  }
  form.updateFieldAppearances(font);
}

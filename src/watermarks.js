// Watermark analysis: one pass over every page's content (text, shapes,
// pictures, forms, annotations, marked content), then the page-sized pictures
// are checked pixel by pixel. Each watermark found is classified (text,
// vector, image, flattened into a picture, an annotation, or tagged as one by
// the PDF tool), scored, outlined, and given a `spec` that removeDetection
// takes, so the edit is made on the objects themselves: nothing else on the
// page is redrawn or rasterised.

import { PDFArray, PDFDict, PDFName } from "pdf-lib";
import {
  annotRect,
  annotSig,
  cleanImageMarks,
  cutEverywhere,
  eachStream,
  imageKey,
  isNote,
  pagePictures,
  removeAnnotsLike,
  removePicture,
  removeTagged,
  removeTextStyle,
  removeWatermark,
  seeThrough,
  renderImage,
  slanted,
} from "./redact.js";
import { cleanPixels } from "./clean-pixels.js";

// shown from this score; below it, too likely to be the document's own content
export const MIN_CONFIDENCE = 0.5;
// words that mark a document's status or authenticity, not decoration
const STATUS_WORDS = /\b(void|original|certified|certificate|specimen|authentic|genuine|secure|security|copy|duplicate|official|approved|paid)\b/i;
const STATUS_STAMPS = /approved|final|completed|notapproved|void|confidential|certified/i;
// fine-line backgrounds (guilloche): many thin stroked curves
const FINE_LINE = { paths: 30, width: 0.6 };

const clamp = (v) => Math.max(0, Math.min(0.99, v));
const area = (b) => Math.max(0, b.right - b.left) * Math.max(0, b.top - b.bottom);
const union = (a, b) => (a ? { left: Math.min(a.left, b.left), bottom: Math.min(a.bottom, b.bottom), right: Math.max(a.right, b.right), top: Math.max(a.top, b.top) } : { ...b });
const hash = (bytes) => {
  let h = 2166136261;
  for (const b of bytes) h = Math.imul(h ^ b, 16777619);
  return `${bytes.length}:${h >>> 0}`;
};
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[xs.length >> 1] : 0);
const pause = () => new Promise((ok) => setTimeout(ok, 0)); // let the page paint between pages

/** Whether the file carries a digital signature or certification. */
export function isSigned(doc) {
  const cat = doc.catalog;
  if (cat.lookup(PDFName.of("Perms")) instanceof PDFDict) return true;
  const form = cat.lookup(PDFName.of("AcroForm"));
  const fields = form instanceof PDFDict ? form.lookup(PDFName.of("Fields")) : null;
  const seen = new Set();
  const signed = (ref) => {
    const f = doc.context.lookup(ref);
    if (!(f instanceof PDFDict) || seen.has(f)) return false;
    seen.add(f);
    if (f.get(PDFName.of("FT"))?.toString() === "/Sig" && f.get(PDFName.of("V"))) return true;
    const kids = f.lookup(PDFName.of("Kids"));
    return kids instanceof PDFArray && kids.asArray().some(signed);
  };
  return fields instanceof PDFArray && fields.asArray().some(signed);
}

/**
 * Finds the watermarks in `doc` (pdf-lib). getDocument is pdf.js's, for the
 * pixel check of page-sized pictures; without it that check is skipped.
 * onProgress(done, total) reports pages. Returns { signed, items }, items
 * sorted by confidence: { id, kind, label, confidence, pages, regions
 * (pageIndex -> [{ left, bottom, right, top }]), caution, unreliable, oneByOne
 * (left out of Remove all), spec }.
 */
export async function analyseWatermarks(doc, { getDocument, onProgress } = {}) {
  const { items, drawn } = await contentMarks(doc, { onProgress });
  if (getDocument) items.push(...(await rasterMarks(doc, getDocument, drawn)));
  return shapeMarks(items, isSigned(doc));
}

// What analyseWatermarks finds in the pages' content (everything but marks
// painted into page images), unshaped; `drawn[key][page]` is where each
// picture is first drawn on a page (plain data, so it leaves a worker).
export async function contentMarks(doc, { onProgress } = {}) {
  const pages = doc.getPages();
  const fontCache = new Map();
  const keys = new Map(); // picture -> imageKey, worked out once
  const keyOf = (xo) => keys.get(xo) ?? keys.set(xo, imageKey(xo)).get(xo);
  const texts = new Map(); // style key -> { style, faint, runs: [{ page, text, box }] }
  const bodySizes = [];
  const pictures = new Map(); // image key -> { pages, boxes, ca, see, share, centred, w, h }
  const shapes = new Map(); // shape run hash -> { bytes, pages, boxes, ... }
  const tagged = { pages: new Set(), regions: {} };
  let marked = false; // content a PDF tool tagged as a watermark, seen by the walk below
  const addRegion = (regions, i, b) => (regions[i] ??= []).push(b);

  for (const [i, page] of pages.entries()) {
    const { width: pw, height: ph } = page.getMediaBox();
    const centre = (b) => Math.abs((b.left + b.right) / 2 - pw / 2) < pw / 6 && Math.abs((b.bottom + b.top) / 2 - ph / 2) < ph / 6;
    let run = null; // the text run being read: glyphs of one show operator share a style object
    const endRun = () => {
      if (!run?.text.trim()) return (run = null);
      const s = run.style;
      const key = `${s.font}|${s.size.toFixed(1)}|${Math.round(s.angle)}|${s.faint}`;
      if (!texts.has(key)) texts.set(key, { style: s, runs: [] });
      texts.get(key).runs.push({ page: i, text: run.text.trim(), box: run.box });
      run = null;
    };
    const streams = new Map(); // stream bytes -> its shapes, in order
    eachStream(page, fontCache, {
      drop: () => false,
      every: true,
      dropMarked: true, // flags content a PDF tool tagged as a watermark; nothing is written
      onMarked: () => (marked = true),
      onGlyph(c, b, style, wm) {
        if (wm) {
          tagged.pages.add(i);
          return addRegion(tagged.regions, i, b);
        }
        if (run?.style !== style) {
          endRun();
          run = { style, text: "", box: null };
        }
        run.text += c;
        if (!/\s/.test(c)) run.box = union(run.box, b);
        if (!slanted(style.angle) && !style.faint) bodySizes.push(style.size);
      },
      onImage(xo, a, ca, wm) {
        if (wm) {
          tagged.pages.add(i);
          return addRegion(tagged.regions, i, a);
        }
        const k = keyOf(xo);
        const d = xo.dict;
        if (!pictures.has(k)) pictures.set(k, { solid: { pages: new Set(), regions: {}, share: 0, centred: false }, faint: { pages: new Set(), regions: {}, share: 0, centred: false }, ca: 1, see: false, xo });
        const p = pictures.get(k);
        // kept apart: if any are faint, removePicture leaves the solid ones
        const draws = ca < 1 ? p.faint : p.solid;
        draws.pages.add(i);
        addRegion(draws.regions, i, a);
        p.ca = Math.min(p.ca, ca);
        p.see ||= seeThrough(d);
        draws.share = Math.max(draws.share, area(a) / (pw * ph));
        draws.centred ||= centre(a);
      },
      onPath(p, bytes) {
        if (p.wm) {
          tagged.pages.add(i);
          return addRegion(tagged.regions, i, p.box);
        }
        if (!streams.has(bytes)) streams.set(bytes, []);
        streams.get(bytes).push(p);
      },
    });
    endRun();

    // shapes drawn back to back in one colour and opacity: one figure
    for (const [bytes, list] of streams) {
      for (let a = 0; a < list.length; ) {
        let z = a;
        while (z + 1 < list.length && !list[z + 1].rect && !list[a].rect && list[z + 1].key === list[a].key && list[z + 1].seq - list[z].seq === 1) z++;
        const run = list.slice(a, z + 1);
        a = z + 1;
        const first = run[0];
        const faint = first.ca < 1 || first.lum >= 0.55 || first.pattern;
        if (!faint || !run.some((q) => q.curvy || q.pattern)) continue;
        const needle = bytes.subarray(first.start, run.at(-1).end);
        const h = hash(needle);
        if (!shapes.has(h)) shapes.set(h, { bytes: needle, pages: new Set(), regions: {}, first, count: run.length, share: 0, fine: 0 });
        const s = shapes.get(h);
        const box = run.reduce((u, q) => union(u, q.box), null);
        s.pages.add(i);
        addRegion(s.regions, i, box);
        s.share = Math.max(s.share, area(box) / (pw * ph));
        s.fine = Math.max(s.fine, run.filter((q) => q.stroke && q.lw < FINE_LINE.width).length);
      }
    }
    onProgress?.(i + 1, pages.length);
    await pause();
  }

  const items = [];
  const many = (set) => set.size >= 2 || pages.length === 1;
  const body = median(bodySizes) || 11;

  // tagged by the tool that made the file: certain
  const watermarkAnnot = (p) => {
    const a = p.node.lookup(PDFName.of("Annots"));
    return a instanceof PDFArray && a.asArray().some((r) => doc.context.lookup(r)?.get?.(PDFName.of("Subtype"))?.toString() === "/Watermark");
  };
  if (marked || pages.some(watermarkAnnot)) {
    for (const [i, p] of pages.entries()) {
      const annots = p.node.lookup(PDFName.of("Annots"));
      if (annots instanceof PDFArray)
        for (const r of annots.asArray()) {
          const a = doc.context.lookup(r);
          if (a instanceof PDFDict && a.get(PDFName.of("Subtype"))?.toString() === "/Watermark") {
            tagged.pages.add(i);
            const [x0, y0, x1, y1] = annotRect(a);
            addRegion(tagged.regions, i, { left: Math.min(x0, x1), bottom: Math.min(y0, y1), right: Math.max(x0, x1), top: Math.max(y0, y1) });
          }
        }
    }
    items.push({ kind: "tagged", label: "Marked as a watermark by the app that made this PDF", confidence: 0.99, pages: tagged.pages, regions: tagged.regions, spec: { kind: "tagged" } });
  }

  for (const { style, runs } of texts.values()) {
    const diagonal = slanted(style.angle);
    const big = style.size >= 1.6 * body;
    if (!diagonal && !(style.faint && big)) continue;
    const pageSet = new Set(runs.map((r) => r.page));
    const words = new Map();
    for (const r of runs) words.set(r.text, (words.get(r.text) ?? 0) + 1);
    const [text, times] = [...words].sort((a, b) => b[1] - a[1])[0];
    // the same words again and again; chart labels at an angle all differ
    const repeated = many(new Set(runs.filter((r) => r.text === text).map((r) => r.page))) || times >= 3;
    if (!style.faint && !repeated) continue;
    const confidence = clamp(0.3 + (diagonal ? 0.25 : 0) + (style.faint ? 0.2 : 0) + (repeated ? 0.15 : 0) + (style.size >= 2 * body ? 0.1 : 0));
    const regions = {};
    for (const r of runs) if (r.box) addRegion(regions, r.page, r.box);
    const micro = style.size < 4 && runs.length >= 3;
    items.push({
      kind: "text",
      label: `“${text.length > 40 ? `${text.slice(0, 40)}…` : text}”${diagonal ? ", diagonal" : ", faint"}`,
      confidence,
      pages: pageSet,
      regions,
      caution: STATUS_WORDS.test(text)
        ? "This text looks like a status or authenticity mark, not decoration."
        : micro
          ? "Tiny repeated text is often a security feature."
          : null,
      spec: { kind: "text", style: { font: style.font, size: style.size, angle: style.angle }, level: !diagonal },
    });
  }

  for (const [key, pic] of pictures) {
    const p = { ...pic, ...(pic.faint.pages.size ? pic.faint : pic.solid) };
    // a page-sized opaque picture is the page itself (a scan or background): its pixels are checked below
    if (p.share > 0.8 && !p.see && p.ca >= 1) continue;
    const confidence = clamp(0.15 + (p.ca < 1 ? 0.35 : 0) + (p.see && p.share > 0.15 ? 0.25 : 0) + (many(p.pages) ? 0.2 : 0) + (p.share > 0.1 ? 0.1 : 0) + (p.centred ? 0.1 : 0));
    const d = p.xo.dict;
    const size = `${d.lookup(PDFName.of("Width"))?.asNumber?.() ?? "?"}×${d.lookup(PDFName.of("Height"))?.asNumber?.() ?? "?"} px`;
    items.push({ kind: "image", label: `Picture${p.ca < 1 || p.see ? ", see-through" : ""}, ${size}`, confidence, pages: p.pages, regions: p.regions, spec: { kind: "image", key } });
  }

  for (const s of shapes.values()) {
    const f = s.first;
    const confidence = clamp(0.3 + (f.ca < 1 ? 0.2 : 0) + (f.lum >= 0.55 ? 0.1 : 0) + (f.pattern ? 0.1 : 0) + (many(s.pages) ? 0.2 : 0) + (s.share > 0.08 ? 0.1 : 0) + (s.count >= 3 ? 0.05 : 0));
    items.push({
      kind: "vector",
      label: `Vector ${f.pattern ? "pattern fill" : s.count > 1 ? `shapes (${s.count})` : "shape"}${f.ca < 1 ? ", see-through" : ", light"}`,
      confidence,
      pages: s.pages,
      regions: s.regions,
      caution: s.fine >= FINE_LINE.paths ? "A fine-line pattern like this is often a security background." : null,
      oneByOne: f.ca >= 1, // a solid light shape is often the letterhead logo
      spec: { kind: "bytes", bytes: s.bytes },
    });
  }

  const notes = new Map();
  for (const [i, p] of pages.entries()) {
    const annots = p.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    const { width: pw, height: ph } = p.getMediaBox();
    for (const r of annots.asArray()) {
      const a = doc.context.lookup(r);
      if (!isNote(a)) continue;
      const sig = annotSig(a);
      const [x0, y0, x1, y1] = annotRect(a);
      const box = { left: Math.min(x0, x1), bottom: Math.min(y0, y1), right: Math.max(x0, x1), top: Math.max(y0, y1) };
      if (!notes.has(sig)) notes.set(sig, { pages: new Set(), regions: {}, share: 0, name: a.get(PDFName.of("Name"))?.toString() ?? "", stamp: sig.startsWith("/Stamp") });
      const n = notes.get(sig);
      n.pages.add(i);
      addRegion(n.regions, i, box);
      n.share = Math.max(n.share, area(box) / (pw * ph));
    }
  }
  for (const [sig, n] of notes) {
    items.push({
      kind: "annotation",
      label: `${n.stamp ? "Stamp" : "Text box"}${n.name ? ` “${n.name.slice(1)}”` : ""} laid over the page`,
      confidence: clamp(0.45 + (many(n.pages) ? 0.3 : 0) + (n.share > 0.1 ? 0.1 : 0) + (n.stamp ? 0.05 : 0)),
      pages: n.pages,
      regions: n.regions,
      caution: STATUS_STAMPS.test(n.name) ? "An approval or status stamp can be part of what makes the document valid." : null,
      spec: { kind: "annot", sig },
    });
  }

  const drawn = {};
  for (const [k, p] of pictures)
    for (const regions of [p.solid.regions, p.faint.regions])
      for (const [i, list] of Object.entries(regions)) (drawn[k] ??= {})[i] ??= list[0];
  return { items, drawn };
}

// The finds ranked, the unsure dropped, each given an id.
export function shapeMarks(items, signed) {
  return {
    signed,
    items: items
      .filter((it) => it.confidence >= MIN_CONFIDENCE)
      .sort((a, b) => b.confidence - a.confidence)
      .map((it, n) => ({ caution: null, unreliable: null, ...it, id: `w${n}`, pages: [...it.pages].sort((a, b) => a - b) })),
  };
}

// The check is made on a copy of at most this many pixels: plenty to find a
// mark, quick on a phone. Removal works on the full picture.
const CHECK_PIXELS = 2e6;
const BILEVEL = ["/JBIG2Decode", "/CCITTFaxDecode"];

// Page-sized pictures with a mark painted into their pixels.
// `drawn`: contentMarks' picture boxes, if at hand
export async function rasterMarks(doc, getDocument, drawn) {
  const found = new Map(); // image key -> item
  for (const i of doc.getPages().keys()) {
    for (const [, xo, W, H] of pagePictures(doc, i)) {
      const key = imageKey(xo);
      if (found.has(key)) {
        found.get(key)?.pages.add(i);
        continue;
      }
      found.set(key, null);
      const d = xo.dict;
      const f = d.lookup(PDFName.of("Filter"));
      const filters = f instanceof PDFArray ? f.asArray().map(String) : f ? [String(f)] : [];
      // black and white: the mark and the text are the same black
      if (d.lookup(PDFName.of("BitsPerComponent"))?.asNumber?.() === 1 || filters.some((x) => BILEVEL.includes(x))) continue;
      let rgba;
      const scale = Math.min(1, Math.sqrt(CHECK_PIXELS / (W * H)));
      try {
        rgba = await renderImage(doc.context, xo, W, H, getDocument, scale);
      } catch {
        continue; // a picture pdf.js can't draw: nothing to check, nothing to clean
      }
      const [w, h] = [Math.max(1, Math.round(W * scale)), Math.max(1, Math.round(H * scale))];
      const before = rgba.slice();
      const changed = await cleanPixels(rgba, w, h);
      if (!changed) continue;
      const share = changed / (w * h);
      found.set(key, {
        kind: "flattened",
        label: "Painted into the page image",
        confidence: clamp(0.6 + (share > 0.01 ? 0.15 : 0) + (share > 0.03 ? 0.1 : 0)),
        pages: new Set([i]),
        tiles: changedTiles(before, rgba, w, h),
        key,
        unreliable: share > 0.35 ? "The mark covers most of the page image, so it can't be separated from the content cleanly." : null,
      });
    }
    await pause();
  }
  const items = [];
  for (const it of found.values()) {
    if (!it) continue;
    // outline the changed areas where the picture is drawn on each page
    const regions = {};
    for (const i of it.pages) {
      const draw = drawn?.[it.key]?.[i] ?? pictureBox(doc, i, it.key);
      if (draw) for (const t of it.tiles) regions[i] = [...(regions[i] ?? []), { left: draw.left + t.x0 * (draw.right - draw.left), right: draw.left + t.x1 * (draw.right - draw.left), top: draw.top - t.y0 * (draw.top - draw.bottom), bottom: draw.top - t.y1 * (draw.top - draw.bottom) }];
    }
    items.push({ kind: it.kind, label: it.label, confidence: it.confidence, pages: it.pages, regions, unreliable: it.unreliable, spec: { kind: "raster", key: it.key, pages: [...it.pages] } });
  }
  return items;
}

// Where picture `key` is drawn on page i (its bounding box), or null.
function pictureBox(doc, i, key) {
  let box = null;
  eachStream(doc.getPages()[i], new Map(), { drop: () => false, onImage: (xo, a) => !box && imageKey(xo) === key && (box = a) });
  return box;
}

// The changed parts of a picture, as runs of 1/24-wide tiles in 0..1 picture
// space (top down), for outlining.
function changedTiles(before, after, w, h) {
  const N = 24;
  const hit = (tx, ty) => {
    for (let y = Math.floor((ty * h) / N); y < Math.floor(((ty + 1) * h) / N); y++)
      for (let x = Math.floor((tx * w) / N); x < Math.floor(((tx + 1) * w) / N); x++) {
        const i = (y * w + x) * 4;
        if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2]) return true;
      }
    return false;
  };
  const out = [];
  for (let ty = 0; ty < N; ty++)
    for (let tx = 0; tx < N; ) {
      if (!hit(tx, ty)) {
        tx++;
        continue;
      }
      const t0 = tx;
      while (tx < N && hit(tx, ty)) tx++;
      out.push({ x0: t0 / N, x1: tx / N, y0: ty / N, y1: (ty + 1) / N });
    }
  return out;
}

/**
 * Removes one detection (its `spec`) from `doc` in place. `cut` gets the
 * boxes of removed letters, for wipedBy(). Returns how many objects went (0:
 * nothing matched, e.g. the content was already edited away).
 */
export async function removeDetection(doc, spec, { getDocument, cut = null } = {}) {
  switch (spec.kind) {
    case "tagged":
      return removeTagged(doc, new Map(), false, cut);
    case "text":
      return removeTextStyle(doc, spec.style, spec.level, cut);
    case "image":
      return removePicture(doc, spec.key);
    case "bytes":
      return cutEverywhere(doc, new Map(), spec.bytes);
    case "annot":
      return removeAnnotsLike(doc, spec.sig);
    case "raster": {
      if (!getDocument) throw new Error("cleaning a page image needs pdf.js");
      let n = 0;
      for (const i of spec.pages) n += await cleanImageMarks(doc, i, { getDocument, only: new Set([spec.key]) });
      return n;
    }
    default:
      throw new Error(`unknown watermark kind ${spec.kind}`);
  }
}

// A watermark is one the scan found ({ spec }), a tap on text or a picture
// ({ pageIndex, x, y }), or a tap on a page image ({ pageIndex, image, at }).
// Removes `marks` from `doc` in place; results[i] = { n, cut } for marks[i].
export async function applyMarks(doc, marks, getDocument) {
  const results = [];
  for (const m of marks) {
    const cut = [];
    const n = m.spec
      ? await removeDetection(doc, m.spec, { getDocument, cut })
      : m.image
        ? await cleanImageMarks(doc, m.pageIndex, { getDocument, at: m.at })
        : removeWatermark(doc, m.pageIndex, m.x, m.y, cut);
    results.push({ n, cut });
  }
  return results;
}

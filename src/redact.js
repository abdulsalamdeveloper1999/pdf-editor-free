// True redaction: whatever lies under a redaction box is taken out of the file,
// not covered. Glyphs are cut out of the text operators (their advance is kept
// as a TJ gap, so the rest of the line stays put), image pixels are blackened
// in the image data itself, inline images and annotations in the box are
// deleted, and a black box is drawn on top. savePdf then drops the old objects.
//
// Anything we cannot take out exactly fails its box instead of saving a file
// that only looks redacted.
//
// ponytail: vector paths and shadings under a box stay in the file (hidden by
// the black box), and so do marked-content /ActualText inside page streams
// and text or images painted through a tiling pattern (rare: patterns are
// usually decoration).
// Text stored outside pages (bookmarks, metadata...) is scrubbed by
// scrubStrings when the redaction is by search text.
import { cleanPixels } from "./clean-pixels.js";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFObjectCopier,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFHexString,
  PDFString,
  decodePDFRawStream,
  rgb,
} from "pdf-lib";
import {
  buildMap,
  fontDict,
  skipInlineImage,
  strBytes,
  toHex,
  tokenize,
  widthLookup,
} from "./rewrite.js";
import { countMatches, replaceMatches } from "./text.js";

/* ---------- matrices: [a b c d e f], points are row vectors ---------- */

const ID = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
const inv = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return null;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
};
// bounding box of rectangle [x0,y0,x1,y1] after transform m
const mapRect = (m, x0, y0, x1, y1) => {
  const xs = [];
  const ys = [];
  for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
    xs.push(x * m[0] + y * m[2] + m[4]);
    ys.push(x * m[1] + y * m[3] + m[5]);
  }
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    bottom: Math.min(...ys),
    top: Math.max(...ys),
  };
};
const meets = (a, b) =>
  a.left < b.right && b.left < a.right && a.bottom < b.top && b.bottom < a.top;

/* ---------- fonts: advance width per character code ---------- */

function metricsOf(dict) {
  const sub = dict.get(PDFName.of("Subtype"))?.toString();
  if (sub === "/Type3") return null; // glyph space is the font's own matrix
  const twoByte = sub === "/Type0";
  // only Identity-H keeps codes at two bytes and the advance horizontal
  if (twoByte && dict.get(PDFName.of("Encoding"))?.toString() !== "/Identity-H")
    return null;
  const width = widthLookup(dict, twoByte);
  if (!width) return null;
  let map = null;
  try {
    map = buildMap(dict); // only needed for the standard 14 (width by glyph name)
  } catch {
    map = null;
  }
  return {
    twoByte,
    char: (code) => map?.char(code),
    width: (code) => {
      const w = width(code, map?.char(code) ?? "");
      return Number.isFinite(w) ? w : null;
    },
  };
}

/* ---------- one content stream ---------- */

// Returns { bytes (null if unchanged), failed: Set(box id) }. Form XObjects and
// images it draws are queued on `todo` with the boxes in their own space.
// onGlyph(char, box, style), if given, sees every glyph it can place, in user
// space of the stream (ctm0 maps that to the page). style describes the text
// run it is in; drop(style) -> true cuts that whole run, and queues every form.
const DRAWS = new Set(["Tj", "TJ", "'", '"', "Do", "ID", "sh", "S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);

// Whether a dictionary marks a watermark the way PDF tools write one: an
// artifact of subtype Watermark, a layer (OCG) named like one, a membership
// dict (OCMD) of such layers, or Acrobat's "Add Watermark" form.
function watermarkDict(d, depth = 0) {
  if (!(d instanceof PDFDict) || depth > 3) return false;
  const name = (k) => d.get(PDFName.of(k))?.toString();
  if (name("Subtype") === "/Watermark") return true;
  const label = d.lookup(PDFName.of("Name"));
  if (name("Type") === "/OCG" && (label instanceof PDFString || label instanceof PDFHexString) && /watermark/i.test(label.decodeText())) return true;
  const ocgs = d.lookup(PDFName.of("OCGs"));
  if (ocgs instanceof PDFArray) return ocgs.asArray().some((r) => watermarkDict(d.context.lookup(r), depth + 1));
  return watermarkDict(ocgs, depth + 1);
}
function watermarkObject(dict) {
  if (watermarkDict(dict.lookup(PDFName.of("OC")))) return true;
  const piece = dict.lookup(PDFName.of("PieceInfo"));
  const compound = piece instanceof PDFDict && piece.lookup(PDFName.of("ADBE_CompoundType"));
  return compound instanceof PDFDict && compound.get(PDFName.of("Private"))?.toString() === "/Watermark";
}
// a BDC's operands: its tag, then an inline dict or a name in /Properties
function markedWatermark(operands, resources) {
  const rest = operands.slice(1);
  if (rest[0]?.t === "<<") return rest.some((o, k) => o.v === "Subtype" && rest[k + 1]?.v === "Watermark");
  if (rest[0]?.t !== "name") return false;
  const props = resources?.lookupMaybe?.(PDFName.of("Properties"), PDFDict);
  return watermarkDict(props?.lookup(PDFName.of(rest[0].v)));
}

function walk(bytes, resources, boxes, todo, fontCache, opts = {}) {
  const { ctm0 = ID, onGlyph, drop, onImage, onInline, dropImage, onPath, dropMarked, onMarked, extraCuts, inWm = false } = opts;
  const toks = tokenize(bytes);
  const cuts = extraCuts?.(bytes) ?? []; // { start, end, src }
  const marks = []; // open BMC/BDC spans: { start, wm }
  let path = null; // the path being built: { start, pts, curvy, clip }
  let seq = 0; // things drawn so far, so shapes drawn back to back can be told
  const failed = new Set();
  const fail = (hits) => hits.forEach((b) => failed.add(b.id));

  let gs = { ctm: ctm0, font: null, size: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, fill: "0 g", lum: 0, ca: 1, lw: 1 };
  const stack = [];
  let tm = ID;
  let tlm = ID;
  let lost = false; // a run with unknown widths left the text position unknown
  let operands = [];
  const arrays = [];
  let inlineStart = -1;

  const metrics = (name) => {
    const dict = fontDict(resources, name);
    if (!dict) return null;
    if (!fontCache.has(dict)) fontCache.set(dict, metricsOf(dict));
    return fontCache.get(dict);
  };
  const td = (x, y) => {
    tlm = mul([1, 0, 0, 1, x, y], tlm);
    tm = tlm;
    lost = false;
  };
  // text space rect -> user space box
  const textBox = (x0, y0, x1, y1) =>
    mapRect(mul(tm, gs.ctm), x0, y0, x1, y1);
  const hitsOf = (box) => boxes.filter((b) => meets(b, box));
  // descender to ascender; a full em would reach into the next line at
  // ordinary leading, and a search box would cut it
  const glyphBox = (w) =>
    textBox(0, gs.rise - 0.2 * gs.size, w, gs.rise + 0.8 * gs.size);

  const show = (tok, kind, elems, start, lead) => {
    const m = metrics(gs.font);
    const step = m?.twoByte ? 2 : 1;
    const style = (onGlyph || drop) && { ...styleOf(fontDict(resources, gs.font), gs.size, mul(tm, gs.ctm)), faint: gs.lum >= 0.55 || gs.ca < 1 };
    const all = !!(drop && m && style && drop(style));
    const out = []; // strings (byte arrays) and numbers, the new TJ array
    let changed = false;
    const push = (x) => {
      const last = out[out.length - 1];
      if (typeof x === "number" && typeof last === "number")
        out[out.length - 1] = last + x;
      else out.push(x);
    };
    for (const el of elems) {
      if (el.num !== undefined) {
        push(el.num);
        tm = mul([1, 0, 0, 1, (-el.num / 1000) * gs.size * gs.th, 0], tm);
        continue;
      }
      if (!m || lost) {
        // can't place these glyphs: any box on this line might cover them
        const hits = hitsOf(textBox(-1e5, gs.rise - 0.25 * gs.size, 1e5, gs.rise + gs.size));
        if (hits.length) fail(hits);
        lost = true;
        push(el.bytes);
        continue;
      }
      let run = [];
      for (let i = 0; i + step <= el.bytes.length; i += step) {
        const code = step === 2 ? (el.bytes[i] << 8) | el.bytes[i + 1] : el.bytes[i];
        const w = m.width(code);
        const space = step === 1 && code === 32 ? gs.tw : 0;
        if (w == null) {
          const hits = hitsOf(textBox(-1e5, gs.rise - 0.25 * gs.size, 1e5, gs.rise + gs.size));
          if (hits.length) fail(hits);
          lost = true;
          run.push(...el.bytes.subarray(i, i + step));
          continue;
        }
        const ink = (w / 1000) * gs.size * gs.th;
        const adv = ((w / 1000) * gs.size + gs.tc + space) * gs.th;
        // a zero-width glyph (an accent) still draws ink around its origin
        const reach = Math.abs(ink) < 0.05 * gs.size ? 0.3 * gs.size * gs.th : ink;
        if (onGlyph && !lost && gs.size) onGlyph(m.char(code) ?? "\uFFFD", glyphBox(ink), style, inWm || marks.some((o) => o.wm));
        if (all || (!lost && gs.size && hitsOf(glyphBox(reach)).length)) {
          if (run.length) push(Uint8Array.from(run));
          run = [];
          push((-adv / gs.th / gs.size) * 1000); // same advance, no glyph
          changed = true;
        } else run.push(...el.bytes.subarray(i, i + step));
        if (!lost) tm = mul([1, 0, 0, 1, adv, 0], tm);
      }
      if (run.length) push(Uint8Array.from(run));
    }
    if (!changed) return;
    const arr = out
      .map((x) => (typeof x === "number" ? String(+x.toFixed(3)) : toHex(x)))
      .join(" ");
    const pre =
      kind === '"' ? `${lead[0]} Tw ${lead[1]} Tc T* ` : kind === "'" ? "T* " : "";
    cuts.push({ start, end: tok.e, src: `${pre}[${arr}] TJ` });
  };

  for (const tk of toks) {
    if (tk.t === "[") {
      arrays.push({ prev: operands, s: tk.s });
      operands = [];
      continue;
    }
    if (tk.t === "]") {
      const items = operands;
      const open = arrays.pop();
      operands = open?.prev ?? [];
      operands.push({ t: "arr", items, s: open?.s ?? tk.s });
      continue;
    }
    if (tk.t !== "op") {
      operands.push(tk);
      continue;
    }
    const n = (k) => operands[operands.length - k]?.v ?? 0;
    if (DRAWS.has(tk.v)) seq++;
    switch (tk.v) {
      case "g":
      case "rg":
      case "k":
      case "sc":
      case "scn": {
        const v = operands.filter((o) => o.t === "num").map((o) => o.v);
        const pat = operands.find((o) => o.t === "name")?.v;
        gs.fill = `${v.join(" ")}${pat ? ` /${pat}` : ""} ${tk.v}`;
        gs.pattern = !!pat;
        gs.lum = v.length === 1 ? v[0] : v.length === 3 ? 0.3 * v[0] + 0.59 * v[1] + 0.11 * v[2] : v.length === 4 ? (1 - v[3]) * (1 - (0.3 * v[0] + 0.59 * v[1] + 0.11 * v[2])) : 0;
        break;
      }
      case "w":
        gs.lw = n(1);
        break;
      case "cs":
        [gs.fill, gs.lum, gs.pattern] = [`${operands[0]?.v} cs`, 0, false];
        break;
      case "gs": {
        const eg = resources?.lookupMaybe?.(PDFName.of("ExtGState"), PDFDict)?.lookupMaybe(PDFName.of(operands[0]?.v ?? ""), PDFDict);
        const ca = eg?.lookupMaybe(PDFName.of("ca"), PDFNumber)?.asNumber();
        if (ca != null) gs.ca = ca;
        break;
      }
      case "m":
      case "l":
      case "c":
      case "v":
      case "y":
      case "re": {
        path ??= { start: operands[0]?.s ?? tk.s, pts: [], curvy: false, clip: false, rect: true };
        if (tk.v !== "re") path.rect = false;
        const v = operands.map((o) => o.v ?? 0);
        const pts = tk.v === "re" ? [[v[0], v[1]], [v[0] + v[2], v[1] + v[3]]] : v.reduce((a, x, k) => (k % 2 ? a : [...a, [x, v[k + 1]]]), []);
        const at = pts.map(([x, y]) => [x * gs.ctm[0] + y * gs.ctm[2] + gs.ctm[4], x * gs.ctm[1] + y * gs.ctm[3] + gs.ctm[5]]);
        const last = path.pts.at(-1);
        if ("cvy".includes(tk.v) || (tk.v === "l" && last && Math.abs(at[0][0] - last[0]) > 0.5 && Math.abs(at[0][1] - last[1]) > 0.5)) path.curvy = true;
        path.pts.push(...at);
        break;
      }
      case "W":
      case "W*":
        if (path) path.clip = true;
        break;
      case "S":
      case "s":
      case "f":
      case "F":
      case "f*":
      case "B":
      case "B*":
      case "b":
      case "b*":
      case "n":
        if (path && tk.v !== "n" && !path.clip && path.pts.length) {
          const xs = path.pts.map((q) => q[0]);
          const ys = path.pts.map((q) => q[1]);
          const box = { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys) };
          onPath?.({ start: path.start, end: tk.e, box, curvy: path.curvy, rect: path.rect, key: `${gs.fill}|${gs.ca}`, lum: gs.lum, ca: gs.ca, pattern: !!gs.pattern, seq, stroke: "SsBb".includes(tk.v[0]), lw: Math.abs(gs.lw * Math.hypot(gs.ctm[0], gs.ctm[1])), wm: inWm || marks.some((o) => o.wm) }, bytes);
        }
        path = null;
        break;
      case "BMC":
      case "BDC":
        marks.push({ start: operands[0]?.s ?? tk.s, wm: !!dropMarked && tk.v === "BDC" && markedWatermark(operands, resources) });
        break;
      case "EMC": {
        const m = marks.pop();
        if (m?.wm && !marks.some((o) => o.wm)) {
          cuts.push({ start: m.start, end: tk.e, src: "" });
          onMarked?.();
        }
        break;
      }
      case "q":
        stack.push(gs);
        gs = { ...gs };
        break;
      case "Q":
        gs = stack.pop() ?? gs;
        break;
      case "cm":
        gs.ctm = mul([n(6), n(5), n(4), n(3), n(2), n(1)], gs.ctm);
        break;
      case "BT":
        tm = tlm = ID;
        lost = false;
        break;
      case "Tf":
        gs.font = operands[operands.length - 2]?.v ?? gs.font;
        gs.size = n(1);
        break;
      case "Tc":
        gs.tc = n(1);
        break;
      case "Tw":
        gs.tw = n(1);
        break;
      case "Tz":
        gs.th = n(1) / 100;
        break;
      case "TL":
        gs.tl = n(1);
        break;
      case "Ts":
        gs.rise = n(1);
        break;
      case "Td":
        td(n(2), n(1));
        break;
      case "TD":
        gs.tl = -n(1);
        td(n(2), n(1));
        break;
      case "Tm":
        tm = tlm = [n(6), n(5), n(4), n(3), n(2), n(1)];
        lost = false;
        break;
      case "T*":
        td(0, -gs.tl);
        break;
      case "Tj":
      case "'":
      case '"':
      case "TJ": {
        const last = operands[operands.length - 1];
        let lead = null;
        if (tk.v === '"') {
          lead = [n(3), n(2)];
          gs.tw = lead[0];
          gs.tc = lead[1];
        }
        if (tk.v !== "Tj" && tk.v !== "TJ") td(0, -gs.tl);
        const toElem = (x) =>
          x.t === "str" ? { bytes: strBytes(bytes, x) } : { num: x.v ?? 0 };
        const elems =
          last?.t === "arr" ? last.items.map(toElem) : last?.t === "str" ? [toElem(last)] : [];
        const start = tk.v === '"' ? operands[operands.length - 3]?.s : last?.s;
        if (start != null) show(tk, tk.v, elems, start, lead);
        break;
      }
      case "Do": {
        const name = operands[operands.length - 1]?.v;
        const xobjs = resources?.lookupMaybe?.(PDFName.of("XObject"), PDFDict);
        const ref = name && xobjs?.get(PDFName.of(name));
        const xo = ref instanceof PDFRef ? xobjs.context.lookup(ref) : null;
        if (!(xo instanceof PDFRawStream)) break;
        const sub = xo.dict.get(PDFName.of("Subtype"))?.toString();
        const wmForm = dropMarked && watermarkObject(xo.dict);
        if (wmForm) {
          cuts.push({ start: operands[operands.length - 1].s, end: tk.e, src: "" });
          onMarked?.();
          if (sub !== "/Form" || !onGlyph) break; // walked on only to list its letters
        }
        let ctm = gs.ctm;
        let area = mapRect(ctm, 0, 0, 1, 1);
        if (sub === "/Form") {
          const mx = xo.dict.lookupMaybe(PDFName.of("Matrix"), PDFArray);
          if (mx) ctm = mul(mx.asArray().map((v) => v.asNumber?.() ?? 0), ctm);
          const bb = xo.dict.lookupMaybe(PDFName.of("BBox"), PDFArray);
          const [x0, y0, x1, y1] = bb ? bb.asArray().map((v) => v.asNumber?.() ?? 0) : [-1e5, -1e5, 1e5, 1e5];
          area = mapRect(ctm, x0, y0, x1, y1);
        } else if (sub !== "/Image") break;
        else {
          onImage?.(xo, area, gs.ca, inWm || marks.some((o) => o.wm));
          if (dropImage?.(xo, gs.ca)) {
            cuts.push({ start: operands[operands.length - 1].s, end: tk.e, src: "" });
            break;
          }
        }
        const hits = drop && sub === "/Form" ? [{ id: "drop", left: 0, bottom: 0, right: 0, top: 0 }] : hitsOf(area);
        const back = inv(ctm);
        if (!hits.length || !back) break;
        // the boxes in the XObject's own space
        const local = hits.map((b) => ({ ...mapRect(back, b.left, b.bottom, b.right, b.top), id: b.id }));
        todo.add(ref, xo, sub, local, xo.dict.lookupMaybe(PDFName.of("Resources"), PDFDict) ?? resources, ctm, wmForm || inWm || marks.some((o) => o.wm));
        break;
      }
      case "BI":
        inlineStart = tk.s;
        break;
      case "ID": {
        const end = skipInlineImage(bytes, tk.e);
        if (inlineStart >= 0) onInline?.({ start: inlineStart, end }, mapRect(gs.ctm, 0, 0, 1, 1), bytes, inWm || marks.some((o) => o.wm));
        if (inlineStart >= 0 && hitsOf(mapRect(gs.ctm, 0, 0, 1, 1)).length)
          cuts.push({ start: inlineStart, end, src: "" }); // the whole image goes
        inlineStart = -1;
        break;
      }
      default:
    }
    operands = [];
  }

  if (!cuts.length) return { bytes: null, failed };
  cuts.sort((a, b) => a.start - b.start);
  const parts = [];
  let at = 0;
  for (const c of cuts) {
    if (c.start < at) continue; // inside a span already cut (a watermark's marked content)
    parts.push(bytes.subarray(at, c.start), Uint8Array.from(c.src, (ch) => ch.charCodeAt(0)));
    at = c.end;
  }
  parts.push(bytes.subarray(at));
  const out = new Uint8Array(parts.reduce((k, p) => k + p.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return { bytes: out, failed };
}

// What a text run looks like on the page: its font, size and angle there.
function styleOf(dict, size, m) {
  const scale = Math.hypot(m[0], m[1]);
  return {
    font: dict?.get(PDFName.of("BaseFont"))?.toString() ?? "",
    size: Math.abs(size) * scale,
    angle: (Math.atan2(m[1], m[0]) * 180) / Math.PI,
  };
}
// neither level nor upright: how watermarks are drawn, and body text isn't
export const slanted = (angle) => {
  const off = ((angle % 90) + 90) % 90;
  return off >= 1 && off <= 89;
};
export const sameStyle = (a, b) =>
  a.font === b.font &&
  Math.abs(a.size - b.size) <= Math.max(a.size, b.size) * 0.03 &&
  Math.abs(((a.angle - b.angle + 540) % 360) - 180) < 1;

/* ---------- images ---------- */

// Colour components per sample, for the colour spaces an image can use.
function components(ctx, cs, mask) {
  if (mask) return 1;
  const name = cs instanceof PDFArray ? cs.lookup(0)?.toString() : cs?.toString();
  const n = { "/DeviceGray": 1, "/CalGray": 1, "/Indexed": 1, "/Separation": 1, "/DeviceRGB": 3, "/CalRGB": 3, "/Lab": 3, "/DeviceCMYK": 4 }[name];
  if (n) return n;
  if (name === "/ICCBased") return ctx.lookup(cs.get(1))?.dict?.lookupMaybe(PDFName.of("N"), PDFNumber)?.asNumber();
  if (name === "/DeviceN") return cs.lookup(1, PDFArray)?.size();
  return undefined;
}

// Undoes PNG predictors (Predictor >= 10) row by row; TIFF (2) returns null.
function unpredict(data, parms, W) {
  const pred = parms?.lookupMaybe(PDFName.of("Predictor"), PDFNumber)?.asNumber() ?? 1;
  if (pred === 1) return data;
  if (pred < 10) return null;
  const get = (k, d) => parms.lookupMaybe(PDFName.of(k), PDFNumber)?.asNumber() ?? d;
  const bpp = Math.max(1, Math.ceil((get("Colors", 1) * get("BitsPerComponent", 8)) / 8));
  const row = Math.ceil((get("Columns", W) * get("Colors", 1) * get("BitsPerComponent", 8)) / 8);
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)];
    const src = y * (row + 1) + 1;
    for (let i = 0; i < row; i++) {
      const a = i >= bpp ? out[y * row + i - bpp] : 0;
      const b = y ? out[(y - 1) * row + i] : 0;
      const c = y && i >= bpp ? out[(y - 1) * row + i - bpp] : 0;
      let v = data[src + i];
      if (type === 1) v += a;
      else if (type === 2) v += b;
      else if (type === 3) v += (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * row + i] = v & 0xff;
    }
  }
  return out;
}

const PLAIN = ["/FlateDecode", "/ASCII85Decode", "/ASCIIHexDecode", "/LZWDecode", "/RunLengthDecode"];

// Wipes `rects` (unit-square boxes, y up) out of the image's own samples.
// The samples are set to zero, whatever colour that is: the information is
// gone, and the black box drawn over the page is what shows.
// Returns a replacement stream, or null if this kind of image isn't supported.
async function redactImage(ctx, xo, rects, { jpeg, getDocument }) {
  const d = xo.dict;
  const W = d.lookupMaybe(PDFName.of("Width"), PDFNumber)?.asNumber();
  const H = d.lookupMaybe(PDFName.of("Height"), PDFNumber)?.asNumber();
  if (!W || !H) return null;
  const px = rects
    .map((r) => ({
      x0: Math.max(0, Math.floor(r.left * W)),
      x1: Math.min(W, Math.ceil(r.right * W)),
      y0: Math.max(0, Math.floor((1 - r.top) * H)),
      y1: Math.min(H, Math.ceil((1 - r.bottom) * H)),
    }))
    .filter((r) => r.x1 > r.x0 && r.y1 > r.y0);
  if (!px.length) return xo;

  const keep = {};
  for (const [k, v] of d.entries()) {
    const key = k.toString().slice(1);
    if (!["Length", "Filter", "DecodeParms"].includes(key)) keep[key] = v;
  }
  const f = d.get(PDFName.of("Filter"));
  const filters = !f ? [] : f instanceof PDFArray ? f.asArray().map(String) : [String(f)];

  const viaPdfjs = () => (getDocument ? rasterImage(ctx, xo, W, H, px, keep, getDocument) : null);
  if (filters.at(-1) === "/DCTDecode") {
    if (!jpeg || filters.length > 1 || d.get(PDFName.of("Decode"))) return viaPdfjs();
    const out = await jpeg(xo.getContents(), W, H, px);
    // the browser decodes to RGB, whatever the JPEG held
    return ctx.stream(out, { ...keep, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" });
  }
  // JPX, JBIG2, CCITT: only pdf.js can decode those
  if (filters.some((x) => !PLAIN.includes(x))) return viaPdfjs();

  const mask = d.get(PDFName.of("ImageMask"))?.toString() === "true";
  const bpc = mask ? 1 : d.lookupMaybe(PDFName.of("BitsPerComponent"), PDFNumber)?.asNumber();
  const comps = components(ctx, d.lookup(PDFName.of("ColorSpace")), mask);
  if (!comps || ![1, 2, 4, 8, 16].includes(bpc)) return null;

  const parms = d.lookup(PDFName.of("DecodeParms"));
  const last = parms instanceof PDFArray ? ctx.lookup(parms.asArray().at(-1)) : parms;
  const data = unpredict(decodePDFRawStream(xo).decode().slice(), last instanceof PDFDict ? last : null, W);
  const bits = comps * bpc; // per pixel
  const row = Math.ceil((W * bits) / 8);
  if (!data) return viaPdfjs(); // TIFF predictor
  if (data.length < row * H) return null;
  for (const r of px)
    for (let y = r.y0; y < r.y1; y++)
      for (let b = r.x0 * bits; b < r.x1 * bits; b++)
        data[y * row + (b >> 3)] &= ~(0x80 >> (b & 7));
  return ctx.flateStream(data, keep);
}

// Any image pdf.js can show: render it alone, one pixel per sample, black out
// the rects, and store the pixels plainly (1-bit if it was 1-bit, else RGB).
// SMask and stencil Mask are left out of the render and kept on the result.
// ponytail: a colour photo comes back as Flate RGB, bigger than its JPX was.
async function rasterImage(ctx, xo, W, H, px, keep, getDocument) {
  const d = xo.dict;
  if (d.lookup(PDFName.of("Mask")) instanceof PDFArray) return null; // colour-key mask: tied to the old samples
  const mask = d.get(PDFName.of("ImageMask"))?.toString() === "true";
  const oneBit = mask || d.lookupMaybe(PDFName.of("BitsPerComponent"), PDFNumber)?.asNumber() === 1;

  const rgba = await renderImage(ctx, xo, W, H, getDocument);
  for (const r of px)
    for (let y = r.y0; y < r.y1; y++) rgba.fill(0, (y * W + r.x0) * 4, (y * W + r.x1) * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  const out = { ...keep };
  for (const k of ["Decode", "ColorSpace", "BitsPerComponent"]) delete out[k];
  if (oneBit) {
    const row = Math.ceil(W / 8);
    const bits = new Uint8Array(row * H); // 0 = black (and painted, for a mask)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (rgba[i] + rgba[i + 1] + rgba[i + 2] >= 384) bits[y * row + (x >> 3)] |= 0x80 >> (x & 7);
      }
    if (!mask) Object.assign(out, { ColorSpace: "DeviceGray" });
    return ctx.flateStream(bits, { ...out, BitsPerComponent: 1 });
  }
  return ctx.flateStream(rgbOf(rgba), { ...out, ColorSpace: "DeviceRGB", BitsPerComponent: 8 });
}

const rgbOf = (rgba) => {
  const rgb = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) [rgb[i], rgb[i + 1], rgb[i + 2]] = [rgba[j], rgba[j + 1], rgba[j + 2]];
  return rgb;
};

// An image XObject alone, one pixel per sample, as RGBA on white (its SMask
// and stencil Mask left out).
export async function renderImage(ctx, xo, W, H, getDocument, scale = 1) {
  const mini = await PDFDocument.create();
  const copy = PDFObjectCopier.for(ctx, mini.context).copy(xo);
  copy.dict.delete(PDFName.of("SMask"));
  copy.dict.delete(PDFName.of("Mask"));
  const page = mini.addPage([W, H]);
  page.node.setXObject(PDFName.of("I"), mini.context.register(copy));
  const src = `q ${W} 0 0 ${H} 0 0 cm /I Do Q`;
  page.node.set(PDFName.of("Contents"), mini.context.register(mini.context.stream(src)));

  const task = getDocument({ data: await mini.save({ useObjectStreams: false }) });
  try {
    const pdf = await task.promise;
    const pg = await pdf.getPage(1);
    const [w, h] = [Math.max(1, Math.round(W * scale)), Math.max(1, Math.round(H * scale))];
    const { canvas, context } = pdf.canvasFactory.create(w, h);
    await pg.render({ canvasContext: context, canvas, viewport: pg.getViewport({ scale: w / W }), background: "white" }).promise;
    const px = context.getImageData(0, 0, w, h).data;
    canvas.width = canvas.height = 0; // up to 8 MB, freed now rather than when collected
    return px;
  } finally {
    await task.destroy();
  }
}

// Does picture `d` (an image dict) show through anywhere? A stencil or colour
// key Mask does; an SMask only if it is not 255 everywhere (some scanners
// write an all-opaque one, and then the picture is a plain scan).
const seen = new WeakMap(); // image dict -> answer: a picture is drawn many times
export function seeThrough(d) {
  if (!seen.has(d)) seen.set(d, seeThroughNow(d));
  return seen.get(d);
}
function seeThroughNow(d) {
  if (d.has(PDFName.of("Mask"))) return true;
  const sm = d.lookup(PDFName.of("SMask"));
  if (!sm) return false;
  if (!(sm instanceof PDFRawStream) || sm.dict.lookup(PDFName.of("BitsPerComponent"))?.asNumber?.() !== 8) return true;
  try {
    return !decodePDFRawStream(sm).decode().every((v) => v === 255);
  } catch {
    return true;
  }
}

// The page-sized pictures drawn on page `pageIndex` (scans, full-page
// backgrounds), with their refs: [ref, xo, W, H]. Stencil masks, pictures with
// an SMask or Mask (see-through) and pictures under 500x500 px (logos, stamps)
// are left out.
export function pagePictures(doc, pageIndex) {
  const ctx = doc.context;
  const page = doc.getPages()[pageIndex];
  const images = new Map();
  const seen = new Set();
  const visit = (res) => {
    const xobjs = res?.lookupMaybe?.(PDFName.of("XObject"), PDFDict);
    if (!xobjs || seen.has(xobjs)) return;
    seen.add(xobjs);
    for (const [, ref] of xobjs.entries()) {
      const xo = ref instanceof PDFRef ? ctx.lookup(ref) : null;
      if (!(xo instanceof PDFRawStream)) continue;
      const sub = xo.dict.get(PDFName.of("Subtype"))?.toString();
      if (sub === "/Image") images.set(ref.toString(), [ref, xo]);
      // a picture already cleaned (see patchedPicture) isn't a page picture any more
      else if (sub === "/Form" && !xo.dict.has(CLEANED)) visit(xo.dict.lookupMaybe(PDFName.of("Resources"), PDFDict));
    }
  };
  if (page) visit(page.node.Resources());
  const out = [];
  for (const [ref, xo] of images.values()) {
    const d = xo.dict;
    const W = d.lookupMaybe(PDFName.of("Width"), PDFNumber)?.asNumber();
    const H = d.lookupMaybe(PDFName.of("Height"), PDFNumber)?.asNumber();
    // ponytail: 500x500 px is "page sized"; lower it if small scans get missed
    // see-through pictures (seals, logos) aren't scans: their pixels under the mask are junk
    if (!W || !H || W * H < 250000 || d.get(PDFName.of("ImageMask"))?.toString() === "true" || seeThrough(d)) continue;
    out.push([ref, xo, W, H]);
  }
  return out;
}

// Filters whose pixels are already approximate: re-encoding them would add a
// second round of artefacts, so cleaned areas are laid over them instead.
const LOSSY = ["/DCTDecode", "/JPXDecode"];
const filtersOf = (d) => {
  const f = d.lookup(PDFName.of("Filter"));
  return f instanceof PDFArray ? f.asArray().map(String) : f ? [String(f)] : [];
};

/**
 * Paints a watermark baked into page `pageIndex`'s page-sized pictures out of
 * their pixels (see unmark.js): a scan, or a full-page background. Same pixel
 * size always. A losslessly stored picture is stored losslessly again (grey
 * stays grey); a JPEG one is kept byte for byte, and lossless patches of the
 * cleaned areas are drawn over it, so nothing is compressed twice. `only`
 * (image keys, see imageKey) limits it to those pictures. Changes `doc` in
 * place; returns how many pictures were cleaned.
 */
export async function cleanImageMarks(doc, pageIndex, { getDocument, only = null, at = null }) {
  const ctx = doc.context;
  let cleaned = 0;
  // with `at` (a tap, in page units): only a mark under that point counts
  const drawn = new Map();
  if (at) eachStream(doc.getPages()[pageIndex], new Map(), { drop: () => false, onImage: (xo, a) => drawn.has(xo) || drawn.set(xo, a) });
  for (const [ref, xo, W, H] of pagePictures(doc, pageIndex)) {
    if (only && !only.has(imageKey(xo))) continue;
    const a = at && drawn.get(xo);
    if (at && !(a && a.left <= at.x && at.x <= a.right && a.bottom <= at.y && at.y <= a.top)) continue;
    const before = await renderImage(ctx, xo, W, H, getDocument);
    const rgba = before.slice();
    if (!(await cleanPixels(rgba, W, H))) continue;
    // ponytail: the picture's box stands for where it is drawn, so a turned or skewed scan maps the tap roughly
    if (at && !changedNear(before, rgba, W, H, ((at.x - a.left) / (a.right - a.left)) * W, ((a.top - at.y) / (a.top - a.bottom)) * H)) continue;
    const d = xo.dict;
    if (filtersOf(d).some((f) => LOSSY.includes(f)) && !d.has(PDFName.of("SMask"))) { // an opaque SMask takes the lossless path below, mask kept
      ctx.assign(ref, patchedPicture(ctx, ctx.register(xo), before, rgba, W, H));
    } else {
      const keep = {};
      for (const [k, v] of d.entries()) {
        const key = k.toString().slice(1);
        if (!["Length", "Filter", "DecodeParms", "Decode", "ColorSpace", "BitsPerComponent", "Alternates"].includes(key)) keep[key] = v;
      }
      const grey = isGrey(rgba);
      const info = { ...keep, ColorSpace: grey ? "DeviceGray" : "DeviceRGB", BitsPerComponent: 8 };
      ctx.assign(ref, ctx.flateStream(grey ? greyOf(rgba) : rgbOf(rgba), info));
    }
    cleaned++;
  }
  return cleaned;
}

// Did the cleaning change a pixel within a fingertip (3% of the picture) of px, py?
function changedNear(before, after, W, H, px, py) {
  const r = Math.max(4, Math.round(0.03 * Math.max(W, H)));
  for (let y = Math.max(0, Math.round(py) - r); y <= Math.min(H - 1, Math.round(py) + r); y++)
    for (let x = Math.max(0, Math.round(px) - r), i = (y * W + x) * 4; x <= Math.min(W - 1, Math.round(px) + r); x++, i += 4)
      if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2]) return true;
  return false;
}

const isGrey = (rgba) => {
  for (let i = 0; i < rgba.length; i += 4) if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) return false;
  return true;
};
const greyOf = (rgba) => {
  const g = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < g.length; i++) g[i] = rgba[i * 4];
  return g;
};

// A form standing in for picture `orig` (drawn in the same unit square): the
// untouched picture, then a lossless patch over each run of changed 32x32 px
// tiles.
const TILE = 32;
const CLEANED = PDFName.of("PDFOwnerCleaned"); // a private key on the stand-in form
function patchedPicture(ctx, orig, before, after, W, H) {
  const changed = (tx, ty) => {
    for (let y = ty * TILE; y < Math.min(H, (ty + 1) * TILE); y++)
      for (let x = tx * TILE, i = (y * W + x) * 4; x < Math.min(W, (tx + 1) * TILE); x++, i += 4)
        if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2]) return true;
    return false;
  };
  const xobjs = { O: orig };
  let src = "q /O Do Q\n";
  let n = 0;
  for (let ty = 0; ty * TILE < H; ty++) {
    for (let tx = 0; tx * TILE < W; ) {
      if (!changed(tx, ty)) {
        tx++;
        continue;
      }
      const t0 = tx;
      while (tx * TILE < W && changed(tx, ty)) tx++;
      const [px, py] = [t0 * TILE, ty * TILE];
      const [pw, ph] = [Math.min(W, tx * TILE) - px, Math.min(H, (ty + 1) * TILE) - py];
      const rgb = new Uint8Array(pw * ph * 3);
      for (let y = 0; y < ph; y++)
        for (let x = 0; x < pw; x++) {
          const [i, j] = [((py + y) * W + px + x) * 4, (y * pw + x) * 3];
          [rgb[j], rgb[j + 1], rgb[j + 2]] = [after[i], after[i + 1], after[i + 2]];
        }
      const name = `P${n++}`;
      xobjs[name] = ctx.register(ctx.flateStream(rgb, { Type: "XObject", Subtype: "Image", Width: pw, Height: ph, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }));
      const f = (v) => +v.toFixed(6);
      src += `q ${f(pw / W)} 0 0 ${f(ph / H)} ${f(px / W)} ${f(1 - (py + ph) / H)} cm /${name} Do Q\n`;
    }
  }
  return ctx.flateStream(new TextEncoder().encode(src), { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1], Resources: ctx.obj({ XObject: ctx.obj(xobjs) }), PDFOwnerCleaned: true });
}

// A form XObject with new content, its other entries kept.
function rewriteForm(ctx, ref, xo, bytes) {
  const keep = {};
  for (const [k, v] of xo.dict.entries()) {
    const key = k.toString().slice(1);
    if (!["Length", "Filter", "DecodeParms"].includes(key)) keep[key] = v;
  }
  ctx.assign(ref, ctx.flateStream(bytes, keep));
}

/* ---------- public API ---------- */

/**
 * boxes: [{ id, pageIndex, left, bottom, right, top }] in PDF user space.
 * jpeg(bytes, width, height, pixelRects) -> Promise<jpeg bytes> blackens a
 * JPEG image and keeps it a JPEG (the browser supplies one).
 * getDocument is pdf.js's, for images only pdf.js can decode (JPX, JBIG2,
 * CCITT); without it those fail their box.
 * cover: false cuts without drawing the black boxes.
 * Changes `doc` in place; returns { failed: [box id] }.
 */
export async function redact(doc, boxes, { jpeg, getDocument, cover = true } = {}) {
  const ctx = doc.context;
  const failed = new Set();
  const fontCache = new Map();
  const byPage = new Map();
  for (const b of boxes) {
    if (!byPage.has(b.pageIndex)) byPage.set(b.pageIndex, []);
    byPage.get(b.pageIndex).push(b);
  }

  for (const [pageIndex, pageBoxes] of byPage) {
    const page = doc.getPages()[pageIndex];
    if (!page) {
      pageBoxes.forEach((b) => failed.add(b.id));
      continue;
    }
    // XObjects drawn under a box, by object: one may be drawn several times,
    // so its boxes are collected first and it is rewritten once.
    const queued = new Map();
    const todo = {
      add(ref, xo, sub, local, res) {
        const key = ref.toString();
        if (!queued.has(key)) queued.set(key, { ref, xo, sub, res, boxes: [], done: 0 });
        queued.get(key).boxes.push(...local);
      },
    };

    const contents = page.node.Contents();
    const list = contents instanceof PDFArray ? contents.asArray() : [page.node.get(PDFName.of("Contents"))];
    const streams = list.map((r) => ctx.lookup(r)).filter((s) => s instanceof PDFRawStream);
    const joined = streams.map((s) => {
      try {
        return decodePDFRawStream(s).decode();
      } catch {
        return null;
      }
    });
    if (joined.some((x) => !x)) {
      pageBoxes.forEach((b) => failed.add(b.id));
      continue;
    }
    const r = walk(join(joined), page.node.Resources(), pageBoxes, todo, fontCache);
    r.failed.forEach((id) => failed.add(id));
    if (r.bytes) {
      // one stream replaces them all; the old ones are dropped when saved
      page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(r.bytes)));
    }

    // forms may queue more forms; a form reached again with new boxes is redone
    for (let more = true; more; ) {
      more = false;
      for (const q of queued.values()) {
        if (q.done === q.boxes.length) continue;
        more = true;
        q.done = q.boxes.length;
        try {
          if (q.sub === "/Image") {
            // the alpha (SMask) or stencil (Mask) can hold the shape itself
            // (a signature in a transparent PNG), so it is wiped the same way
            const parts = [[q.ref, q.xo]];
            for (const key of ["SMask", "Mask"]) {
              const r = q.xo.dict.get(PDFName.of(key));
              const m = r instanceof PDFRef ? ctx.lookup(r) : null;
              if (m instanceof PDFRawStream) parts.push([r, m]);
            }
            for (const [ref, xo] of parts) {
              const next = await redactImage(ctx, xo, q.boxes, { jpeg, getDocument });
              if (!next) q.boxes.forEach((b) => failed.add(b.id));
              else if (next !== xo) {
                next.dict?.delete(PDFName.of("Alternates")); // other versions of the image
                ctx.assign(ref, next);
              }
            }
            continue;
          }
          // ponytail: a form shared by several pages is rewritten in place, so a
          // box over it on one page also cuts it where the others draw it.
          const src = decodePDFRawStream(q.xo).decode();
          const f = walk(src, q.res, q.boxes, todo, fontCache);
          f.failed.forEach((id) => failed.add(id));
          if (f.bytes) rewriteForm(ctx, q.ref, q.xo, f.bytes);
        } catch {
          q.boxes.forEach((b) => failed.add(b.id)); // a broken stream fails its box
        }
      }
    }

    page.node.delete(PDFName.of("Thumb")); // a thumbnail would still show it

    // annotations in a box go; form fields would leave their value behind in
    // the AcroForm, so those fail instead
    const annots = page.node.Annots();
    if (annots && cover) {
      const kept = [];
      const gone = new Set(); // ref strings of removed annotations
      for (const a of annots.asArray()) {
        const d = ctx.lookup(a);
        const rect = d?.lookupMaybe?.(PDFName.of("Rect"), PDFArray)?.asArray().map((v) => v.asNumber?.() ?? 0);
        const box = rect && { left: Math.min(rect[0], rect[2]), right: Math.max(rect[0], rect[2]), bottom: Math.min(rect[1], rect[3]), top: Math.max(rect[1], rect[3]) };
        const hits = box ? pageBoxes.filter((b) => meets(b, box)) : [];
        if (!hits.length) kept.push(a);
        else if (d.get(PDFName.of("Subtype"))?.toString() === "/Widget") {
          kept.push(a);
          hits.forEach((b) => failed.add(b.id));
        } else gone.add(a.toString());
      }
      // a popup or reply belongs to the note it points at: it goes too
      const linked = (a) =>
        ["Parent", "IRT"].some((k) => gone.has(ctx.lookup(a)?.get?.(PDFName.of(k))?.toString()));
      for (let more = true; more; ) {
        more = false;
        for (const a of kept.filter((x) => !gone.has(x.toString()) && linked(x))) {
          gone.add(a.toString());
          more = true;
        }
      }
      // emptied, not just unlinked: the structure tree or another page may
      // still point at the object, and it would be saved with its text
      for (const a of annots.asArray())
        if (gone.has(a.toString())) {
          const d = ctx.lookup(a);
          for (const k of d?.keys?.() ?? []) d.delete(k);
        }
      page.node.set(PDFName.of("Annots"), ctx.obj(kept.filter((a) => !gone.has(a.toString()))));
    }

    if (cover)
      for (const b of pageBoxes)
        page.drawRectangle({ x: b.left, y: b.bottom, width: b.right - b.left, height: b.top - b.bottom, color: rgb(0, 0, 0) });
  }
  return { failed: [...failed] };
}

/* ---------- watermarks ---------- */

// Runs every content stream of a page (and the forms it draws, once each, or
// once per placement with opts.every, for where each copy lands) through walk
// with `opts`; gives back the new bytes per stream owner.
// A page's content streams as one, a newline between each. Not by spreading
// into push(): a big page's stream overflows the call stack.
function join(streams) {
  const out = new Uint8Array(streams.reduce((n, s) => n + s.length + 1, 0));
  let at = 0;
  for (const s of streams) {
    out.set(s, at);
    out[at + s.length] = 0x0a;
    at += s.length + 1;
  }
  return out;
}

export function eachStream(page, fontCache, opts, boxes = []) {
  const ctx = page.node.context;
  const forms = [];
  let up = null; // the form being walked: the parent of forms it draws
  const todo = { add: (ref, xo, sub, local, res, ctm, wm) => sub === "/Form" && forms.push({ ref, xo, res, ctm, up, wm }) };
  const contents = page.node.Contents();
  const list = contents instanceof PDFArray ? contents.asArray() : [page.node.get(PDFName.of("Contents"))];
  const joined = join(list.map((ref) => ctx.lookup(ref)).filter((st) => st instanceof PDFRawStream).map((st) => decodePDFRawStream(st).decode()));
  const out = [{ page, ...walk(joined, page.node.Resources(), boxes, todo, fontCache, opts) }];
  const seen = new Set();
  while (forms.length) {
    const f = forms.shift();
    if (opts.every) {
      let loop = false; // a form that draws itself would never end
      for (let a = f.up; a && !loop; a = a.up) loop = a.xo === f.xo;
      if (loop) continue;
    } else if (seen.has(f.xo)) continue;
    seen.add(f.xo);
    up = f;
    out.push({ form: f, ...walk(decodePDFRawStream(f.xo).decode(), f.res, boxes, todo, fontCache, { ...opts, ctm0: f.ctm, inWm: !!f.wm }) });
  }
  return out;
}

/**
 * Removes a watermark: the slanted text run under point {x, y} (PDF user
 * space) on page `pageIndex`, and every run drawn in the same font, size and
 * angle on every page; or, with no slanted text there, the picture under the
 * point and every drawing of it. Level text is never taken. Cut from the
 * file, like a redaction. Changes `doc` in place; returns the number of runs
 * or pictures removed (0 if there is no watermark at the point). If `cut` (an array) is given, cut[pageIndex] gets the
 * glyph boxes of every removed run, { left, bottom, right, top, size, angle },
 * for wipedBy() to tell which extracted text items went with them.
 * Before all that, any watermark a PDF tool tagged as one goes (removeTagged);
 * after, a faint shape under the point and its run (removeShapes).
 * ponytail: one baked into a scan is cleanImageMarks' job.
 */
export function removeWatermark(doc, pageIndex, x, y, cut) {
  const fontCache = new Map();
  const page = doc.getPages()[pageIndex];
  if (!page) return 0;
  // one a PDF tool tagged as a watermark goes first, wherever the click was
  const tagged = removeTagged(doc, fontCache, false, cut);
  if (tagged) return tagged;
  // a stamp or text box laid on top of the page
  const note = removeAnnots(doc, pageIndex, x, y);
  if (note) return note;
  let pick = null;
  let best = Infinity;
  const paths = new Map(); // stream bytes -> the shapes it draws, in order
  let shape = null; // the last faint shape drawn under the point
  let logo = null; // the last picture drawn under the point, smaller than the page
  let inline = null; // the same, for a picture written into the content itself
  const { width: pw, height: ph } = page.getMediaBox();
  eachStream(page, fontCache, {
    drop: () => false, // cuts nothing; makes the walk go into forms
    every: true, // a click on any copy of a tiled form
    onGlyph(c, b, style) {
      if (/\s/.test(c) || x < b.left || x > b.right || y < b.bottom || y > b.top) return;
      // a slanted glyph beats faint level text, which beats dark; then the smallest box wins
      const d = (b.right - b.left) * (b.top - b.bottom) + (slanted(style.angle) ? 0 : style.faint ? 1e6 : 1e9);
      if (d < best) [best, pick] = [d, style];
    },
    onImage(xo, a) {
      // a scan fills the page: cleanImageMarks paints its mark out instead. A
      // page-sized picture with see-through parts is an overlay, so it counts.
      const scan = (a.right - a.left) * (a.top - a.bottom) > 0.8 * pw * ph && !seeThrough(xo.dict);
      if (!scan && a.left <= x && x <= a.right && a.bottom <= y && y <= a.top) logo = xo;
    },
    onInline(span, a, bytes) {
      const scan = (a.right - a.left) * (a.top - a.bottom) > 0.8 * pw * ph;
      if (!scan && a.left <= x && x <= a.right && a.bottom <= y && y <= a.top) inline = bytes.subarray(span.start, span.end);
    },
    onPath(p, bytes) {
      if (!paths.has(bytes)) paths.set(bytes, []);
      paths.get(bytes).push(p);
      const b = p.box;
      // a watermark is see-through or light; dark shapes are the letter's own
      if ((p.ca < 1 || p.lum >= 0.55 || p.pattern) && b.left - 2 <= x && x <= b.right + 2 && b.bottom - 2 <= y && y <= b.top + 2) shape = { p, bytes };
    },
  });
  // slanted text beats a picture or shape, which beat faint level text; dark
  // level text is the letter itself, never a watermark
  if (pick && !slanted(pick.angle) && !pick.faint) pick = null;
  const level = pick && !slanted(pick.angle);
  if (!pick || level) {
    if (logo) return removeImage(doc, logo, fontCache);
    if (shape && (shape.p.curvy || shape.p.pattern)) return removeShapes(doc, shape, paths.get(shape.bytes), fontCache);
    if (inline) return cutEverywhere(doc, fontCache, inline);
  }
  if (!pick) return 0;
  return removeTextStyle(doc, pick, !!level, cut, fontCache);
}

/**
 * Every text run drawn in `style`'s font, size and angle, on every page; with
 * `level`, only the faint ones (light or see-through), so dark text in that
 * font and size stays. `cut` as for removeWatermark. Returns the runs removed.
 */
export function removeTextStyle(doc, style, level, cut = null, fontCache = new Map()) {
  const match = (s) => sameStyle(s, style) && (!level || s.faint);
  // before any stream changes: a form drawn on several pages is cut only once
  if (cut)
    doc.getPages().forEach((p, i) =>
      eachStream(p, fontCache, {
        drop: () => false,
        every: true, // a form tiled several times on a page: every copy's boxes
        onGlyph: (c, b, s) => match(s) && (cut[i] ??= []).push({ ...b, size: s.size, angle: s.angle }),
      }),
    );
  let removed = 0;
  rewriteAll(doc, fontCache, { drop: (style) => match(style) && ++removed > 0 });
  return removed;
}

// Walks every page and form with `opts` and stores the streams that changed.
export function rewriteAll(doc, fontCache, opts) {
  const ctx = doc.context;
  for (const p of doc.getPages())
    for (const r of eachStream(p, fontCache, { drop: () => false, ...opts })) {
      if (!r.bytes) continue;
      if (r.page) r.page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(r.bytes)));
      else rewriteForm(ctx, r.form.ref, r.form.xo, r.bytes);
    }
}

/**
 * Watermarks a PDF tool tagged as such, on every page: annotations of subtype
 * Watermark, marked content (an artifact of subtype Watermark, or a layer
 * named like one) and forms or pictures in such a layer or made by Acrobat's
 * Add Watermark. Removes them unless `dry`; returns how many there are.
 * `cut`, as for removeWatermark, gets the boxes of their letters.
 */
export function removeTagged(doc, fontCache = new Map(), dry = false, cut = null) {
  let n = 0;
  // the letters going with them, for wipedBy() to hide from the text layer
  if (cut && !dry)
    doc.getPages().forEach((p, i) =>
      eachStream(p, fontCache, {
        drop: () => false,
        every: true,
        dropMarked: true,
        onGlyph: (c, b, s, wm) => wm && !/\s/.test(c) && (cut[i] ??= []).push({ ...b, size: s.size, angle: s.angle }),
      }),
    );
  for (const p of doc.getPages()) {
    const annots = p.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    const keep = annots.asArray().filter((r) => doc.context.lookup(r)?.get?.(PDFName.of("Subtype"))?.toString() !== "/Watermark");
    n += annots.size() - keep.length;
    if (!dry && keep.length < annots.size()) p.node.set(PDFName.of("Annots"), doc.context.obj(keep));
  }
  const opts = { dropMarked: true, onMarked: () => n++ };
  if (dry) for (const p of doc.getPages()) eachStream(p, fontCache, { drop: () => false, ...opts });
  else rewriteAll(doc, fontCache, opts);
  return n;
}

// A watermark drawn as shapes (a logo or outlined word): the run of shapes
// drawn back to back in the same colour and opacity as the one clicked, cut
// wherever the same run appears. The click has to land on a curved or
// slanted shape, and plain rectangles (table rules, cell shading) never join.
function removeShapes(doc, { p, bytes }, list, fontCache) {
  let [i, j] = [list.indexOf(p), list.indexOf(p)];
  const same = (a, b) => !a.rect && a.key === b.key && Math.abs(a.seq - b.seq) === 1;
  while (i > 0 && same(list[i - 1], list[i])) i--;
  while (j < list.length - 1 && same(list[j + 1], list[j])) j++;
  const run = list.slice(i, j + 1);
  return cutEverywhere(doc, fontCache, bytes.subarray(run[0].start, run.at(-1).end));
}

// Cuts every copy of the content bytes `needle` from every page and form.
export function cutEverywhere(doc, fontCache, needle) {
  let removed = 0;
  rewriteAll(doc, fontCache, {
    extraCuts(b) {
      const found = [];
      for (let k = indexOf(b, needle, 0); k >= 0; k = indexOf(b, needle, k + needle.length)) found.push({ start: k, end: k + needle.length, src: "" });
      removed += found.length;
      return found;
    },
  });
  return removed;
}

// A stamp or text-box annotation under the point, and every one like it (same
// kind, place and text) on every page.
const NOTE_KINDS = ["/Stamp", "/FreeText"];
const annotKind = (a) => (a instanceof PDFDict ? a.get(PDFName.of("Subtype"))?.toString() : null);
export const annotRect = (a) => (a.lookup(PDFName.of("Rect"))?.asArray?.() ?? []).map((v) => v.asNumber?.() ?? 0);
// what makes two stamps the same one: kind, place and text
export const annotSig = (a) => {
  const t = a.lookup(PDFName.of("Contents"));
  return `${annotKind(a)}|${annotRect(a).map(Math.round).join()}|${t?.decodeText?.() ?? ""}`;
};
export const isNote = (a) => NOTE_KINDS.includes(annotKind(a));
// Every stamp or text box with signature `want`, from every page.
export function removeAnnotsLike(doc, want) {
  const look = (r) => doc.context.lookup(r);
  let n = 0;
  for (const p of doc.getPages()) {
    const list = p.node.lookup(PDFName.of("Annots"));
    if (!(list instanceof PDFArray)) continue;
    const keep = list.asArray().filter((r) => !(isNote(look(r)) && annotSig(look(r)) === want));
    n += list.size() - keep.length;
    if (keep.length < list.size()) p.node.set(PDFName.of("Annots"), doc.context.obj(keep));
  }
  return n;
}
function removeAnnots(doc, pageIndex, x, y) {
  const look = (r) => doc.context.lookup(r);
  const annots = doc.getPages()[pageIndex]?.node.lookup(PDFName.of("Annots"));
  if (!(annots instanceof PDFArray)) return 0;
  const hit = annots.asArray().map(look).findLast((a) => {
    if (!isNote(a)) return false;
    const [x0, y0, x1, y1] = annotRect(a);
    return Math.min(x0, x1) <= x && x <= Math.max(x0, x1) && Math.min(y0, y1) <= y && y <= Math.max(y0, y1);
  });
  return hit ? removeAnnotsLike(doc, annotSig(hit)) : 0;
}

const indexOf = (hay, needle, from) => {
  outer: for (let k = from; k <= hay.length - needle.length; k++) {
    for (let m = 0; m < needle.length; m++) if (hay[k + m] !== needle[m]) continue outer;
    return k;
  }
  return -1;
};

// A picture's identity across copies of the file and repeated embeds: its
// stored bytes, hashed.
export function imageKey(xo) {
  let h = 2166136261;
  for (const b of xo.contents) h = Math.imul(h ^ b, 16777619);
  return `${xo.contents.length}:${h >>> 0}`;
}

// Every drawing of a picture with key `key` (see imageKey) cut from every page
// and form; if some are faint, only those. Returns how many went.
export function removePicture(doc, key, fontCache = new Map()) {
  const keys = new Map(); // a picture's key, worked out once
  const is = (o) => (keys.has(o) || keys.set(o, imageKey(o)), keys.get(o) === key);
  // a logo drawn faint as the watermark and solid as the letterhead: the
  // solid copies are the letter's own and stay
  let faint = false;
  doc.getPages().forEach((p) => eachStream(p, fontCache, { drop: () => false, every: true, onImage: (o, a, ca) => (faint ||= ca < 1 && is(o)) }));
  let removed = 0;
  rewriteAll(doc, fontCache, { dropImage: (o, ca) => is(o) && (!faint || ca < 1) && ++removed > 0 });
  return removed;
}
const removeImage = (doc, xo, fontCache) => removePicture(doc, imageKey(xo), fontCache);

// A pdf.js text item's size, angle, and a point inside its first letter
// (along the baseline, then up), all in page space.
function itemAt(it) {
  const t = it.transform;
  const size = Math.hypot(t[0], t[1]);
  const [c, s] = [t[0] / size, t[1] / size];
  return {
    size,
    angle: (Math.atan2(s, c) * 180) / Math.PI,
    x: t[4] + 0.15 * size * c - 0.3 * size * s,
    y: t[5] + 0.15 * size * s + 0.3 * size * c,
  };
}

// Whether a pdf.js text item (1-based page) was drawn by a run that
// removeWatermark cut: same size and angle, its first letter in a cut box.
// ponytail: font isn't compared (pdf.js names fonts its own way); a run of
// another font, same size and angle, starting inside a cut letter would hide.
export function wipedBy(it, cut) {
  const boxes = cut[it.page - 1];
  if (!boxes) return false;
  const { size, angle, x, y } = itemAt(it);
  return boxes.some(
    (b) =>
      sameStyle({ font: "", size, angle }, { font: "", size: b.size, angle: b.angle }) &&
      b.left <= x && x <= b.right && b.bottom <= y && y <= b.top,
  );
}

// The likeliest watermark among pdf.js text items: the same words drawn 3+
// times at a clear slant (15-75 degrees either way) in one font and size.
// Headers are level; chart labels differ from each other; a scan's tilted
// text layer leans under 15 degrees: none of them count. Returns { text,
// pages, pageIndex, x, y } with a point on its first letter for
// removeWatermark, or null.
// ponytail: level watermarks aren't detected; the click tool still removes them.
export function findWatermark(items) {
  const groups = new Map();
  for (const it of items) {
    const text = it.str.trim();
    if (it.ocr || !text || !/^\S/.test(it.str)) continue;
    const { size, angle } = itemAt(it);
    const off = ((angle % 90) + 90) % 90;
    if (off < 15 || off > 75) continue;
    const key = `${it.fontName}|${size.toFixed(1)}|${angle.toFixed(0)}|${text}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  const best = [...groups.values()].reduce((a, b) => (b.length > a.length || (b.length === a.length && b[0].str.length > a[0].str.length) ? b : a), []);
  if (best.length < 3) return null;
  const it = best[0];
  return { text: it.str.trim(), pages: new Set(best.map((i) => i.page)).size, pageIndex: it.page - 1, x: itemAt(it).x, y: itemAt(it).y };
}

/* ---------- finding text to redact ---------- */

const foldChar = (c, matchCase) => {
  if (matchCase) return c;
  const l = c.toLowerCase();
  return l.length === c.length ? l : c;
};

/**
 * Boxes covering every match of `find` on every page, from the glyphs' real
 * positions (so a box takes exactly the matched letters, not its neighbours).
 * Returns { boxes: [{ pageIndex, left, bottom, right, top }], matches,
 * unplaced }: unplaced counts pages with text the walker could not place or
 * read (unknown fonts, glyphs with no character).
 */
export function findText(doc, find, matchCase) {
  const boxes = [];
  if (!find) return { boxes, matches: 0, unplaced: 0 };
  let matches = 0;
  // runs of white space count as one: justified text (Tw) and letter-spaced
  // runs put a pen gap next to a real space
  const needle = [...find.replace(/\s+/g, " ")].map((c) => foldChar(c, matchCase)).join("");
  const fontCache = new Map();
  const everywhere = [{ id: "all", left: -1e9, right: 1e9, bottom: -1e9, top: 1e9 }];
  let unplaced = 0;

  doc.getPages().forEach((page, pageIndex) => {
    const glyphs = []; // { c, box } in drawing order; box null = a gap
    const onGlyph = (c, box) => {
      const prev = glyphs[glyphs.length - 1]?.box;
      if (prev) {
        const h = Math.max(box.top - box.bottom, 1);
        const sameLine = Math.abs(box.bottom - prev.bottom) < h * 0.5;
        // a word gap drawn by moving the pen, not with a space character
        if (!sameLine || box.left - prev.right > h * 0.15) glyphs.push({ c: " ", box: null });
      }
      glyphs.push({ c, box });
    };
    // ponytail: a form drawn twice is searched at its first place only
    let unsure = eachStream(page, fontCache, { onGlyph }, everywhere).some((r) => r.failed.size);

    // text of the page, and which glyph each character came from (a ligature
    // glyph gives several characters)
    let text = "";
    const owner = [];
    // a glyph with no known character could be anything: say so
    if (glyphs.some((g) => g.c === "\uFFFD")) unsure = true;
    if (unsure) unplaced += 1;
    glyphs.forEach((g, gi) => {
      for (const c of g.c) {
        if (/\s/.test(c) && /\s$/.test(text)) continue;
        const f = /\s/.test(c) ? " " : foldChar(c, matchCase);
        text += f;
        for (let k = 0; k < f.length; k++) owner.push(gi);
      }
    });
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
      // one box per line the match runs over
      let cur = null;
      matches += 1;
      const hit = glyphs.slice(owner[at], owner[at + needle.length - 1] + 1);
      for (const g of hit) {
        if (!g.box) continue;
        const b = g.box;
        // pull the sides in a little: a kerned neighbour may touch the glyph
        const inset = (b.right - b.left) * 0.2;
        const tight = { left: b.left + inset, right: b.right - inset, bottom: b.bottom, top: b.top };
        if (cur && Math.abs(tight.bottom - cur.bottom) < (b.top - b.bottom) * 0.5) {
          cur.left = Math.min(cur.left, tight.left);
          cur.right = Math.max(cur.right, tight.right);
          cur.top = Math.max(cur.top, tight.top);
          cur.bottom = Math.min(cur.bottom, tight.bottom);
        } else {
          if (cur) boxes.push(cur);
          cur = { pageIndex, ...tight };
        }
      }
      if (cur) boxes.push(cur);
    }
  });
  return { boxes, matches, unplaced };
}

/* ---------- text stored outside the pages ---------- */

export const REDACTED = "[redacted]";

/**
 * Replaces `find` with REDACTED in every string the file keeps outside its
 * page content: bookmarks, document info, annotation comments, form values,
 * /Alt and /ActualText in the structure tree, and XMP metadata.
 * Returns how many strings or metadata streams were changed.
 */
export function scrubStrings(doc, find, matchCase) {
  if (!find) return 0;
  const ctx = doc.context;
  let changed = 0;
  const fix = (v) => {
    if (!(v instanceof PDFString || v instanceof PDFHexString)) return null;
    const t = v.decodeText();
    if (!countMatches(t, find, matchCase)) return null;
    changed += 1;
    return PDFHexString.fromText(replaceMatches(t, find, REDACTED, matchCase));
  };
  const stale = new Set(); // dicts whose drawn appearance shows the old value
  const walkObj = (o) => {
    if (o instanceof PDFDict)
      for (const [k, v] of o.entries()) {
        const n = fix(v);
        if (n) {
          o.set(k, n);
          stale.add(o);
        } else walkObj(v);
      }
    else if (o instanceof PDFArray)
      o.asArray().forEach((v, i) => {
        const n = fix(v);
        if (n) o.set(i, n);
        else walkObj(v);
      });
  };
  for (const [ref, o] of ctx.enumerateIndirectObjects()) {
    if (o instanceof PDFRawStream) {
      walkObj(o.dict);
      if (o.dict.get(PDFName.of("Type"))?.toString() !== "/Metadata") continue;
      let xml;
      try {
        xml = new TextDecoder().decode(decodePDFRawStream(o).decode());
      } catch {
        continue;
      }
      if (!countMatches(xml, find, matchCase)) continue;
      const keep = {};
      for (const [k, v] of o.dict.entries()) {
        const key = k.toString().slice(1);
        if (!["Length", "Filter", "DecodeParms"].includes(key)) keep[key] = v;
      }
      // XMP is read by other tools uncompressed, so it stays uncompressed
      ctx.assign(ref, ctx.stream(new TextEncoder().encode(replaceMatches(xml, find, REDACTED, matchCase)), keep));
      changed += 1;
    } else walkObj(o);
  }
  // A form field or note draws its value from an appearance stream (/AP),
  // which still has the old text. Drop it, on the field and its widgets, and
  // ask viewers to draw the field again from the scrubbed value.
  let fields = false;
  for (const d of stale) {
    const kids = d.lookupMaybe(PDFName.of("Kids"), PDFArray)?.asArray().map((k) => ctx.lookup(k)) ?? [];
    for (const x of [d, ...kids])
      if (x instanceof PDFDict && x.get(PDFName.of("AP"))) {
        x.delete(PDFName.of("AP"));
        fields ||= !!(x.get(PDFName.of("FT")) || d.get(PDFName.of("FT")));
      }
  }
  const acro = doc.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  if (fields && acro) acro.set(PDFName.of("NeedAppearances"), ctx.obj(true));
  return changed;
}

import { FONTS } from "./fonts.js";

// Finds which bundled font a scanned page is set in: each OCR line is drawn in
// a candidate font, stretched to the line's width, and compared with the scan.

// Below this a line is flagged "font approximate". Bundled fonts score 0.99+
// on their own text; look-alikes we don't ship (Georgia, Verdana, Comic Sans)
// scored 0.81-0.96. Lower it if real, noisy scans flag correct matches.
export const GOOD_MATCH = 0.97;
const PAD = 3;
const SAMPLE = 12; // longest lines used to pick the page's family

const bytes = new Map(); // file -> ArrayBuffer, shared with the PDF writer
export function fontBytes(file) {
  if (!bytes.has(file))
    bytes.set(
      file,
      fetch(new URL(`fonts/${file}`, document.baseURI)).then((r) => {
        if (!r.ok) throw new Error(`font ${file}: ${r.status}`);
        return r.arrayBuffer();
      }),
    );
  return bytes.get(file);
}
export const cssName = (f) => `match-${f.file}`;
let loaded;
const loadAll = () =>
  (loaded ??= Promise.all(
    FONTS.map(async (f) => {
      const face = new FontFace(cssName(f), await fontBytes(f.file));
      document.fonts.add(await face.load());
    }),
  ));

const ctx2d = (w, h) => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c.getContext("2d", { willReadFrequently: true });
};
// A canvas is freed as soon as its pixels are read: matching draws every line
// in every font, hundreds of canvases a page, and the browser keeps each
// one's memory until it gets round to collecting it (60 MB a page on a scan).
const free = (canvas) => void (canvas.width = canvas.height = 0);
const ink = (ctx) => {
  const { data, width, height } = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
  free(ctx.canvas);
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++)
    out[i] = data[i * 4 + 3] > 128 && data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2] < 384 ? 1 : 0;
  return out;
};
const dilate = (m, w, h) => {
  const out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (m[y * w + x])
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < h && xx >= 0 && xx < w) out[yy * w + xx] = 1;
          }
  return out;
};
// F-score of ink overlap, allowing 1px slack so thin strokes still count;
// plus how much ink b puts down relative to a (1 = same stroke weight)
function overlap(a, b, w, h) {
  const ad = dilate(a, w, h);
  const bd = dilate(b, w, h);
  let na = 0, nb = 0, hitA = 0, hitB = 0, both = 0;
  for (let k = 0; k < a.length; k++) {
    na += a[k];
    nb += b[k];
    hitA += a[k] & bd[k];
    hitB += b[k] & ad[k];
    both += a[k] & b[k];
  }
  const r = hitA / na;
  const p = hitB / nb;
  // sharp: the same F-score with no slack, which still tells fonts apart on
  // blurry low-resolution scans where the slack makes every font look alike
  return { score: 2 * p * r / (p + r) || 0, sharp: (2 * both) / (na + nb) || 0, weight: nb / na };
}

// Draws the line in font `f`, each word fitted to its own box (a line spanning
// table columns has gaps no single string can fit), and scores it against the
// scan; returns the score and where the text sits, in canvas pixels.
function fit(scan, l, f) {
  const { x0, y0, x1, y1 } = l.bbox;
  const w = x1 - x0 + 2 * PAD;
  const h = y1 - y0 + 2 * PAD;
  const c = ctx2d(w, h);
  const baseline = (l.baseline.y0 + l.baseline.y1) / 2;
  const words = l.words?.length ? l.words : [{ text: l.text, bbox: l.bbox }];
  const placed = words.map(({ text, bbox }) => {
    text = text.trim();
    c.font = `100px "${cssName(f)}"`;
    const m = c.measureText(text);
    const size = (100 * (bbox.x1 - bbox.x0)) / (m.actualBoundingBoxLeft + m.actualBoundingBoxRight || 1);
    const x = bbox.x0 + (m.actualBoundingBoxLeft * size) / 100;
    c.font = `${size}px "${cssName(f)}"`;
    c.fillText(text, PAD + x - x0, PAD + baseline - y0);
    return { size, x, n: text.length };
  });
  // the line's size: its words' sizes weighted by length, so "•" and "~" don't decide
  const n = placed.reduce((a, p) => a + p.n, 0) || 1;
  return {
    font: f,
    size: placed.reduce((a, p) => a + p.size * p.n, 0) / n,
    x: placed[0].x, // text origin; ink starts at x0
    ...overlap(scan, ink(c), w, h),
  };
}

// Spread of the gaps between neighbouring letters' centres, relative to their
// mean, over the page's words. Typewriter text has one pitch for every letter
// (measured 0.04-0.07 through OCR); proportional fonts 0.2-0.27. null if the
// lines carry no letter boxes.
export function pitchSpread(lines) {
  const gaps = [];
  for (const l of lines)
    for (const w of l.words ?? []) {
      const c = (w.symbols ?? []).map((s) => (s.bbox.x0 + s.bbox.x1) / 2);
      for (let i = 1; i < c.length; i++) gaps.push(c[i] - c[i - 1]);
    }
  if (gaps.length < 10) return null;
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
  return sd / mean;
}
const MONO_SPREAD = 0.12;

// lines: tesseract lines on `canvas`. Returns one { font, size, x, score } per
// line. ponytail: one family per page (weight per line); a page mixing a serif
// heading with sans body gets the majority family for both.
export async function matchFonts(canvas, lines) {
  await loadAll();
  const scans = lines.map((l) => {
    const { x0, y0, x1, y1 } = l.bbox;
    const c = ctx2d(x1 - x0 + 2 * PAD, y1 - y0 + 2 * PAD);
    c.drawImage(canvas, x0 - PAD, y0 - PAD, c.canvas.width, c.canvas.height, 0, 0, c.canvas.width, c.canvas.height);
    return ink(c);
  });
  // Regular vs bold: the one laying down the scan's amount of ink. The overlap
  // score alone favours bold, since its fat strokes cover more of the scan.
  const stroke = (r) => Math.abs(Math.log(r.weight));
  const fits = (i, fam) =>
    FONTS.filter((f) => f.family === fam).map((f) => fit(scans[i], lines[i], f));
  const pick = (rs) => rs.reduce((a, b) => (stroke(b) < stroke(a) ? b : a));
  const top = (rs) => rs.reduce((a, b) => (b.sharp > a.sharp ? b : a));

  // Each sampled line votes for its best family; ties go to the higher total.
  // Voting keeps a few odd lines (old-style digits, OCR slips) from deciding.
  // A monospaced font only competes on typewriter text: stretched to a line's
  // width it can out-score every proportional font on a face we don't ship,
  // and edits then come out in Courier.
  const spread = pitchSpread(lines);
  const typed = spread != null && spread < MONO_SPREAD;
  const families = [...new Set(FONTS.filter((f) => typed || !f.mono).map((f) => f.family))];
  const tally = new Map(families.map((fam) => [fam, { votes: 0, total: 0 }]));
  const sample = lines
    .map((_, i) => i)
    .sort((a, b) => lines[b].text.length - lines[a].text.length)
    .slice(0, SAMPLE);
  const pause = () => new Promise((ok) => setTimeout(ok, 0)); // ~1s a page: let the screen move between lines
  for (const i of sample) {
    // one vote per line: a family past half can't be overtaken
    if (Math.max(...[...tally.values()].map((t) => t.votes)) * 2 > sample.length) break;
    await pause();
    const best = []; // per family: its best shape, either weight
    for (const fam of families) {
      best.push(top(fits(i, fam)));
      if (best.length % 4 === 0) await pause();
    }
    best.forEach((r) => (tally.get(r.font.family).total += r.sharp));
    tally.get(top(best).font.family).votes += 1;
  }
  const [family] = [...tally].reduce((a, b) =>
    b[1].votes > a[1].votes || (b[1].votes === a[1].votes && b[1].total > a[1].total) ? b : a,
  );
  const out = [];
  for (const i of lines.keys()) {
    if (i % 8 === 7) await pause();
    out.push(pick(fits(i, family)));
  }
  return out;
}

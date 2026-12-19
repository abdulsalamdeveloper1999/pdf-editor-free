import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, PDFName, PDFDict, decodePDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { cleanImageMark, hasImageMark } from './unmark.js';
import { cleanImageMarks } from './redact.js';
import { savePdf } from './pdf.js';

const dist = new URL('../node_modules/pdfjs-dist/', import.meta.url).pathname;
const nodeDocument = (o) =>
  pdfjs.getDocument({ wasmUrl: `${dist}wasm/`, standardFontDataUrl: `${dist}standard_fonts/`, iccUrl: `${dist}iccs/`, verbosity: 0, ...o });

const W = 700, H = 700;
const PAPER = [255, 255, 255], TINT = [236, 241, 247], INK = [30, 40, 60], RULE = [200, 205, 212];
// a page picture: a tinted row, "text" bars, a light rule, and (if marked) a
// tiled slanted mark at 35% over everything
function page(marked) {
  const px = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, c) => { const i = (y * W + x) * 4; [px[i], px[i + 1], px[i + 2], px[i + 3]] = [...c, 255]; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, y >= 200 && y < 300 ? TINT : PAPER);
  for (let x = 50; x < 650; x++) for (let y = 100; y < 102; y++) set(x, y, RULE);
  for (const y0 of [230, 400, 500]) for (let b = 0; b < 8; b++) for (let y = y0; y < y0 + 14; y++) for (let x = 60 + b * 70; x < 60 + b * 70 + 50; x++) set(x, y, INK);
  if (marked)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const u = (x + 2 * y) % 90, v = (2 * x - y + 2000) % 60;
        if (u < 8 && v < 40) { // short slanted strokes, like letters
          const i = (y * W + x) * 4;
          for (let k = 0; k < 3; k++) px[i + k] = Math.round(px[i + k] * 0.65 + [150, 160, 175][k] * 0.35);
        }
      }
  return px;
}
const at = (px, x, y) => [...px.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)];
const near = (a, b, tol = 6) => a.every((v, k) => Math.abs(v - b[k]) <= tol);
// a pixel under a mark stroke, off the ink: on paper and in the tinted row
const spot = (px, y0, y1, bg) => {
  const clean = page(false);
  for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) if (!near(at(px, x, y), at(clean, x, y), 2) && near(at(clean, x, y), bg, 0)) return [x, y];
};

test('finds a baked-in mark, and none on the same page without it', () => {
  assert.equal(hasImageMark(page(true), W, H), true);
  assert.equal(hasImageMark(page(false), W, H), false);
  assert.equal(cleanImageMark(page(false), W, H), 0);
});

test('paints the mark out from the paper next to it; ink, tint and rules stay', () => {
  const px = page(true);
  const [px1, py1] = spot(px, 0, 90, PAPER);
  const [tx, ty] = spot(px, 205, 225, TINT);
  assert.ok(cleanImageMark(px, W, H) > 0);
  assert.ok(near(at(px, px1, py1), PAPER), `paper under the mark: ${at(px, px1, py1)}`);
  assert.ok(near(at(px, tx, ty), TINT), `tint under the mark: ${at(px, tx, ty)}`);
  assert.ok(near(at(px, 300, 405), INK, 2), 'text stays');
  assert.ok(near(at(px, 333, 100), RULE, 30), `the rule stays: ${at(px, 333, 100)}`);
});

test('the mark is taken off where it crosses the edge of a tinted row, too', () => {
  const px = page(true);
  const clean = page(false);
  cleanImageMark(px, W, H);
  const left = [];
  for (const y0 of [200, 300])
    for (let y = y0 - 8; y < y0 + 8; y++)
      for (let x = 0; x < W; x++) if (!near(at(px, x, y), at(clean, x, y), 8)) left.push([x, y]);
  assert.equal(left.length, 0, `mark left at ${left.slice(0, 3)}`);
});

test('cleanImageMarks rewrites the page image in the PDF', async () => {
  const doc = await PDFDocument.create();
  const pg = doc.addPage([W / 2, H / 2]);
  const rgb = new Uint8Array(W * H * 3);
  const src = page(true);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) [rgb[i], rgb[i + 1], rgb[i + 2]] = [src[j], src[j + 1], src[j + 2]];
  const ctx = doc.context;
  const ref = ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  pg.node.setXObject(PDFName.of('Im0'), ref);
  pg.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(`q ${W / 2} 0 0 ${H / 2} 0 0 cm /Im0 Do Q`)));
  const loaded = await PDFDocument.load(await doc.save());
  const [x, y] = spot(src, 0, 90, PAPER);

  assert.equal(await cleanImageMarks(loaded, 0, { getDocument: nodeDocument }), 1);
  const out = await PDFDocument.load(await savePdf(loaded));
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject'), PDFDict).lookup(PDFName.of('Im0'));
  const data = decodePDFRawStream(xo).decode();
  const i = (y * W + x) * 3;
  assert.ok(near([data[i], data[i + 1], data[i + 2]], PAPER), 'mark gone from the stored pixels');
});

test('on a JPEG page the edge of a tinted band stays, and no JPEG fringe is left where the mark was', async () => {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const [w, h] = [800, 1000];
  const draw = (marked) => {
    const c = createCanvas(w, h), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#eef3f8'; g.fillRect(0, 200, w, 120);
    const img = g.getImageData(0, 0, w, h), px = img.data;
    if (marked)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const u = (x + 2 * y) % 140, v = (2 * x - y + 4000) % 90;
        if (u < 10 && v < 60) { const i = (y * w + x) * 4; for (let k = 0; k < 3; k++) px[i + k] = Math.round(px[i + k] * 0.68 + [150, 160, 175][k] * 0.32); }
      }
    g.putImageData(img, 0, 0);
    return c;
  };
  const decode = async (c) => {
    const d = createCanvas(w, h), g = d.getContext('2d');
    g.drawImage(await loadImage(c.encodeSync('jpeg', 92)), 0, 0);
    return g.getImageData(0, 0, w, h).data;
  };
  const truth = await decode(draw(false)), got = await decode(draw(true));
  assert.ok(cleanImageMark(got, w, h) > 0);
  const L = (p, i) => 0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2];
  // the rows along the band's edges, where the cleaner used to paint the tint white
  let wrong = 0;
  for (const y of [198, 199, 200, 201, 318, 319, 320, 321])
    for (let x = 0; x < w; x++) if (Math.abs(L(got, (y * w + x) * 4) - L(truth, (y * w + x) * 4)) > 6) wrong++;
  assert.ok(wrong < 0.02 * 8 * w, `${wrong} edge pixels off by more than 6 levels`);
  // and the JPEG fringe around the removed strokes doesn't stay behind as specks
  let specks = 0;
  for (let i = 0; i < got.length; i += 4) if (L(truth, i) > 225 && Math.abs(L(got, i) - L(truth, i)) > 6) specks++;
  assert.ok(specks < 0.0008 * w * h, `${specks} paper pixels off by more than 6 levels`);
});

test('cleanImageMarks with a tap cleans only the picture under it', async () => {
  const doc = await PDFDocument.create();
  const pg = doc.addPage([W / 2, H / 2]);
  const src = page(true);
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) [rgb[i], rgb[i + 1], rgb[i + 2]] = [src[j], src[j + 1], src[j + 2]];
  const ctx = doc.context;
  pg.node.setXObject(PDFName.of('Im0'), ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 })));
  pg.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(`q ${W / 2} 0 0 ${H / 4} 0 ${H / 4} cm /Im0 Do Q`))); // the top half of the page
  const loaded = await PDFDocument.load(await doc.save());
  assert.equal(await cleanImageMarks(loaded, 0, { getDocument: nodeDocument, at: { x: 100, y: 40 } }), 0, 'a tap below the picture');
  assert.equal(await cleanImageMarks(loaded, 0, { getDocument: nodeDocument, at: { x: 100, y: 300 } }), 1, 'a tap on it');
});

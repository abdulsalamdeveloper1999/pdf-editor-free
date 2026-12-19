import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString, StandardFonts, decodePDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { analyseWatermarks, removeDetection } from './watermarks.js';
import { removeWatermark } from './redact.js';
import { hasImageMark } from './unmark.js';
import { savePdf } from './pdf.js';

const dist = new URL('../node_modules/pdfjs-dist/', import.meta.url).pathname;
const getDocument = (o) => pdfjs.getDocument({ wasmUrl: `${dist}wasm/`, standardFontDataUrl: `${dist}standard_fonts/`, iccUrl: `${dist}iccs/`, verbosity: 0, ...o });

// ---------- synthetic files ----------

// A page picture: paper, a tinted band and "text" bars; with `marked`, short
// slanted strokes darkened by 35% over everything, like a tiled watermark.
function scan(W, H, marked) {
  const px = new Uint8ClampedArray(W * H * 4).fill(255);
  const set = (x, y, c) => px.set(c, (y * W + x) * 4);
  for (let y = Math.floor(H * 0.3); y < H * 0.42; y++) for (let x = 0; x < W; x++) set(x, y, [236, 241, 247]);
  for (const y0 of [0.33, 0.6, 0.75].map((f) => Math.floor(H * f)))
    for (let b = 0; b < 8; b++) for (let y = y0; y < y0 + 14; y++) for (let x = 60 + b * 70; x < Math.min(W, 110 + b * 70); x++) set(x, y, [30, 40, 60]);
  if (marked)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const u = (x + 2 * y) % 90, v = (2 * x - y + 2000) % 60;
        if (u < 8 && v < 40) {
          const i = (y * W + x) * 4;
          for (let k = 0; k < 3; k++) px[i + k] = Math.round(px[i + k] * 0.65 + [150, 160, 175][k] * 0.35);
        }
      }
  return px;
}
const jpegOf = (px, W, H) => {
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  const img = g.createImageData(W, H);
  img.data.set(px);
  g.putImageData(img, 0, 0);
  return c.encodeSync('jpeg', 95);
};
const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = ~0; for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return ~c >>> 0; };
const png = (w, h, rgba) => {
  const chunk = (t, d) => { const o = Buffer.alloc(12 + d.length); o.writeUInt32BE(d.length, 0); o.write(t, 4, 'ascii'); d.copy(o, 8); o.writeUInt32BE(crc32(o.subarray(4, 8 + d.length)), 8 + d.length); return o; };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgba(x, y), y * (w * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
// a page with Helvetica as /F1, content `src` and extra resources
const rawPage = async (doc, src, res = {}, size = [400, 400]) => {
  const p = doc.addPage(size);
  p.node.setFontDictionary(PDFName.of('F1'), (await doc.embedFont(StandardFonts.Helvetica)).ref);
  for (const [k, v] of Object.entries(res)) p.node.Resources().set(PDFName.of(k), v);
  p.node.set(PDFName.of('Contents'), doc.context.obj([doc.context.register(doc.context.stream(src))]));
  return p;
};
const body = 'BT /F1 11 Tf 40 360 Td (Keep this line of the letter) Tj ET\n';
const words = async (bytes, n) =>
  (await (await (await getDocument({ data: new Uint8Array(bytes) }).promise).getPage(n)).getTextContent()).items.map((i) => i.str).filter((s) => s.trim());
const reload = async (doc) => PDFDocument.load(await savePdf(doc));
const kinds = (r) => r.items.map((i) => i.kind);
// a page rendered by pdf.js, as RGBA
async function render(bytes, n, scale = 1) {
  const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
  const pg = await pdf.getPage(n);
  const vp = pg.getViewport({ scale });
  const { canvas, context } = pdf.canvasFactory.create(vp.width, vp.height);
  await pg.render({ canvasContext: context, canvas, viewport: vp, background: 'white' }).promise;
  return { px: context.getImageData(0, 0, vp.width, vp.height).data, w: vp.width, h: vp.height };
}
const lum = (px, i) => 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2];

// ---------- flattened marks ----------

test('a mark painted into a JPEG page background is found, outlined and cleaned; the JPEG stays byte for byte, text and size stay', async () => {
  const [W, H] = [800, 800];
  const jpeg = jpegOf(scan(W, H, true), W, H);
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const img = ctx.register(ctx.stream(jpeg, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }));
  // the background, then real text drawn over it
  await rawPage(doc, `q 400 0 0 400 0 0 cm /Bg Do Q\n${body}`, { XObject: ctx.obj({ Bg: img }) });
  const saved = await reload(doc);

  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['flattened']);
  const [it] = r.items;
  assert.ok(it.confidence >= 0.6, `confidence ${it.confidence}`);
  assert.deepEqual(it.pages, [0]);
  assert.ok(it.regions[0].length > 10, 'changed areas outlined');
  assert.equal(it.unreliable, null);

  const before = await savePdf(saved);
  assert.equal(await removeDetection(saved, it.spec, { getDocument }), 1);
  const out = await savePdf(saved);
  const after = await PDFDocument.load(out);
  assert.deepEqual(after.getPage(0).getSize(), { width: 400, height: 400 });
  assert.deepEqual(await words(out, 1), ['Keep this line of the letter']);
  // the original JPEG is still in the file, untouched
  const jpegs = after.context.enumerateIndirectObjects().map(([, o]) => o).filter((o) => o.dict?.get(PDFName.of('Filter'))?.toString() === '/DCTDecode');
  assert.equal(jpegs.length, 1);
  assert.ok(Buffer.from(jpegs[0].contents).equals(Buffer.from(jpeg)), 'JPEG bytes unchanged');
  // and the mark is gone where it was drawn: compare a marked paper spot
  const a = await render(before, 1, 2), b = await render(out, 1, 2);
  let darker = 0, fixed = 0;
  for (let y = 0; y < a.h; y += 3)
    for (let x = 0; x < a.w; x += 3) {
      const i = (y * a.w + x) * 4;
      if (lum(a.px, i) < 235 && lum(a.px, i) > 180) { darker++; if (lum(b.px, i) > 240) fixed++; }
    }
  assert.ok(fixed / darker > 0.8, `${fixed} of ${darker} marked paper pixels cleaned`);
  // nothing needs cleaning any more
  assert.deepEqual(kinds(await analyseWatermarks(after, { getDocument })), []);
});

test('a lossless grey scan stays lossless and grey at the same pixel size', async () => {
  const [W, H] = [700, 700];
  const px = scan(W, H, true);
  const grey = new Uint8Array(W * H);
  for (let i = 0; i < grey.length; i++) grey[i] = Math.round(lum(px, i * 4));
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const img = ctx.register(ctx.flateStream(grey, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  await rawPage(doc, 'q 350 0 0 350 0 0 cm /Im0 Do Q', { XObject: ctx.obj({ Im0: img }) }, [350, 350]);
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['flattened']);
  await removeDetection(saved, r.items[0].spec, { getDocument });
  const out = await reload(saved);
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject'), PDFDict).lookup(PDFName.of('Im0'));
  assert.equal(xo.dict.get(PDFName.of('ColorSpace')).toString(), '/DeviceGray');
  assert.equal(xo.dict.get(PDFName.of('Filter')).toString(), '/FlateDecode');
  assert.deepEqual([xo.dict.get(PDFName.of('Width')).asNumber(), xo.dict.get(PDFName.of('Height')).asNumber()], [W, H]);
  assert.equal(decodePDFRawStream(xo).decode().length, W * H);
});

test('a clean scan, and a black-and-white one, report nothing', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const [W, H] = [600, 600];
  const clean = jpegOf(scan(W, H, false), W, H);
  const bits = new Uint8Array((W / 8) * H).fill(0xff);
  const a = ctx.register(ctx.stream(clean, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }));
  const b = ctx.register(ctx.flateStream(bits, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceGray', BitsPerComponent: 1 }));
  await rawPage(doc, 'q 400 0 0 400 0 0 cm /A Do Q', { XObject: ctx.obj({ A: a }) });
  await rawPage(doc, 'q 400 0 0 400 0 0 cm /B Do Q', { XObject: ctx.obj({ B: b }) });
  assert.deepEqual(kinds(await analyseWatermarks(await reload(doc), { getDocument })), []);
});

// ---------- object-level marks ----------

test('repeated see-through logos are one image watermark; the small letterhead logo is not listed', async () => {
  const doc = await PDFDocument.create();
  const ring = await doc.embedPng(png(120, 120, (x, y) => { const r = Math.hypot(x - 60, y - 60); return r > 35 && r < 55 ? [30, 90, 200, 70] : [0, 0, 0, 0]; }));
  const head = await doc.embedPng(png(40, 40, () => [10, 20, 30, 255]));
  for (let i = 0; i < 3; i++) {
    const p = await rawPage(doc, body);
    p.drawImage(head, { x: 10, y: 360, width: 30, height: 30 });
    p.drawImage(ring, { x: 100, y: 100, width: 200, height: 200 });
  }
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['image']);
  const [it] = r.items;
  assert.deepEqual(it.pages, [0, 1, 2]);
  assert.ok(it.confidence >= 0.8, `confidence ${it.confidence}`);
  assert.deepEqual(it.regions[1].map((b) => Math.round(b.left)), [100]);
  assert.equal(await removeDetection(saved, it.spec), 3);
  assert.deepEqual(kinds(await analyseWatermarks(await reload(saved), { getDocument })), []);
});

test('a logo drawn faint as the background and solid as the letterhead: only the faint copies go, by list or by tap', async () => {
  const make = async () => {
    const doc = await PDFDocument.create();
    const logo = await doc.embedPng(png(60, 60, (x, y) => (Math.hypot(x - 30, y - 30) < 25 ? [20, 160, 90, 255] : [0, 0, 0, 0])));
    for (let i = 0; i < 2; i++) {
      const p = await rawPage(doc, body, {}, [400, 500]);
      p.drawImage(logo, { x: 20, y: 440, width: 40, height: 40 });
      for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) p.drawImage(logo, { x: 30 + c * 120, y: 20 + r * 100, width: 70, height: 70, opacity: 0.08 });
    }
    return reload(doc);
  };
  const pictures = async (doc) => {
    const pdf = await getDocument({ data: await doc.save() }).promise;
    return (await (await pdf.getPage(1)).getOperatorList()).fnArray.filter((f) => f === pdfjs.OPS.paintImageXObject).length;
  };
  const saved = await make();
  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['image']);
  assert.equal(r.items[0].regions[0].length, 12, 'the letterhead is not outlined');
  assert.equal(await removeDetection(saved, r.items[0].spec), 24);
  assert.equal(await pictures(saved), 1, 'the letterhead stays');
  const tapped = await make();
  assert.equal(removeWatermark(tapped, 0, 65, 55), 24);
  assert.equal(await pictures(tapped), 1);
});

test('a faint vector watermark on every page is found and removed; table shading and dark artwork are not listed', async () => {
  const doc = await PDFDocument.create();
  const ring = '0.85 g 200 260 m 255 260 300 215 300 160 c 300 105 255 60 200 60 c f\n200 60 m 145 60 100 105 100 160 c 100 215 145 260 200 260 c f\n';
  const src = body + 'q 0.9 g 40 300 150 20 re f 40 280 150 20 re f Q\nq ' + ring + 'Q\nq 0 g 20 20 m 40 40 60 20 80 20 c f Q\n';
  await rawPage(doc, src);
  await rawPage(doc, src);
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved);
  assert.deepEqual(kinds(r), ['vector']);
  assert.deepEqual(r.items[0].pages, [0, 1]);
  assert.equal(r.items[0].oneByOne, true); // solid light shape: could be a logo, kept out of Remove all
  assert.equal(await removeDetection(saved, r.items[0].spec), 2);
  assert.deepEqual(kinds(await analyseWatermarks(await reload(saved))), []);
  assert.deepEqual(await words(await savePdf(saved), 2), ['Keep this line of the letter']);
});

test('diagonal and faint large text are text watermarks; dark chart labels at an angle and grey footers are not', async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i++)
    await rawPage(
      doc,
      body +
        'q 0.8 g BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 80 80 Tm (DRAFT) Tj ET Q\n' +
        'q 0.85 g BT /F1 30 Tf 60 200 Td (INTERNAL) Tj ET Q\n' +
        'q 0.6 g BT /F1 8 Tf 40 20 Td (Page footer) Tj ET Q\n' +
        `BT /F1 9 Tf 0.7071 0.7071 -0.7071 0.7071 300 300 Tm (Q${i + 1} sales) Tj ET\n`,
    );
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved);
  assert.deepEqual(r.items.map((i) => i.label).sort(), ['“DRAFT”, diagonal', '“INTERNAL”, faint']);
  for (const it of r.items) await removeDetection(saved, it.spec);
  assert.deepEqual(await words(await savePdf(saved), 1), ['Keep this line of the letter', 'Page footer', 'Q1 sales']);
});

test('content a PDF tool tagged as a watermark is certain, with its regions outlined', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Watermark') }));
  await rawPage(doc, body + '/OC /MC0 BDC BT /F1 40 Tf 60 200 Td (SAMPLE) Tj ET EMC\n', { Properties: ctx.obj({ MC0: ocg }) });
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved);
  assert.deepEqual(kinds(r), ['tagged']);
  assert.equal(r.items[0].confidence, 0.99);
  assert.ok(r.items[0].regions[0].length >= 6, 'its letters are outlined');
  const cut = [];
  assert.equal(await removeDetection(saved, r.items[0].spec, { cut }), 1);
  assert.ok(cut[0].length >= 6);
  assert.deepEqual(await words(await savePdf(saved), 1), ['Keep this line of the letter']);
});

test('repeated stamp annotations are listed; an approval stamp carries a caution', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  for (let i = 0; i < 2; i++) {
    const p = await rawPage(doc, body);
    p.node.set(PDFName.of('Annots'), ctx.obj([
      ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [100, 100, 300, 200], Name: 'Draft' })),
      ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [300, 20, 390, 60], Name: 'Approved' })),
    ]));
  }
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved);
  const byName = Object.fromEntries(r.items.map((i) => [i.label, i]));
  assert.equal(byName['Stamp “Draft” laid over the page'].caution, null);
  assert.match(byName['Stamp “Approved” laid over the page'].caution, /approval/);
  assert.equal(await removeDetection(saved, byName['Stamp “Draft” laid over the page'].spec), 2);
  const left = saved.getPage(1).node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((ref) => saved.context.lookup(ref).get(PDFName.of('Name')).toString());
  assert.deepEqual(left, ['/Approved']);
});

// ---------- protection ----------

test('status words, fine-line backgrounds and signed files carry a warning', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  let guilloche = 'q 0.7 g 0.3 w\n';
  for (let k = 0; k < 40; k++) guilloche += `${20 + k} 50 m ${60 + k} 150 ${140 - k} 250 ${380 - k} 300 c S\n`;
  await rawPage(doc, body + 'q 0.85 g BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 80 80 Tm (VOID) Tj ET Q\n' + guilloche + 'Q\n');
  const sig = ctx.register(ctx.obj({ FT: 'Sig', T: PDFString.of('Signature1'), V: ctx.obj({ Type: 'Sig' }) }));
  doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [sig] }));
  const r = await analyseWatermarks(await reload(doc));
  assert.equal(r.signed, true);
  const text = r.items.find((i) => i.kind === 'text');
  const lines = r.items.find((i) => i.kind === 'vector');
  assert.match(text.caution, /status or authenticity/);
  assert.match(lines.caution, /security background/);
});

// ---------- speed ----------

test('a 60-page file with a watermark on every page is analysed quickly', async () => {
  const doc = await PDFDocument.create();
  let lines = '';
  for (let k = 0; k < 40; k++) lines += `BT /F1 10 Tf 40 ${380 - k * 9} Td (Line ${k} of the body text on this page) Tj ET\n`;
  for (let i = 0; i < 60; i++) await rawPage(doc, lines + 'q 0.8 g BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 80 80 Tm (DRAFT) Tj ET Q\n');
  const saved = await reload(doc);
  const t = performance.now();
  const r = await analyseWatermarks(saved, { getDocument });
  const ms = performance.now() - t;
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].pages.length, 60);
  assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
});

test('a very faint tiled mark in a page scan is found and cleaned; a see-through seal is left alone', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const [W, H] = [600, 800];
  // paper, a tinted band and text bars, with short strokes only 3.5% darker, tiled over the whole page
  const px = scan(W, H, false);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const u = (x + 2 * y) % 90, v = (2 * x - y + 2000) % 60;
      const i = (y * W + x) * 4;
      if (u < 8 && v < 40 && px[i] === 255 && px[i + 1] === 255) for (let k = 0; k < 3; k++) px[i + k] = 246;
    }
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
  const page = ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  // a 600x600 seal with its own alpha: not a scan
  const seal = ctx.register(ctx.flateStream(new Uint8Array(600 * 600 * 3).fill(10), { Type: 'XObject', Subtype: 'Image', Width: 600, Height: 600, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: ctx.register(ctx.flateStream(new Uint8Array(600 * 600).fill(40), { Type: 'XObject', Subtype: 'Image', Width: 600, Height: 600, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })) }));
  await rawPage(doc, `q ${W} 0 0 ${H} 0 0 cm /A Do Q q 100 0 0 100 100 100 cm /S Do Q`, { XObject: ctx.obj({ A: page, S: seal }) }, [W, H]);
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['flattened']);
  assert.equal(await removeDetection(saved, r.items[0].spec, { getDocument }), 1);
  assert.deepEqual(kinds(await analyseWatermarks(await reload(saved), { getDocument })), []);
});

// the faint tiled scan used by the tests below
function faintScan(W, H, tone = 246) {
  const px = scan(W, H, false);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const u = (x + 2 * y) % 90, v = (2 * x - y + 2000) % 60;
      const i = (y * W + x) * 4;
      if (u < 8 && v < 40 && px[i] === 255 && px[i + 1] === 255) for (let k = 0; k < 3; k++) px[i + k] = tone;
    }
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
  return rgb;
}

test('a scan stored with an all-opaque SMask is still a scan: its faint mark is found and cleaned, the scan is not offered as a picture', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const [W, H] = [600, 800];
  const alpha = ctx.register(ctx.flateStream(new Uint8Array(W * H).fill(255), { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  const page = ctx.register(ctx.flateStream(faintScan(W, H), { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: alpha }));
  await rawPage(doc, `q ${W} 0 0 ${H} 0 0 cm /A Do Q`, { XObject: ctx.obj({ A: page }) }, [W, H]);
  const saved = await reload(doc);
  const r = await analyseWatermarks(saved, { getDocument });
  assert.deepEqual(kinds(r), ['flattened']);
  assert.equal(await removeDetection(saved, r.items[0].spec, { getDocument }), 1);
  assert.deepEqual(kinds(await analyseWatermarks(await reload(saved), { getDocument })), []);
});

test('sensor noise on off-white paper is not a watermark', async () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  for (const [W, H, sigma, paper] of [[600, 800, 3, 235], [600, 800, 5, 245], [1000, 1400, 3, 235]]) {
    const px = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) px.set([paper + gauss() * sigma, paper + gauss() * sigma, paper + gauss() * sigma, 255], i * 4);
    assert.equal(hasImageMark(px, W, H), false, `${W}x${H} sigma ${sigma} paper ${paper}`);
  }
});

test('applyMarks removes each mark and reports what it took', async () => {
  const { applyMarks } = await import('./watermarks.js');
  const { PDFDocument, StandardFonts, degrees, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const p = doc.addPage([400, 400]);
    p.drawText('Body text stays', { x: 40, y: 340, size: 12, font });
    p.drawText('DRAFT', { x: 100, y: 120, size: 60, font, rotate: degrees(45), color: rgb(0.8, 0.8, 0.8) });
  }
  const loaded = await PDFDocument.load(await doc.save());
  const [miss, hit] = await applyMarks(loaded, [{ pageIndex: 0, x: 5, y: 5 }, { pageIndex: 0, x: 120, y: 150 }]);
  assert.equal(miss.n, 0);
  assert.equal(hit.n, 2, 'the slanted word on both pages');
  assert.ok(hit.cut[0]?.length && hit.cut[1]?.length, 'cut boxes per page');
});

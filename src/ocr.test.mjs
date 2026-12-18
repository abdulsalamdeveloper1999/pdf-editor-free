import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { applyOcrEdits, changedWords, linesToItems, mergeOcr, needsOcr, ocrMatchBoxes } from './ocr.js';
import { FONTS } from './fonts.js';

// a 2x viewport over a 300x300 page: pixel (x, y) -> PDF (x/2, 300 - y/2)
const vp = { scale: 2, convertToPdfPoint: (x, y) => [x / 2, 300 - y / 2] };
const bold = FONTS.find((f) => f.family === 'DejaVu Sans' && f.bold);

test('maps an OCR line and its font match to PDF units', () => {
  const line = { text: 'Total: 48\n', bbox: { x0: 100, y0: 200, x1: 300, y1: 236 }, baseline: { y0: 228, y1: 228 } };
  const [good, weak] = [0.99, 0.9].map(
    (score) => linesToItems([line], [{ font: bold, size: 28, x: 98, score }], vp, 3, 0.97)[0],
  );
  assert.equal(good.id, '3-ocr0');
  assert.equal(good.str, 'Total: 48');
  assert.equal(good.fontName, 'DejaVuSans-Bold.ttf');
  assert.deepEqual(good.transform, [14, 0, 0, 14, 49, 186]);
  assert.deepEqual(good.ocr, {
    left: 50, bottom: 182, right: 150, top: 200, x: 49, base: 186, size: 14,
    dir: [1, 0], font: 'DejaVuSans-Bold.ttf', family: 'DejaVu Sans Bold', approx: false,
  });
  assert.equal(weak.ocr.approx, true);
});

test('writes the new text in the matched font; text it has no glyph for fails', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const ocr = { left: 50, bottom: 182, right: 150, top: 200, x: 49, base: 186, size: 14, font: bold.file };
  const loads = [];
  const fontBytes = async (file) => {
    loads.push(file);
    return readFileSync(FONTS.find((f) => f.file === file).src);
  };
  const { bytes, failed } = await applyOcrEdits(await doc.save(), [
    { id: 'a', pageIndex: 0, to: 'Total: 50', ocr },
    { id: 'b', pageIndex: 0, to: '漢字', ocr },
  ], fontBytes);
  assert.deepEqual(failed, ['b']);
  assert.deepEqual(loads, [bold.file]); // embedded once
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  assert.deepEqual(items.map((i) => i.str), ['Total: 50']);
  assert.deepEqual(items[0].transform.slice(4).map(Math.round), [49, 186]);
  const out = await PDFDocument.load(bytes);
  const names = out.context
    .enumerateIndirectObjects()
    .map(([, o]) => o.get?.(PDFName.of('BaseFont'))?.toString())
    .filter(Boolean);
  assert.equal(names.length, 2); // Type0 font + its CID font
  for (const n of names) assert.match(n, /^\/DejaVuSans-Bold/);
});

test('every bundled font can be embedded and written with', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const at = (i) => ({ left: 10, bottom: 10 + i * 14, right: 20, top: 20 + i * 14, x: 10, base: 12 + i * 14, size: 10 });
  const { failed } = await applyOcrEdits(
    await doc.save(),
    FONTS.map((f, i) => ({ id: f.file, pageIndex: 0, to: 'Total: 50', ocr: { ...at(i), font: f.file } })),
    async (file) => readFileSync(FONTS.find((f) => f.file === file).src),
  );
  assert.deepEqual(failed, []);
});

// A scan with some real text on it (an earlier edit, a stamp) still needs OCR
// for the rest; a text page with a small logo doesn't.
test('needsOcr: big images do, small logos do not; mergeOcr skips lines that are real text', async () => {
  const png = createCanvas(20, 20).toBuffer('image/png');
  const page = async (img) => {
    const doc = await PDFDocument.create();
    const p = doc.addPage([400, 400]);
    p.drawImage(await doc.embedPng(png), img);
    p.drawText('Real line', { x: 20, y: 380, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
    const pdf = await pdfjs.getDocument({ data: await doc.save(), verbosity: 0 }).promise;
    const pg = await pdf.getPage(1);
    const items = (await pg.getTextContent()).items.filter((i) => i.str.trim());
    return { pg, items };
  };
  const scan = await page({ x: 0, y: 0, width: 400, height: 400 });
  assert.equal(scan.items.length, 1);
  assert.equal(await needsOcr(scan.pg, scan.items), true);
  const logo = await page({ x: 300, y: 300, width: 60, height: 60 });
  assert.equal(await needsOcr(logo.pg, logo.items), false);
  assert.equal(await needsOcr(logo.pg, []), true);

  const ocr = (str, bottom, top) => ({ str, ocr: { left: 20, right: 120, bottom, top } });
  const merged = mergeOcr(scan.items, [ocr('Real line', 378, 392), ocr('Scanned line', 300, 312)]);
  assert.deepEqual(merged.map((i) => i.str), ['Real line', 'Scanned line']);
});

// /Rotate 90: what reads left-to-right on screen runs up the page in PDF
// units, so the item, the written edit and redaction boxes must run up too.
test('OCR on a /Rotate 90 page follows the rotation', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]).setRotation({ type: 'degrees', angle: 90 });
  const pdf = await pdfjs.getDocument({ data: await doc.save(), verbosity: 0 }).promise;
  const rvp = (await pdf.getPage(1)).getViewport({ scale: 2 }); // 800 x 600 px on screen
  const line = { text: 'Total: 48', bbox: { x0: 100, y0: 200, x1: 300, y1: 236 }, baseline: { y0: 228, y1: 228 } };
  const [it] = linesToItems([line], [{ font: bold, size: 28, x: 100, score: 1 }], rvp, 1, 0.97);
  assert.deepEqual(it.ocr.dir.map(Math.round), [0, 1]);
  assert.deepEqual(it.transform.slice(0, 4).map(Math.round), [0, 14, -14, 0]);
  assert.equal(Math.round(it.ocr.top - it.ocr.bottom), 100); // 200 px long, along y

  const [box] = ocrMatchBoxes(it, 'Total', true);
  assert.equal(Math.round(box.bottom), Math.round(it.ocr.bottom));
  assert.ok(box.top < it.ocr.top && box.right === it.ocr.right);

  const { bytes } = await applyOcrEdits(await doc.save(), [{ id: 'a', pageIndex: 0, to: 'Total: 50', ocr: it.ocr }],
    async (f) => readFileSync(FONTS.find((x) => x.file === f).src));
  const out = await pdfjs.getDocument({ data: bytes, verbosity: 0 }).promise;
  const [t] = (await (await out.getPage(1)).getTextContent()).items.filter((i) => i.str.trim());
  assert.equal(t.str, 'Total: 50');
  assert.deepEqual(t.transform.slice(0, 4).map(Math.round), [0, 14, -14, 0]);
});

test('an OCR edit redraws only the words that changed', () => {
  const box = (left, right) => ({ left, right, bottom: 10, top: 20 });
  const ocr = { words: [{ text: '*', ...box(0, 4) }, { text: 'with', ...box(10, 30) }, { text: 'DELIVEROO.', ...box(40, 100) }] };
  assert.deepEqual(changedWords(ocr, '* with DELIVEROO.', '* with JUST EAT.'), {
    from: 'DELIVEROO.', to: 'JUST EAT.', box: { left: 40, right: 100, bottom: 10, top: 20 },
  });
  assert.equal(changedWords(ocr, '* with DELIVEROO.', '* with DELIVEROO. now'), null); // only added: whole line
  assert.equal(changedWords({}, 'a b', 'a c'), null); // no word boxes
});

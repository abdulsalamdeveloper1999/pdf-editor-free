import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { applyOcrEdits, linesToItems } from './ocr.js';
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
    font: 'DejaVuSans-Bold.ttf', family: 'DejaVu Sans Bold', approx: false,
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

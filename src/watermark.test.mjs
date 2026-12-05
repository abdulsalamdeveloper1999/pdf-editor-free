import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, StandardFonts, degrees, grayscale } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { findWatermark, removeWatermark, wipedBy } from './redact.js';
import { savePdf } from './pdf.js';

const words = async (bytes, n) =>
  (await (await (await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise).getPage(n)).getTextContent()).items
    .map((i) => i.str).filter((s) => s.trim());

test('a tiled watermark goes from every page and form; body text with the same word stays', async () => {
  const doc = await PDFDocument.create();
  const body = await doc.embedFont(StandardFonts.Helvetica);
  const mark = await doc.embedFont(StandardFonts.HelveticaBold);
  const wm = { size: 30, font: mark, rotate: degrees(35), color: grayscale(0.85) };
  const p1 = doc.addPage([400, 400]);
  for (const [x, y] of [[40, 60], [200, 60], [40, 220], [200, 220]]) p1.drawText('CONFIDENTIAL', { x, y, ...wm });
  p1.drawText('Report marked CONFIDENTIAL', { x: 40, y: 360, size: 12, font: body });
  const p2 = doc.addPage([400, 400]);
  p2.drawText('Second page', { x: 40, y: 360, size: 12, font: body });
  // the same watermark inside a form XObject, as stamping tools draw it
  const stamp = await doc.embedPage(p1, { left: 0, bottom: 0, right: 400, top: 300 });
  p2.drawPage(stamp, { x: 0, y: 0 });

  // click inside the first watermark, a little along its baseline
  const a = (35 * Math.PI) / 180;
  const saved = await PDFDocument.load(await doc.save()); // as the app loads it
  const before = await saved.save();
  const cut = [];
  const n = removeWatermark(saved, 0, 40 + Math.cos(a) * 30 - Math.sin(a) * 8, 60 + Math.sin(a) * 30 + Math.cos(a) * 8, cut);
  assert.ok(n >= 8, `removed ${n}`);
  // the editor hides exactly the removed runs from its text layer, on both pages
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(before) }).promise;
  for (const page of [1, 2]) {
    const items = (await (await pdf.getPage(page)).getTextContent()).items.filter((i) => i.str.trim()).map((i) => ({ ...i, page }));
    const kept = items.filter((i) => !wipedBy(i, cut)).map((i) => i.str);
    assert.deepEqual(kept, page === 1 ? ['Report marked CONFIDENTIAL'] : ['Second page', 'Report marked CONFIDENTIAL']);
  }
  const out = await savePdf(saved);
  assert.deepEqual(await words(out, 1), ['Report marked CONFIDENTIAL']);
  // the stamp copied page 1's body line too (clipped off by its box): it stays
  assert.deepEqual(await words(out, 2), ['Second page', 'Report marked CONFIDENTIAL']);
});

test('a click with no text under it removes nothing', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]).drawText('Hello', { x: 20, y: 150, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 100, 20), 0);
  assert.ok(removeWatermark(saved, 0, 24, 153) > 0); // and the same click on the word does
});

test('findWatermark spots slanted repeated text, not a level header on every page, and its point removes it', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const p = doc.addPage([400, 400]);
    p.drawText('ACME LTD', { x: 40, y: 370, size: 14, font });
    for (const y of [60, 220]) p.drawText('DRAFT COPY', { x: 60, y, size: 36, font, rotate: degrees(30), color: grayscale(0.8) });
  }
  const bytes = await doc.save();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const items = [];
  for (const page of [1, 2]) items.push(...(await (await pdf.getPage(page)).getTextContent()).items.map((i) => ({ ...i, page })));
  const found = findWatermark(items);
  assert.deepEqual({ text: found.text, pages: found.pages }, { text: 'DRAFT COPY', pages: 2 });
  const saved = await PDFDocument.load(bytes);
  assert.equal(removeWatermark(saved, found.pageIndex, found.x, found.y), 4);
  assert.deepEqual(await words(await savePdf(saved), 2), ['ACME LTD']);
  // a click where a watermark letter crosses the header picks the watermark
  const draft = await PDFDocument.load(bytes);
  const head = items.find((i) => i.str === 'ACME LTD' && i.page === 1);
  draft.getPages()[0].drawText('DRAFT', { x: 30, y: 340, size: 36, font: await draft.embedFont(StandardFonts.Helvetica), rotate: degrees(30) });
  const crossed = await PDFDocument.load(await draft.save()); // fonts are written on save
  assert.equal(removeWatermark(crossed, 0, head.transform[4] + 3, head.transform[5] + 4), 5);
  assert.deepEqual(await words(await savePdf(crossed), 1), ['ACME LTD']);
  // headers alone, however often they repeat, are no watermark
  assert.equal(findWatermark(items.filter((i) => i.str === 'ACME LTD')), null);
});

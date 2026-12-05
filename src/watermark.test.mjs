import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, StandardFonts, degrees, grayscale } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { removeWatermark } from './redact.js';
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
  const n = removeWatermark(saved, 0, 40 + Math.cos(a) * 30 - Math.sin(a) * 8, 60 + Math.sin(a) * 30 + Math.cos(a) * 8);
  assert.ok(n >= 8, `removed ${n}`);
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

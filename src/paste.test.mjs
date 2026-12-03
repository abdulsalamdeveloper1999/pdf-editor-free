import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { applyPastes } from './paste.js';

test('pastes a copied region as real text at the drop point, clipped to the box', async () => {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const sp = src.addPage([300, 300]);
  sp.drawText('Inside', { x: 50, y: 200, size: 12, font });
  sp.drawText('Outside', { x: 50, y: 50, size: 12, font });

  const dst = await PDFDocument.create();
  dst.addPage([300, 300]);
  const clip = { bytes: await src.save(), pageIndex: 0, box: { left: 40, bottom: 190, right: 140, top: 220 } };
  const out = await applyPastes(await dst.save(), [{ clip, pageIndex: 0, x: 100, y: 10 }]);

  const pdf = await pdfjs.getDocument({ data: new Uint8Array(out) }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  const runs = items.filter((i) => i.str.trim());
  assert.deepEqual(runs.map((i) => i.str), ['Inside']); // text, not pixels
  // source (50,200) is 10,10 inside the box, so it lands at drop point + (10,10)
  assert.deepEqual(runs[0].transform.slice(4).map(Math.round), [110, 20]);
});

test('no pastes leaves the bytes untouched', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.equal(await applyPastes(bytes, []), bytes);
});

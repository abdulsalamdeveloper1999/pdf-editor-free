import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { applyAdditions, corners } from './additions.js';
import { appendPdf, arrangePages } from './pages.js';
import { encryptPdf } from './encrypt.js';

const fontBytes = (f) => readFileSync(`node_modules/dejavu-fonts-ttf/ttf/${f}`);
const open = async (bytes, password) => pdfjs.getDocument({ data: new Uint8Array(bytes), password }).promise;
const words = async (pdf, n) => (await (await pdf.getPage(n)).getTextContent()).items.map((i) => i.str).filter((s) => s.trim());
// a 1x1 red PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

async function blank(n = 1, label = 'Page') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= n; i++) doc.addPage([300, 400]).drawText(`${label} ${i}`, { x: 20, y: 360, size: 12, font });
  return doc.save();
}

test('added text is real text in any script, images and notes land where placed', async () => {
  const out = await applyAdditions(await blank(), [
    { id: 'a', kind: 'text', pageIndex: 0, x: 50, y: 100, size: 14, color: '#cc0000', text: 'Signed: Zoë Ωμέγα Жук', rot: 0 },
    { id: 'x', kind: 'text', pageIndex: 0, x: 50, y: 80, size: 14, color: '#000000', text: '東京', rot: 0 },
    { id: 'b', kind: 'image', pageIndex: 0, x: 10, y: 10, w: 40, h: 20, bytes: PNG, rot: 0 },
    { id: 'c', kind: 'highlight', pageIndex: 0, left: 15, bottom: 355, right: 80, top: 375 },
    { id: 'd', kind: 'comment', pageIndex: 0, x: 200, y: 300, text: 'Check this — ünïcode' },
  ], {}, fontBytes);
  assert.deepEqual(out.failed, ['x']); // no glyphs for it: not written as boxes
  const pdf = await open(out.bytes);
  const page = await pdf.getPage(1);
  const { items } = await page.getTextContent();
  const added = items.find((i) => i.str.includes('Signed'));
  assert.equal(added.str, 'Signed: Zoë Ωμέγα Жук');
  assert.deepEqual(added.transform.slice(4).map(Math.round), [50, 100]);
  const notes = await page.getAnnotations();
  assert.deepEqual(notes.map((a) => a.subtype).sort(), ['Highlight', 'Text']);
  assert.equal(notes.find((a) => a.subtype === 'Text').contentsObj.str, 'Check this — ünïcode');
  const ops = await page.getOperatorList();
  assert.ok(ops.fnArray.includes(pdfjs.OPS.paintImageXObject) || ops.fnArray.includes(pdfjs.OPS.paintInlineImageXObject));
});

test('text added on a turned page reads upright in the view', async () => {
  const doc = await PDFDocument.load(await blank());
  doc.getPage(0).setRotation(degrees(90));
  const out = await applyAdditions(await doc.save(), [
    { id: 'a', kind: 'text', pageIndex: 0, x: 100, y: 100, size: 12, color: '#000000', text: 'Upright', rot: 90 },
  ], {}, fontBytes);
  const page = await (await open(out.bytes)).getPage(1);
  const it = (await page.getTextContent()).items.find((i) => i.str === 'Upright');
  const vp = page.getViewport({ scale: 1 });
  const [a, b] = pdfjs.Util.transform(vp.transform, it.transform);
  assert.ok(a > 0 && Math.abs(b) < 1e-6, `runs left to right on screen: ${a},${b}`);
});

test('image corners follow the view turn', () => {
  const c = corners({ x: 0, y: 0, w: 10, h: 5, rot: 90 });
  assert.deepEqual(c.map((p) => p.map((v) => Math.round(v))), [[0, 0], [0, 10], [-5, 10], [-5, 0]]);
});

test('form values are written and the fields stay fillable', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const form = doc.getForm();
  form.createTextField('name').addToPage(page, { x: 20, y: 200, width: 200, height: 20 });
  form.createCheckBox('agree').addToPage(page, { x: 20, y: 150, width: 15, height: 15 });
  const dd = form.createDropdown('city');
  dd.addOptions(['Lagos', 'Abuja']);
  dd.addToPage(page, { x: 20, y: 100, width: 100, height: 20 });
  const rg = form.createRadioGroup('size');
  rg.addOptionToPage('S', page, { x: 20, y: 50, width: 15, height: 15 });
  rg.addOptionToPage('L', page, { x: 50, y: 50, width: 15, height: 15 });

  const { bytes: out } = await applyAdditions(await doc.save(), [], { name: 'Ade Ọlá', agree: true, city: 'Abuja', size: 'L' }, fontBytes);
  const back = (await PDFDocument.load(out)).getForm();
  assert.equal(back.getTextField('name').getText(), 'Ade Ọlá');
  assert.equal(back.getCheckBox('agree').isChecked(), true);
  assert.deepEqual(back.getDropdown('city').getSelected(), ['Abuja']);
  assert.equal(back.getRadioGroup('size').getSelected(), 'L');
  const annots = await (await (await open(out)).getPage(1)).getAnnotations();
  assert.equal(annots.find((a) => a.fieldName === 'name').fieldValue, 'Ade Ọlá');
  assert.ok(annots.every((a) => !a.readOnly));
});

test('pages are reordered, turned and deleted; deleted text is gone from the file', async () => {
  const out = await arrangePages(await blank(3), [{ i: 2, rot: 90 }, { i: 0, rot: 0 }]);
  const pdf = await open(out);
  assert.equal(pdf.numPages, 2);
  assert.deepEqual(await words(pdf, 1), ['Page 3']);
  assert.equal((await pdf.getPage(1)).rotate, 90);
  assert.deepEqual(await words(pdf, 2), ['Page 1']);
  assert.ok(!Buffer.from(out).toString('latin1').includes('Page 2'));
});

test('merging adds the other file\'s pages, form fields included', async () => {
  const other = await PDFDocument.create();
  const p = other.addPage([300, 300]);
  other.getForm().createTextField('extra').addToPage(p, { x: 10, y: 10, width: 100, height: 20 });
  const out = await appendPdf(await blank(2), await other.save());
  const doc = await PDFDocument.load(out);
  assert.equal(doc.getPageCount(), 3);
  assert.ok(doc.getForm().getFieldMaybe('extra'));
  const { bytes: filled } = await applyAdditions(out, [], { extra: 'merged ok' }, fontBytes);
  assert.equal((await PDFDocument.load(filled)).getForm().getTextField('extra').getText(), 'merged ok');
});

test('a password-protected file opens only with its password', async () => {
  const { bytes: src } = await applyAdditions(await blank(2, 'Secret'), [
    { id: 'd', kind: 'comment', pageIndex: 0, x: 200, y: 300, text: 'note text' },
  ], {}, fontBytes);
  const out = await encryptPdf(src, 'pässwörd 1');
  assert.ok(!Buffer.from(out).toString('latin1').includes('Secret'));
  await assert.rejects(open(out), { name: 'PasswordException' });
  await assert.rejects(open(out, 'wrong'), { name: 'PasswordException' });
  const pdf = await open(out, 'pässwörd 1');
  assert.deepEqual(await words(pdf, 2), ['Secret 2']);
  const notes = await (await pdf.getPage(1)).getAnnotations();
  assert.equal(notes[0].contentsObj.str, 'note text');
});

test('onPage keeps an image on the page: slid in from an edge, shrunk if too big', async () => {
  const { onPage } = await import('./additions.js');
  const view = [0, 0, 600, 800];
  assert.deepEqual(onPage({ x: -50, y: 790, w: 100, h: 40, rot: 0 }, view), { x: 0, y: 760, w: 100, h: 40 });
  assert.deepEqual(onPage({ x: 10, y: 10, w: 100, h: 40, rot: 0 }, view), { x: 10, y: 10, w: 100, h: 40 });
  const big = onPage({ x: 0, y: 0, w: 1200, h: 100, rot: 0 }, view);
  assert.equal(big.w, 600);
  assert.ok(big.x >= 0 && big.x + big.w <= 600 && big.y >= 0);
  // turned 90°: its width runs up the page
  const turned = onPage({ x: 590, y: 700, w: 200, h: 50, rot: 90 }, view);
  assert.ok(turned.y + turned.w <= 800 + 1e-9, JSON.stringify(turned));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, StandardFonts, degrees, grayscale } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { findPictureMark, findWatermark, removeWatermark, wipedBy } from './redact.js';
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

test('a click with no text under it, or on level body text, removes nothing', async () => {
  const doc = await PDFDocument.create();
  const p = doc.addPage([200, 200]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.drawText('Hello', { x: 20, y: 150, size: 12, font });
  p.drawText('DRAFT', { x: 40, y: 60, size: 30, font, rotate: degrees(40) });
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 100, 20), 0);
  assert.equal(removeWatermark(saved, 0, 24, 153), 0); // the letter's own text stays
  assert.equal(await words(await savePdf(saved), 1).then((w) => w.join(' ')), 'Hello DRAFT');
  assert.ok(removeWatermark(saved, 0, 44, 66) > 0); // a slanted word is a watermark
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

test('a watermark inside a form tiled 3 times on a page: found, removed by a click on any copy, every copy leaves the text layer', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const tile = doc.addPage([200, 120]);
  tile.drawText('SAMPLE', { x: 30, y: 20, size: 28, font, rotate: degrees(40) });
  const stamp = await doc.embedPage(tile);
  doc.removePage(0);
  const page = doc.addPage([400, 400]);
  page.drawText('Body text', { x: 20, y: 380, size: 12, font });
  for (const [x, y] of [[0, 0], [200, 0], [0, 200]]) page.drawPage(stamp, { x, y });
  const bytes = await doc.save();
  const items = (await (await (await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise).getPage(1)).getTextContent()).items.map((i) => ({ ...i, page: 1 }));
  const found = findWatermark(items);
  assert.equal(found.text, 'SAMPLE');
  // click the third copy, not the one the walker meets first
  const third = items.filter((i) => i.str === 'SAMPLE').at(-1);
  const t = third.transform;
  const saved = await PDFDocument.load(bytes);
  const cut = [];
  assert.ok(removeWatermark(saved, 0, t[4] + t[0] * 0.15 - t[1] * 0.3, t[5] + t[1] * 0.15 + t[0] * 0.3, cut) > 0);
  assert.deepEqual(items.filter((i) => i.str.trim() && !wipedBy(i, cut)).map((i) => i.str), ['Body text']);
  assert.deepEqual(await words(await savePdf(saved), 1), ['Body text']);
});

test('findWatermark ignores chart labels (all different) and a slightly tilted scan text layer', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  ['Jan', 'Feb', 'Mar', 'Apr', 'May'].forEach((m, i) => page.drawText(m, { x: 40 + i * 60, y: 40, size: 9, font, rotate: degrees(45) }));
  for (let i = 0; i < 4; i++) page.drawText('Invoice total', { x: 40, y: 200 + i * 30, size: 11, font, rotate: degrees(2) });
  const items = (await (await (await pdfjs.getDocument({ data: new Uint8Array(await doc.save()) }).promise).getPage(1)).getTextContent()).items.map((i) => ({ ...i, page: 1 }));
  assert.equal(findWatermark(items), null);
});

test('removes a watermark from a page whose content stream is very large', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  for (let i = 0; i < 6000; i++) page.drawRectangle({ x: i % 400, y: 0, width: 1, height: 1, color: grayscale(0.99) }); // ~400 KB of drawing
  for (const [x, y] of [[40, 60], [200, 60], [40, 220]]) page.drawText('Mr Test', { x, y, size: 20, font, rotate: degrees(30) });
  page.drawText('Body', { x: 40, y: 360, size: 12, font });
  const saved = await PDFDocument.load(await doc.save());
  const a = Math.PI / 6;
  assert.equal(removeWatermark(saved, 0, 40 + 8 * Math.cos(a), 60 + 8 * Math.sin(a) + 4), 3);
  assert.deepEqual(await words(await savePdf(saved), 1), ['Body']);
});

// a w x h PNG of one colour, made with pdf-lib's own PNG reader in mind
import { deflateSync } from 'node:zlib';
const png = (w, h, px) => {
  const n = px.length; // 3: RGB, 4: RGBA
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (buf) => { let c = ~0; for (const x of buf) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return ~c >>> 0; };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = n === 4 ? 6 : 2;
  const raw = Buffer.alloc((w * n + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px, y * (w * n + 1) + 1 + x * n);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
const images = async (bytes, n) => {
  const page = await (await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise).getPage(n);
  const ops = (await page.getOperatorList()).fnArray;
  return ops.filter((f) => f === pdfjs.OPS.paintImageXObject).length;
};

test('a logo picture laid over the page as a watermark goes from every page; other pictures and the text stay', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const logo = png(60, 40, [200, 30, 30]);
  const p1 = doc.addPage([400, 400]);
  p1.drawImage(await doc.embedPng(png(30, 10, [0, 0, 200])), { x: 20, y: 20, width: 60, height: 20 }); // a signature
  p1.drawText('Body text over the mark', { x: 120, y: 200, size: 12, font });
  p1.drawImage(await doc.embedPng(logo), { x: 100, y: 150, width: 200, height: 133, opacity: 0.2 });
  const p2 = doc.addPage([400, 400]);
  p2.drawText('Second page', { x: 40, y: 360, size: 12, font });
  p2.drawImage(await doc.embedPng(logo), { x: 100, y: 150, width: 200, height: 133, opacity: 0.2 }); // its own copy
  const saved = await PDFDocument.load(await doc.save());
  // a click on the text over the logo takes the logo, not the text
  assert.equal(removeWatermark(saved, 0, 130, 204), 2);
  const out = await savePdf(saved);
  assert.equal(await images(out, 1), 1); // the signature stays
  assert.equal(await images(out, 2), 0);
  assert.deepEqual(await words(out, 1), ['Body text over the mark']);
  assert.deepEqual(await words(out, 2), ['Second page']);
});

test('a see-through picture over the whole page is a watermark too; a scan filling the page is left to the image cleaner', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 400]);
  p.drawText('Kept', { x: 40, y: 360, size: 12, font });
  p.drawImage(await doc.embedPng(png(40, 40, [120, 120, 120, 40])), { x: 0, y: 0, width: 400, height: 400 });
  const scan = doc.addPage([400, 400]);
  scan.drawImage(await doc.embedPng(png(40, 40, [250, 250, 250])), { x: 0, y: 0, width: 400, height: 400 });
  const saved = await PDFDocument.load(await doc.save());
  // a click on the text under the overlay takes the overlay
  assert.equal(removeWatermark(saved, 0, 44, 363), 1);
  // no see-through parts: a scan, nothing removed here
  assert.equal(removeWatermark(saved, 1, 200, 200), 0);
  const out = await savePdf(saved);
  assert.equal(await images(out, 1), 0);
  assert.deepEqual(await words(out, 1), ['Kept']);
  assert.equal(await images(out, 2), 1);
});

// a page whose content is `src`, with Helvetica as /F1 and extra resources
import { PDFName, PDFDict, PDFArray, PDFString, decodePDFRawStream } from 'pdf-lib';
const rawPage = async (doc, src, res = {}) => {
  const p = doc.addPage([400, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.node.setFontDictionary(PDFName.of('F1'), font.ref);
  for (const [k, v] of Object.entries(res)) p.node.Resources().set(PDFName.of(k), v);
  p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(src)));
  return p;
};
const content = (doc, i) => {
  const c = doc.getPages()[i].node.Contents();
  const list = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c];
  return list.map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString('latin1')).join('\n');
};
const body = 'BT /F1 12 Tf 40 360 Td (Keep me) Tj ET\n';

test('watermarks a PDF tool tagged as such go wherever the click was: artifact, layer, Acrobat form, annotation', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  // 1. Acrobat-style artifact, level text that a click could never take
  await rawPage(doc, body + '/Artifact <</Subtype /Watermark /Type /Pagination>> BDC q 0.8 g BT /F1 48 Tf 1 0 0 1 60 200 Tm (SAMPLE) Tj ET Q EMC\n');
  // 2. a layer named Watermark
  const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Watermark') }));
  await rawPage(doc, body + '/OC /MC0 BDC BT /F1 48 Tf 60 200 Td (DRAFT) Tj ET EMC\n', { Properties: ctx.obj({ MC0: ocg }) });
  // 3. Acrobat's Add Watermark form, drawn with Do
  const form = ctx.register(ctx.stream('BT /F1 40 Tf 10 10 Td (COPY) Tj ET', {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 80],
    PieceInfo: ctx.obj({ ADBE_CompoundType: ctx.obj({ Private: 'Watermark' }) }),
    Resources: doc.getPages()[0].node.Resources(),
  }));
  await rawPage(doc, body + 'q 1 0 0 1 50 150 cm /Fm0 Do Q\n', { XObject: ctx.obj({ Fm0: form }) });
  // 4. a watermark annotation
  const p4 = await rawPage(doc, body);
  p4.node.set(PDFName.of('Annots'), ctx.obj([ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Watermark', Rect: [0, 0, 400, 400] }))]));
  const saved = await PDFDocument.load(await doc.save());
  const before = await saved.save();
  assert.deepEqual(await words(before, 1), ['Keep me', 'SAMPLE']);
  const cut = [];
  assert.equal(removeWatermark(saved, 0, 5, 5, cut), 4); // a click on nothing in particular
  // their letters leave the editor's text layer, on every page
  const src = await pdfjs.getDocument({ data: new Uint8Array(before) }).promise;
  for (const page of [1, 2, 3]) {
    const items = (await (await src.getPage(page)).getTextContent()).items.filter((i) => i.str.trim()).map((i) => ({ ...i, page }));
    assert.deepEqual(items.filter((i) => !wipedBy(i, cut)).map((i) => i.str), ['Keep me'], `text layer ${page}`);
  }
  const out = await savePdf(saved);
  for (const n of [1, 2, 3, 4]) assert.deepEqual(await words(out, n), ['Keep me'], `page ${n}`);
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(out) }).promise;
  assert.equal((await (await pdf.getPage(4)).getAnnotations()).length, 0);
  assert.equal(removeWatermark(await PDFDocument.load(out), 0, 5, 5), 0); // nothing left
});

test('a watermark drawn as faint shapes goes from every page; table shading in the same grey, and dark shapes, stay', async () => {
  const doc = await PDFDocument.create();
  // a ring of two curves, light grey, then a dark logo curve and a light table cell
  const ring = '0.85 g 200 260 m 255 260 300 215 300 160 c 300 105 255 60 200 60 c f\n200 60 m 145 60 100 105 100 160 c 100 215 145 260 200 260 c f\n';
  const page = body + 'q 0.85 g 40 300 150 20 re f Q\n' + 'q ' + ring + 'Q\n' + 'q 0 g 20 20 m 40 40 60 20 80 20 c f Q\n';
  await rawPage(doc, page);
  await rawPage(doc, page);
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 50, 310), 0); // the table cell: straight lines only
  assert.equal(removeWatermark(saved, 0, 50, 25), 0); // the dark logo
  assert.equal(removeWatermark(saved, 0, 200, 250), 2); // the ring, on both pages
  for (const i of [0, 1]) {
    const c = content(saved, i);
    assert.ok(!c.includes('255 260 300 215'), `ring gone from page ${i + 1}`);
    assert.ok(c.includes('40 300 150 20 re f') && c.includes('20 20 m 40 40'), 'cell and dark logo stay');
  }
  assert.deepEqual(await words(await savePdf(saved), 1), ['Keep me']);
});

test('faint level text is a watermark; dark text in the same font and size stays', async () => {
  const doc = await PDFDocument.create();
  const mark = 'q 0.8 g BT /F1 12 Tf 150 200 Td (CONFIDENTIAL) Tj ET Q\n';
  await rawPage(doc, body + mark + 'BT /F1 12 Tf 40 100 Td (Also kept) Tj ET\n');
  await rawPage(doc, body + mark);
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 44, 363), 0); // dark text: nothing
  assert.equal(removeWatermark(saved, 0, 155, 203), 2);
  const out = await savePdf(saved);
  assert.deepEqual(await words(out, 1), ['Keep me', 'Also kept']);
  assert.deepEqual(await words(out, 2), ['Keep me']);
});

test('a stamp annotation used as a watermark goes from every page; other annotations stay', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  for (let i = 0; i < 2; i++) {
    const p = await rawPage(doc, body);
    p.node.set(PDFName.of('Annots'), ctx.obj([
      ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [100, 100, 300, 200], Name: 'Draft' })),
      ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 355, 100, 375] })),
    ]));
  }
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 150, 150), 2);
  for (const i of [0, 1]) {
    const kinds = saved.getPages()[i].node.lookup(PDFName.of('Annots')).asArray().map((r) => saved.context.lookup(r).get(PDFName.of('Subtype')).toString());
    assert.deepEqual(kinds, ['/Link']);
  }
});

test('a pattern-filled overlay and a picture written into the content are watermarks too', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const pattern = ctx.register(ctx.stream('0.9 g 0 0 m 10 10 l 10 0 l f', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: ctx.obj({}) }));
  await rawPage(doc, body + 'q /Pattern cs /P1 scn 50 50 300 250 re f Q\n', { Pattern: ctx.obj({ P1: pattern }) });
  const inline = 'q 100 0 0 100 150 150 cm BI /W 2 /H 2 /BPC 8 /CS /G ID \x80\x90\xa0\xb0 EI Q\n';
  await rawPage(doc, body + inline);
  await rawPage(doc, body + inline);
  const saved = await PDFDocument.load(await doc.save());
  assert.equal(removeWatermark(saved, 0, 100, 100), 1);
  assert.ok(!content(saved, 0).includes('/P1 scn 50 50 300 250 re f'));
  assert.equal(removeWatermark(saved, 1, 200, 200), 2);
  for (const i of [1, 2]) assert.ok(!content(saved, i).includes(' ID '), `inline picture gone from page ${i + 1}`);
  assert.deepEqual(await words(await savePdf(saved), 2), ['Keep me']);
});

test('the banner finds a see-through picture laid over every page, not a small letterhead logo', async () => {
  const doc = await PDFDocument.create();
  const logo = await doc.embedPng(png(40, 40, [30, 90, 200, 255]));
  const mark = await doc.embedPng(png(60, 60, [30, 90, 200, 60]));
  for (let i = 0; i < 3; i++) {
    const p = doc.addPage([400, 400]);
    p.drawImage(logo, { x: 10, y: 350, width: 40, height: 40 });
    if (i) p.drawImage(mark, { x: 50, y: 50, width: 300, height: 300 });
  }
  const saved = await PDFDocument.load(await doc.save());
  const found = findPictureMark(saved);
  assert.deepEqual([found.pages, found.pageIndex, found.x, found.y], [2, 1, 200, 200]);
  assert.equal(removeWatermark(saved, found.pageIndex, found.x, found.y), 2);
  assert.equal(findPictureMark(saved), null);
  for (const n of [1, 2, 3]) assert.equal(await images(await savePdf(saved), n), 1); // the letterhead logo stays
});

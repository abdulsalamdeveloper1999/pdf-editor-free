import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, PDFHexString, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { redact } from './redact.js';
import { applyPastes } from './paste.js';
import { savePdf } from './pdf.js';

const dist = new URL('../node_modules/pdfjs-dist/', import.meta.url).pathname;
const nodeDocument = (o) =>
  pdfjs.getDocument({ wasmUrl: `${dist}wasm/`, standardFontDataUrl: `${dist}standard_fonts/`, iccUrl: `${dist}iccs/`, verbosity: 0, ...o });
const SECRET_HEX = Buffer.from('SECRET').toString('hex').toUpperCase();

// every stream in the file, decoded, as text: the secret must not be in any
async function leaks(bytes) {
  const doc = await PDFDocument.load(bytes);
  const found = [];
  for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream)) continue;
    let t;
    try {
      t = Buffer.from(decodePDFRawStream(o).decode()).toString('latin1');
    } catch {
      continue;
    }
    if (t.includes('SECRET') || t.toUpperCase().includes(SECRET_HEX)) found.push(ref.toString());
  }
  return found;
}

async function items(bytes) {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  return items.filter((i) => i.str.trim()).map((i) => ({ str: i.str, x: +i.transform[4].toFixed(2) }));
}

async function textDoc() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 120]);
  page.drawText('Name SECRET here', { x: 20, y: 60, size: 12, font });
  return { doc, font };
}

test('cuts the glyphs under the box out of the file; the rest of the line stays put', async () => {
  const { doc, font } = await textDoc();
  const loaded = await PDFDocument.load(await doc.save());
  const x0 = 20 + font.widthOfTextAtSize('Name ', 12);
  const x1 = x0 + font.widthOfTextAtSize('SECRET', 12);
  const { failed } = await redact(loaded, [{ id: 'b', pageIndex: 0, left: x0 - 0.5, right: x1 - 0.5, bottom: 55, top: 75 }]);
  assert.deepEqual(failed, []);
  const bytes = await savePdf(loaded);
  assert.deepEqual(await leaks(bytes), []);
  const text = (await items(bytes)).map((i) => i.str).join('|');
  assert.doesNotMatch(text, /SECRET|S|C|R|T/);
  assert.match(text, /Name/);
  assert.match(text, /here/);
  const here = (await items(bytes)).find((i) => i.str.includes('here'));
  assert.ok(here, 'here survives');
});

test('text in a pasted region (a Form XObject) is cut too', async () => {
  const { doc } = await textDoc();
  const bytes0 = await doc.save();
  const clip = { bytes: bytes0, pageIndex: 0, box: { left: 10, bottom: 50, right: 300, top: 80 } };
  const pasted = await applyPastes(bytes0, [{ clip, pageIndex: 0, x: 20, y: 10 }]);
  const loaded = await PDFDocument.load(pasted);
  // the original line and its pasted copy (moved down by 50)
  const { failed } = await redact(loaded, [
    { id: 'a', pageIndex: 0, left: 0, right: 400, bottom: 55, top: 75 },
    { id: 'b', pageIndex: 0, left: 0, right: 400, bottom: 5, top: 30 },
  ]);
  assert.deepEqual(failed, []);
  const out = await savePdf(loaded);
  assert.deepEqual(await leaks(out), []);
  assert.deepEqual(await items(out), []);
});

test('blackens the image pixels under the box, and only those', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const ctx = doc.context;
  const W = 10;
  const H = 10;
  const img = ctx.register(
    ctx.flateStream(new Uint8Array(W * H * 3).fill(255), {
      Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8,
    }),
  );
  page.node.setXObject(PDFName.of('Im1'), img);
  page.pushOperators(...[]);
  const src = 'q 100 0 0 100 0 0 cm /Im1 Do Q';
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))));
  const loaded = await PDFDocument.load(await doc.save());
  // top-left quarter of the image: x 0-50, y 50-100
  const { failed } = await redact(loaded, [{ id: 'b', pageIndex: 0, left: 0, right: 50, bottom: 50, top: 100 }]);
  assert.deepEqual(failed, []);
  const out = await PDFDocument.load(await savePdf(loaded));
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject')).lookup(PDFName.of('Im1'));
  const px = decodePDFRawStream(xo).decode();
  const at = (x, y) => px[(y * W + x) * 3];
  assert.equal(at(0, 0), 0); // top-left: black
  assert.equal(at(4, 4), 0);
  assert.equal(at(5, 0), 255); // top-right: untouched
  assert.equal(at(0, 5), 255); // bottom-left: untouched
});

test('a JPEG with no decoder, or text in an unknown font, fails its box instead of passing', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const ctx = doc.context;
  const jpg = ctx.register(ctx.stream(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
    Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode',
  }));
  page.node.setXObject(PDFName.of('Im1'), jpg);
  const src = 'q 50 0 0 50 0 0 cm /Im1 Do Q BT /F9 12 Tf 100 150 Td (SECRET) Tj ET';
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))));
  const loaded = await PDFDocument.load(await doc.save());
  const { failed } = await redact(loaded, [
    { id: 'img', pageIndex: 0, left: 10, right: 20, bottom: 10, top: 20 },
    { id: 'txt', pageIndex: 0, left: 120, right: 130, bottom: 145, top: 160 },
    { id: 'clear', pageIndex: 0, left: 150, right: 190, bottom: 10, top: 20 },
  ]);
  assert.deepEqual(failed.sort(), ['img', 'txt']);
});

test('annotations in the box are removed', async () => {
  const { doc } = await textDoc();
  const page = doc.getPage(0);
  const ctx = doc.context;
  const note = (x) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [x, 60, x + 10, 70], Contents: 'SECRET note' }));
  page.node.set(PDFName.of('Annots'), ctx.obj([note(100), note(300)]));
  const loaded = await PDFDocument.load(await doc.save());
  await redact(loaded, [{ id: 'b', pageIndex: 0, left: 90, right: 120, bottom: 0, top: 120 }]);
  const out = await PDFDocument.load(await savePdf(loaded));
  assert.equal(out.getPage(0).node.Annots().size(), 1);
});

test('a pasted region carries no hidden copy of the rest of its source page', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 200]);
  page.drawText('Signature', { x: 20, y: 150, size: 12, font });
  page.drawText('SECRET', { x: 20, y: 40, size: 12, font });
  const bytes = await doc.save();
  const clip = { bytes, pageIndex: 0, box: { left: 10, bottom: 140, right: 200, top: 170 } };
  const out = await applyPastes(bytes, [{ clip, pageIndex: 0, x: 200, y: 80 }]);
  // redact the original SECRET; the paste must not still hold one
  const loaded = await PDFDocument.load(out);
  await redact(loaded, [{ id: 'b', pageIndex: 0, left: 0, right: 150, bottom: 30, top: 60 }]);
  const final = await savePdf(loaded);
  assert.deepEqual(await leaks(final), []);
  assert.deepEqual((await items(final)).map((i) => i.str).sort(), ['Signature', 'Signature']);
});

test('palette images and PNG-predicted images are wiped too', async () => {
  const { deflateSync } = await import('node:zlib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([100, 100]);
  const ctx = doc.context;
  const W = 4;
  const H = 4;
  // RGB with PNG "Up" predictor rows, all white
  const raw = [];
  for (let y = 0; y < H; y++) raw.push(2, ...new Array(W * 3).fill(y ? 0 : 255));
  const png = ctx.register(ctx.stream(deflateSync(Uint8Array.from(raw)), {
    Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8,
    Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Colors: 3, Columns: W },
  }));
  const pal = ctx.register(ctx.flateStream(new Uint8Array(W * H).fill(1), {
    Type: 'XObject', Subtype: 'Image', Width: W, Height: H, BitsPerComponent: 8,
    ColorSpace: ctx.obj(['Indexed', 'DeviceRGB', 1, PDFHexString.of('000000ffffff')]),
  }));
  page.node.setXObject(PDFName.of('Q'), pal);
  page.node.setXObject(PDFName.of('P'), png);
  const src = 'q 100 0 0 100 0 0 cm /P Do /Q Do Q';
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))));
  const loaded = await PDFDocument.load(await doc.save());
  const { failed } = await redact(loaded, [{ id: 'b', pageIndex: 0, left: 0, right: 50, bottom: 0, top: 100 }]);
  assert.deepEqual(failed, []);
  const out = await PDFDocument.load(await savePdf(loaded));
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject')).lookup(PDFName.of('P'));
  assert.equal(xo.dict.get(PDFName.of('DecodeParms')), undefined);
  const px = decodePDFRawStream(xo).decode();
  assert.deepEqual([...px.subarray(0, 12)], [0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 255]); // row 0: left half wiped
  assert.equal(px[3 * W * 3 + 9], 255); // last row, last pixel untouched
  const q = out.getPage(0).node.Resources().lookup(PDFName.of('XObject')).lookup(PDFName.of('Q'));
  assert.deepEqual([...decodePDFRawStream(q).decode().subarray(0, 4)], [0, 0, 1, 1]); // palette index wiped
});

test('findText boxes exactly the matched letters, across runs, lines and forms', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 200]);
  page.drawText('Acct 1234-5678 ok', { x: 20, y: 150, size: 12, font });
  // "1234-" and "5678" drawn as separate runs with a pen move, no space char
  page.drawText('ref 1234-', { x: 20, y: 120, size: 12, font });
  page.drawText('5678', { x: 20 + font.widthOfTextAtSize('ref 1234-', 12), y: 120, size: 12, font });
  const bytes = await doc.save();
  const clip = { bytes, pageIndex: 0, box: { left: 10, bottom: 140, right: 300, top: 170 } };
  const pasted = await applyPastes(bytes, [{ clip, pageIndex: 0, x: 10, y: 40 }]); // a copy at y≈50
  const loaded = await PDFDocument.load(pasted);
  const { findText } = await import('./redact.js');
  const { boxes, unplaced } = findText(loaded, '1234-5678', false);
  assert.equal(unplaced, 0);
  assert.equal(boxes.length, 3);
  const { failed } = await redact(loaded, boxes.map((b, i) => ({ ...b, id: i })));
  assert.deepEqual(failed, []);
  const out = await savePdf(loaded);
  const left = (await items(out)).map((i) => i.str.trim()).filter(Boolean).sort();
  assert.deepEqual(left, ['Acct', 'Acct', 'ok', 'ok', 'ref']);
});

test('a JPEG 2000 image (only pdf.js can decode it) is re-drawn with the box wiped', async () => {
  const { readFileSync } = await import('node:fs');
  const doc = await PDFDocument.create();
  const page = doc.addPage([64, 32]);
  const ctx = doc.context;
  // 64x32: white, with a red block at x 40-56, y 8-24
  const jpx = ctx.register(ctx.stream(readFileSync(new URL('./fixtures/block.jp2', import.meta.url)), {
    Type: 'XObject', Subtype: 'Image', Width: 64, Height: 32, Filter: 'JPXDecode',
  }));
  page.node.setXObject(PDFName.of('J'), jpx);
  const src = 'q 64 0 0 32 0 0 cm /J Do Q';
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))));
  const loaded = await PDFDocument.load(await doc.save());
  const box = [{ id: 'b', pageIndex: 0, left: 0, right: 32, bottom: 0, top: 32 }];
  assert.deepEqual((await redact(loaded, box)).failed, ['b']); // no pdf.js given: refuse
  const again = await PDFDocument.load(await doc.save());
  const { failed } = await redact(again, box, { getDocument: nodeDocument });
  assert.deepEqual(failed, []);
  const out = await PDFDocument.load(await savePdf(again));
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject')).lookup(PDFName.of('J'));
  assert.equal(String(xo.dict.get(PDFName.of('Filter'))), '/FlateDecode');
  const px = decodePDFRawStream(xo).decode();
  const at = (x, y) => [...px.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];
  assert.deepEqual(at(10, 16), [0, 0, 0]); // left half: wiped
  const [r, g, b] = at(48, 16); // the red block, decoded from the JPX: kept
  assert.ok(r > 150 && g < 60 && b < 60, `red kept, got ${[r, g, b]}`);
  assert.ok(at(60, 2).every((v) => v > 240)); // white kept
});

test('scrubStrings takes the text out of bookmarks, info, comments and XMP', async () => {
  const { scrubStrings, REDACTED } = await import('./redact.js');
  const { PDFHexString: Hex, PDFString: Str } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  doc.setTitle('Contract for Jane Roe');
  const ctx = doc.context;
  const outline = ctx.register(ctx.obj({ Title: Hex.fromText('Jane Roe — page 1'), Count: 0 }));
  doc.catalog.set(PDFName.of('Outlines'), ctx.obj({ Type: 'Outlines', First: outline, Last: outline, Count: 1 }));
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 5, 5], Contents: Str.of('call jane roe') }))]));
  doc.catalog.set(PDFName.of('Metadata'), ctx.register(ctx.stream('<x:xmpmeta><dc:creator>Jane Roe</dc:creator></x:xmpmeta>', { Type: 'Metadata', Subtype: 'XML' })));
  const loaded = await PDFDocument.load(await doc.save());
  assert.equal(scrubStrings(loaded, 'jane roe', false), 4);
  const out = await PDFDocument.load(await savePdf(loaded));
  assert.equal(out.getTitle(), `Contract for ${REDACTED}`);
  const raw = Buffer.from(await savePdf(out)).toString('latin1');
  assert.doesNotMatch(raw, /Jane|jane/);
  for (const [, o] of out.context.enumerateIndirectObjects())
    if (o instanceof PDFRawStream) assert.doesNotMatch(Buffer.from(decodePDFRawStream(o).decode()).toString('utf8'), /Jane/);
});

/* ---------- from the independent review ---------- */

const streamOf = (doc, src) => doc.context.register(doc.context.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0))));

test('review 2: the alpha (SMask) of an image is wiped too', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([100, 100]);
  const ctx = doc.context;
  const smask = ctx.register(ctx.flateStream(new Uint8Array(16).fill(255), { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  const img = ctx.register(ctx.flateStream(new Uint8Array(48), { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: smask }));
  page.node.setXObject(PDFName.of('I'), img);
  page.node.set(PDFName.of('Contents'), streamOf(doc, 'q 100 0 0 100 0 0 cm /I Do Q'));
  const loaded = await PDFDocument.load(await doc.save());
  const { failed } = await redact(loaded, [{ id: 'b', pageIndex: 0, left: 0, right: 100, bottom: 0, top: 100 }]);
  assert.deepEqual(failed, []);
  const out = await PDFDocument.load(await savePdf(loaded));
  const xo = out.getPage(0).node.Resources().lookup(PDFName.of('XObject')).lookup(PDFName.of('I'));
  assert.deepEqual([...decodePDFRawStream(xo.dict.lookup(PDFName.of('SMask'))).decode()], new Array(16).fill(0));
});

test('review 3: a form field value goes from its appearance stream too', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]);
  const form = doc.getForm();
  const f = form.createTextField('name');
  f.setText('SECRET VALUE');
  f.addToPage(doc.getPage(0), { x: 20, y: 100, width: 200, height: 20 });
  const loaded = await PDFDocument.load(await doc.save());
  const { scrubStrings } = await import('./redact.js');
  assert.ok(scrubStrings(loaded, 'SECRET', true) > 0);
  assert.deepEqual(await leaks(await savePdf(loaded)), []);
});

test('review 4: a deleted note leaves no copy reachable through its popup', async () => {
  const { doc } = await textDoc();
  const ctx = doc.context;
  const note = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [100, 60, 110, 70], Contents: PDFHexString.fromText('SECRET note') }));
  const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [300, 60, 390, 110], Parent: note }));
  ctx.lookup(note).set(PDFName.of('Popup'), popup);
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([note, popup]));
  const loaded = await PDFDocument.load(await doc.save());
  await redact(loaded, [{ id: 'b', pageIndex: 0, left: 90, right: 120, bottom: 0, top: 50 }, { id: 'c', pageIndex: 0, left: 90, right: 120, bottom: 55, top: 75 }]);
  const raw = Buffer.from(await savePdf(loaded)).toString('latin1');
  assert.doesNotMatch(raw, new RegExp(Buffer.from('SECRET', 'utf16le').swap16().toString('hex'), 'i'));
  assert.doesNotMatch(raw, /SECRET/);
});

test('review 5: justified (Tw) text and spaced runs are still found', async () => {
  const { doc } = await textDoc();
  const page = doc.getPage(0);
  const fontKey = [...page.node.Resources().lookup(PDFName.of('Font')).keys()][0].toString();
  page.node.set(PDFName.of('Contents'), streamOf(doc, `BT ${fontKey} 10 Tf 3 Tw 20 100 Td (John Smith paid) Tj ET`));
  const loaded = await PDFDocument.load(await doc.save());
  const { findText } = await import('./redact.js');
  assert.ok(findText(loaded, 'John Smith', true).boxes.length >= 1);
});

test('review 5b: glyphs with no known character make the page "could not search", not "no matches"', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const ctx = doc.context;
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Mystery', FirstChar: 65, LastChar: 90, Widths: new Array(26).fill(600),
    Encoding: ctx.obj({ Type: 'Encoding', Differences: [65, 'A'] }) }));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font } }));
  page.node.set(PDFName.of('Contents'), streamOf(doc, 'BT /F1 12 Tf 20 100 Td (SECRET) Tj ET'));
  const loaded = await PDFDocument.load(await doc.save());
  const { findText } = await import('./redact.js');
  assert.equal(findText(loaded, 'SECRET', true).unplaced, 1);
});

test('review 7: a search box does not cut the line below at normal leading', async () => {
  const { doc } = await textDoc();
  const page = doc.getPage(0);
  const fontKey = [...page.node.Resources().lookup(PDFName.of('Font')).keys()][0].toString();
  page.node.set(PDFName.of('Contents'), streamOf(doc, `BT ${fontKey} 10 Tf 12 TL 20 100 Td (SECRET) Tj T* (KEEPME) Tj ET`));
  const loaded = await PDFDocument.load(await doc.save());
  const { findText } = await import('./redact.js');
  const { boxes } = findText(loaded, 'SECRET', true);
  await redact(loaded, boxes.map((b, i) => ({ ...b, id: i })));
  assert.deepEqual((await items(await savePdf(loaded))).map((i) => i.str.trim()).filter(Boolean), ['KEEPME']);
});

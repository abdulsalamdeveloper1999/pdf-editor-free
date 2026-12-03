import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { inFolder, redactInPdf, replaceInPdf } from './batch.js';

const getDocument = (o) => pdfjs.getDocument({ ...o, verbosity: 0 });
async function pdfWith(...lines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 200]);
  lines.forEach((l, i) => page.drawText(l, { x: 20, y: 150 - i * 20, size: 12, font }));
  return doc.save();
}
async function text(bytes) {
  const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  return items.map((i) => i.str).filter((s) => s.trim());
}

test('replaces every match in a PDF, case-insensitively unless asked', async () => {
  const r = await replaceInPdf(await pdfWith('Due 2025', 'year 2025, again 2025'), { find: '2025', replace: '2026', matchCase: false }, { getDocument });
  assert.equal(r.found, 3);
  assert.equal(r.written, 2); // two runs changed
  assert.deepEqual(await text(r.bytes), ['Due 2026', 'year 2026, again 2026']);
  const none = await replaceInPdf(await pdfWith('ACME'), { find: 'acme', replace: 'x', matchCase: true }, { getDocument });
  assert.equal(none.bytes, null);
});

// a FileSystemDirectoryHandle stand-in over a Map
function folder(files) {
  const sub = new Map();
  const dir = (store) => ({
    async *entries() {
      for (const [name, data] of store) yield [name, data instanceof Map ? { kind: 'directory' } : { kind: 'file', getFile: async () => new Blob([data]) }];
    },
    async getDirectoryHandle(name) {
      if (!store.has(name)) store.set(name, sub);
      return dir(store.get(name));
    },
    async getFileHandle(name) {
      return { createWritable: async () => ({ write: async (b) => store.set(name, b), close: async () => {} }) };
    },
  });
  return { handle: dir(files), sub };
}

test('a folder: changed copies go to edited/, unmatched and broken files are reported', async () => {
  const files = new Map([
    ['a.pdf', await pdfWith('Old Street 1')],
    ['b.PDF', await pdfWith('nothing here')],
    ['broken.pdf', new Uint8Array([1, 2, 3])],
    ['notes.txt', new Uint8Array([1])],
  ]);
  const { handle, sub } = folder(files);
  const seen = [];
  const opts = { find: 'Old Street', replace: 'New Road', matchCase: true };
  const n = await inFolder(handle, 'edited', (b) => replaceInPdf(b, opts, { getDocument }), (r) => seen.push(r));
  assert.equal(n, 3);
  assert.deepEqual(seen.map((r) => [r.name, r.found ?? 'error']), [['a.pdf', 1], ['b.PDF', 0], ['broken.pdf', 'error']]);
  assert.deepEqual([...sub.keys()], ['a.pdf']);
  assert.deepEqual(await text(sub.get('a.pdf')), ['New Road 1']);
  assert.equal(files.get('a.pdf').length > 0, true); // original left alone
});

test('redacts every match in a PDF; reports scanned pages it could not search', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([400, 200]).drawText('IBAN DE89 3704 and DE89 3704 again', { x: 20, y: 150, size: 12, font });
  doc.addPage([400, 200]); // a page with no text layer, like a scan
  const r = await redactInPdf(await doc.save(), { find: 'de89 3704', matchCase: false }, { getDocument });
  assert.equal(r.found, 2);
  assert.equal(r.failed, 0);
  assert.equal(r.scanned, 1);
  assert.deepEqual(await text(r.bytes), ['IBAN', 'and', 'again']);
});

test('with OCR, scanned pages are searched too (replace and redact)', async () => {
  const { readFileSync } = await import('node:fs');
  const { FONTS } = await import('./fonts.js');
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]); // "scanned": no text layer
  const bytes = await doc.save();
  const line = (n) => ({
    id: `${n}-ocr0`, page: n, str: 'Ref OCR-77 ok', transform: [14, 0, 0, 14, 49, 186], width: 100, fontName: 'DejaVuSans.ttf',
    ocr: { left: 50, bottom: 182, right: 150, top: 200, x: 49, base: 186, size: 14, font: 'DejaVuSans.ttf', family: 'DejaVu Sans', approx: false },
  });
  const tools = {
    getDocument,
    ocrPage: async (_pg, n) => ({ items: [line(n)] }),
    fontBytes: async (file) => readFileSync(FONTS.find((f) => f.file === file).src),
  };
  const rep = await replaceInPdf(bytes, { find: 'OCR-77', replace: 'OCR-78', matchCase: true }, tools);
  assert.deepEqual([rep.found, rep.written, rep.ocred, rep.scanned], [1, 1, 1, 0]);
  assert.deepEqual(await text(rep.bytes), ['Ref OCR-78 ok']);
  const red = await redactInPdf(bytes, { find: 'ocr-77', matchCase: false }, tools);
  assert.deepEqual([red.found, red.failed, red.ocred], [1, 0, 1]);
  assert.ok(red.bytes);
});

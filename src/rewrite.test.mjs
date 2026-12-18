import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, PDFDict, PDFName, PDFString, StandardFonts, decodePDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { applyEdits } from './rewrite.js';

async function runsOf(bytes) {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  return items
    .filter((i) => i.str?.trim())
    .map((i) => ({ str: i.str, size: +Math.hypot(i.transform[2], i.transform[3]).toFixed(2) }));
}

async function docWithText(line) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  doc.addPage([400, 120]).drawText(line, { x: 20, y: 60, size: 13, font });
  return PDFDocument.load(await doc.save());
}

test('replaces the text and leaves font and size alone', async () => {
  const doc = await docWithText('Acme Corp bills Acme Corp');
  const { bytes, failed } = await applyEdits(doc, [
    { id: 'a', pageIndex: 0, from: 'Acme Corp bills Acme Corp', to: 'Globex Ltd bills Globex Ltd' },
  ]);
  assert.deepEqual(failed, []);
  const runs = await runsOf(bytes);
  assert.equal(runs[0].str, 'Globex Ltd bills Globex Ltd');
  assert.equal(runs[0].size, 13); // unchanged
  // the original characters are gone, not painted over
  assert.equal(runs.filter((r) => r.str.includes('Acme')).length, 0);
});

test('handles a match spanning a kerned TJ array', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 120]);
  page.drawText('seed', { x: 0, y: 0, size: 1, font }); // puts the font in Resources
  const ctx = page.node.context;
  const key = [...page.node.Resources().lookup(PDFName.of('Font'), PDFDict).keys()][0];
  const src = `BT ${key.toString()} 14 Tf 20 60 Td [(Ac) -35 (me ) 18 (Corp) -10 ( here)] TJ ET`;
  page.node.set(
    PDFName.of('Contents'),
    ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))),
  );
  const loaded = await PDFDocument.load(await doc.save());
  const { bytes, failed } = await applyEdits(loaded, [
    { id: 'a', pageIndex: 0, from: 'Acme Corp', to: 'Globex Ltd' },
  ]);
  assert.deepEqual(failed, []);
  const text = (await runsOf(bytes)).map((r) => r.str).join('');
  assert.match(text, /Globex Ltd here/);
});

test('reports edits the font cannot encode instead of mangling them', async () => {
  const doc = await docWithText('Total due now');
  const { bytes, failed } = await applyEdits(doc, [
    { id: 'bad', pageIndex: 0, from: 'Total due now', to: '合計 now' },
  ]);
  assert.deepEqual(failed, ['bad']);
  assert.equal((await runsOf(bytes))[0].str, 'Total due now'); // left untouched
});

test('reports a run it cannot find', async () => {
  const doc = await docWithText('Hello');
  const { failed } = await applyEdits(doc, [
    { id: 'x', pageIndex: 0, from: 'Not in this file', to: 'y' },
  ]);
  assert.deepEqual(failed, ['x']);
});

test('keeps a longer replacement inside the space it had', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 100]);
  page.drawText('1', { x: 100, y: 50, size: 11, font }); // narrow cell
  page.drawText('4500', { x: 200, y: 50, size: 11, font }); // next column
  const loaded = await PDFDocument.load(await doc.save());

  const { bytes, failed } = await applyEdits(loaded, [
    {
      id: 'a',
      pageIndex: 0,
      from: '1',
      to: '200,000,000.00 USD',
      geom: { x: 100, size: 11, pageRight: 400, neighbours: [200] },
    },
  ]);
  assert.deepEqual(failed, []);

  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const runs = (await (await pdf.getPage(1)).getTextContent()).items.filter((i) => i.str?.trim());
  const edited = runs.find((r) => r.str.includes('200,000,000.00'));
  assert.ok(edited, 'replacement is on the page');
  assert.equal(+Math.hypot(edited.transform[2], edited.transform[3]).toFixed(1), 11); // size untouched
  const next = runs.find((r) => r.transform[4] >= 199 && r.str.includes('4500'));
  if (next) assert.ok(edited.transform[4] + edited.width <= next.transform[4] + 0.5, 'does not reach the next column');
});

test('leaves a replacement that already fits alone', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([400, 100]).drawText('1', { x: 100, y: 50, size: 11, font });
  const loaded = await PDFDocument.load(await doc.save());
  const { bytes } = await applyEdits(loaded, [
    { id: 'a', pageIndex: 0, from: '1', to: '27', geom: { x: 100, size: 11, pageRight: 400, neighbours: [300] } },
  ]);
  const raw = Buffer.from(bytes).toString('latin1');
  assert.ok(!raw.includes('Tz'), 'no squeeze when there is room');
});

// A right-aligned column: every amount shares a right edge, nothing else.
async function rightAlignedDoc(values, right = 250) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 300]);
  values.forEach((v, i) => {
    page.drawText('Label', { x: 30, y: 260 - i * 30, size: 12, font });
    page.drawText(v, { x: right - font.widthOfTextAtSize(v, 12), y: 260 - i * 30, size: 12, font });
  });
  return { doc: await PDFDocument.load(await doc.save()), right };
}

function geomFor(runs, it, view) {
  const size = Math.hypot(it.transform[2], it.transform[3]);
  const x = it.transform[4];
  const y = it.transform[5];
  let onLeft = 0;
  let onRight = 0;
  for (const o of runs) {
    if (o === it) continue;
    if (Math.abs(o.transform[4] - x) <= 1) onLeft += 1;
    if (Math.abs(o.transform[4] + o.width - (x + it.width)) <= 1) onRight += 1;
  }
  const sameLine = runs.filter((o) => o !== it && Math.abs(o.transform[5] - y) <= size * 0.35);
  return {
    x, size, rightAligned: onRight > onLeft, pageRight: view[2],
    leftLimit: sameLine.map((o) => o.transform[4] + o.width).filter((r) => r <= x + 0.5)
      .reduce((a, b) => Math.max(a, b), view[0]),
    neighbours: sameLine.map((o) => o.transform[4]).sort((a, b) => a - b),
  };
}

async function editInColumn(values, target, to) {
  const { doc, right } = await rightAlignedDoc(values);
  const probe = await pdfjs.getDocument({ data: await doc.save() }).promise;
  const page = await probe.getPage(1);
  const runs = (await page.getTextContent()).items.filter((i) => i.str?.trim());
  const it = runs.find((r) => r.str === target);
  const fresh = await PDFDocument.load(await (await rightAlignedDoc(values)).doc.save());
  const { bytes, failed } = await applyEdits(fresh, [
    { id: 'a', pageIndex: 0, from: target, to, geom: geomFor(runs, it, page.view) },
  ]);
  assert.deepEqual(failed, []);
  const after = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const got = (await (await after.getPage(1)).getTextContent()).items.filter((i) => i.str?.trim());
  // a squeezed run can read back merged with its label, so match on the tail
  const reloaded = await PDFDocument.load(bytes);
  const stream = decodePDFRawStream(reloaded.getPages()[0].node.Contents()).decode();
  return {
    run: got.find((r) => r.str.endsWith(to)),
    right,
    ops: Buffer.from(stream).toString('latin1'),
  };
}

const VALUES = ['225.00', '9.00', '14.00', '8.00', '10.00', '6.92', '20.00'];

test('a longer value in a right-aligned column keeps its right edge', async () => {
  const { run, right } = await editInColumn(VALUES, '9.00', '200.00');
  assert.ok(run, 'replacement is on the page');
  assert.ok(Math.abs(run.transform[4] + run.width - right) < 1, `right edge held at ${right}`);
  assert.equal(+Math.hypot(run.transform[2], run.transform[3]).toFixed(1), 12);
});

test('a shorter value keeps its right edge too', async () => {
  const { run, right } = await editInColumn(VALUES, '225.00', '7.00');
  assert.ok(Math.abs(run.transform[4] + run.width - right) < 1);
});

test('a value with no room left is squeezed, not spilled', async () => {
  const { run, right, ops } = await editInColumn(VALUES, '9.00', '999,888,777,666,555,444,333,222.00');
  assert.ok(run, 'replacement is on the page');
  assert.ok(Math.abs(run.transform[4] + run.width - right) < 1, 'still ends at the column edge');
  assert.ok(/ Tz\b/.test(ops), 'squeezed rather than spilled past the column');
  assert.equal(+Math.hypot(run.transform[2], run.transform[3]).toFixed(1), 12, 'size untouched');
});

// A Form XObject carrying its own /F1 that is NOT the page's /F1. If the font
// map cache is keyed on the name alone, the XObject's text gets encoded with
// the page font's character codes and is silently written wrong.
test('does not reuse the page font for a Form XObject of the same name', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 120]);
  const ctx = doc.context;
  const helv = await doc.embedFont(StandardFonts.Helvetica);

  // a CID font with no ToUnicode — deliberately one the engine must refuse
  const cid = ctx.obj({
    Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'NoMap',
    CIDSystemInfo: ctx.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }),
  });
  const unusable = ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type0', BaseFont: 'NoMap', Encoding: 'Identity-H',
    DescendantFonts: ctx.obj([ctx.register(cid)]),
  }));

  const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const form = ctx.register(ctx.flateStream(bytes('BT /F1 12 Tf 20 30 Td (FORM) Tj ET'), {
    Type: 'XObject', Subtype: 'Form', BBox: ctx.obj([0, 0, 300, 120]),
    Resources: ctx.obj({ Font: ctx.obj({ F1: unusable }) }), // same name, other font
  }));
  page.node.set(PDFName.of('Resources'), ctx.obj({
    Font: ctx.obj({ F1: helv.ref }),
    XObject: ctx.obj({ X0: form }),
  }));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(
    bytes('BT /F1 12 Tf 20 60 Td (PAGE) Tj ET\nq /X0 Do Q'),
  )));

  const loaded = await PDFDocument.load(await doc.save());
  const { bytes: out, failed } = await applyEdits(loaded, [
    { id: 'page', pageIndex: 0, from: 'PAGE', to: 'PGE' },
    { id: 'form', pageIndex: 0, from: 'FORM', to: 'FIRM' },
  ]);

  // the page run uses a font we understand, so it is rewritten
  assert.ok(!failed.includes('page'), 'page run should be editable');
  // the XObject run does not, so it must be refused rather than mis-encoded
  assert.deepEqual(failed, ['form']);

  const text = Buffer.from(out).toString('latin1');
  assert.ok(!/FIRM/.test(text), 'must not have written into the unusable font');
});

test('a longer edit to sideways text is not squeezed against the page edge', async () => {
  const { PDFDocument, StandardFonts, degrees } = await import('pdf-lib');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { readPage, writeEdits, editFor } = await import('./edits.js');
  const doc = await PDFDocument.create();
  const p = doc.addPage([595, 842]);
  p.drawText('Sideways margin note', { x: 540, y: 300, size: 12, font: await doc.embedFont(StandardFonts.Helvetica), rotate: degrees(90) });
  const bytes = await doc.save();
  const pg = await (await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise).getPage(1);
  const page = await readPage(pg, 1);
  const { bytes: out } = await writeEdits(bytes, [editFor(page.items[0], page, 'Sideways note changed')]);
  const pg2 = await (await pdfjs.getDocument({ data: out, verbosity: 0 }).promise).getPage(1);
  const [t] = (await pg2.getTextContent()).items.filter((i) => i.str.trim());
  assert.equal(t.str, 'Sideways note changed');
  assert.deepEqual(t.transform.slice(0, 4).map(Math.round), [0, 12, -12, 0]);
});

test('edits a line whose bullet is WinAnsi 0x7F and keeps its double space', async () => {
  // as some generators write it, and as pdf.js reports it: "• Example use / XYZ"
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 120]);
  page.drawText('seed', { x: 0, y: 0, size: 1, font });
  const ctx = page.node.context;
  const key = [...page.node.Resources().lookup(PDFName.of('Font'), PDFDict).keys()][0];
  const src = `BT ${key.toString()} 8 Tf 1 0 0 1 20 60 Tm (\\177  Example use / XYZ) Tj ET`;
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0)))));
  const loaded = await PDFDocument.load(await doc.save());
  const { bytes, failed } = await applyEdits(loaded, [
    { id: 'a', pageIndex: 0, from: '• Example use / XYZ', to: '• Example use / JUST EAT' },
  ]);
  assert.deepEqual(failed, []);
  assert.match((await runsOf(bytes)).map((r) => r.str).join(''), /Example use \/ JUST EAT/);
  const out = await PDFDocument.load(bytes);
  const stream = Buffer.from(decodePDFRawStream(out.getPages()[0].node.Contents()).decode()).toString('latin1');
  assert.match(stream, /<(7f|95)20204578616d706c6520757365202f204a55535420454154>/i); // bullet, then both spaces kept
});

test('reports a letter the font subset left out instead of printing it with no width', async () => {
  // subsets list every code in range; unused letters (here J) have width 0
  const doc = await docWithText('with DELIVEROO.');
  const fonts = doc.getPages()[0].node.Resources().lookup(PDFName.of('Font'), PDFDict);
  const f = fonts.lookup([...fonts.keys()][0], PDFDict);
  f.set(PDFName.of('FirstChar'), doc.context.obj(32));
  f.set(PDFName.of('Widths'), doc.context.obj(Array.from({ length: 95 }, (_, i) => (i + 32 === 74 ? 0 : 500))));
  const { failed } = await applyEdits(doc, [
    { id: 'j', pageIndex: 0, from: 'with DELIVEROO.', to: 'with JUST EAT.' },
    { id: 'ok', pageIndex: 0, from: 'with DELIVEROO.', to: 'with DELIVERED.' },
  ]);
  assert.deepEqual(failed, ['j']);
});

test('a letter the subset left out: the run leaves the text and is redrawn in a bundled font', async () => {
  const { readFileSync } = await import('node:fs');
  const { writeEdits } = await import('./edits.js');
  const { FONTS } = await import('./fonts.js');
  const doc = await docWithText('DELIVEROO.');
  const fonts = doc.getPages()[0].node.Resources().lookup(PDFName.of('Font'), PDFDict);
  const f = fonts.lookup([...fonts.keys()][0], PDFDict);
  f.set(PDFName.of('FirstChar'), doc.context.obj(32));
  f.set(PDFName.of('Widths'), doc.context.obj(Array.from({ length: 95 }, (_, i) => (i + 32 === 74 ? 0 : 600))));
  const src = await doc.save();
  const pdf = await pdfjs.getDocument({ data: src.slice() }).promise;
  const [it] = (await (await pdf.getPage(1)).getTextContent()).items;
  const r = await writeEdits(src, [{ id: 'j', pageIndex: 0, from: it.str, to: 'JUST EAT.', transform: it.transform, width: it.width }],
    async (file) => readFileSync(FONTS.find((x) => x.file === file).src));
  assert.deepEqual(r.failed, []);
  assert.ok(r.redrawn.j);
  const runs = (await runsOf(r.bytes)).map((x) => x.str).join('|');
  assert.match(runs, /JUST EAT\./);
  assert.doesNotMatch(runs, /DELIVEROO/); // gone from the text, not just covered
});

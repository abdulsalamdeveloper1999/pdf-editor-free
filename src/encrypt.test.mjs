import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFParser,
  PDFRawStream,
  PDFStream,
  PDFString,
  PDFWriter,
  StandardFonts,
} from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { decryptPdf, encryptPdf } from './encrypt.js';

const dist = new URL('../node_modules/pdfjs-dist/', import.meta.url).pathname;
const textOf = async (bytes) => {
  const doc = await pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${dist}standard_fonts/`, verbosity: 0 }).promise;
  return (await (await doc.getPage(1)).getTextContent()).items.map((i) => i.str).join('');
};
const sample = async (opts) => {
  const d = await PDFDocument.create();
  d.addPage().drawText('Hello secret', { font: await d.embedFont(StandardFonts.Helvetica) });
  d.setTitle('My Title');
  return d.save(opts);
};

test('decryptPdf opens files made by encryptPdf', async () => {
  const out = await decryptPdf(await encryptPdf(await sample(), 'pässword'), 'pässword');
  const doc = await PDFDocument.load(out); // throws if still encrypted
  assert.equal(doc.context.trailerInfo.Encrypt, undefined);
  assert.equal(doc.getTitle(), 'My Title');
  assert.equal(await textOf(out), 'Hello secret');
});

test('decryptPdf rejects a wrong password', async () => {
  const enc = await encryptPdf(await sample(), 'right');
  await assert.rejects(decryptPdf(enc, 'wrong'), { code: 'badPassword' });
  await assert.rejects(decryptPdf(enc, ''), { code: 'badPassword' });
});

test('decryptPdf refuses RC4 / AES-128 files', async () => {
  const d = await PDFDocument.create();
  d.addPage();
  d.context.trailerInfo.Encrypt = d.context.register(
    d.context.obj({ Filter: 'Standard', V: 2, R: 3, Length: 128, P: -4, O: PDFHexString.of('00'), U: PDFHexString.of('00') }),
  );
  await assert.rejects(decryptPdf(await d.save(), 'x'), { code: 'unsupported' });
});

// An R5 file (as older Acrobat writes) with object streams and separate user
// and owner passwords, built here because encryptPdf makes neither.
async function r5WithObjectStreams(plain, user, owner) {
  const s = globalThis.crypto.subtle;
  const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
  const cat = (...p) => Uint8Array.from(p.flatMap((x) => [...x]));
  const aes = async (k, iv, d) =>
    new Uint8Array(await s.encrypt({ name: 'AES-CBC', iv }, await s.importKey('raw', k, 'AES-CBC', false, ['encrypt']), d));
  const sha = async (d) => new Uint8Array(await s.digest('SHA-256', d));
  const hex = (b) => PDFHexString.of(Buffer.from(b).toString('hex'));
  const utf8 = (t) => new TextEncoder().encode(t);
  // keep object streams packed so they can be encrypted whole
  class Raw extends PDFParser {
    async parseIndirectObject() {
      const start = this.bytes.offset();
      const ref = this.parseIndirectObjectHeader();
      this.skipWhitespaceAndComments();
      const o = this.parseObject();
      if (!(o instanceof PDFRawStream) || o.dict.lookup(PDFName.of('Type')) !== PDFName.of('ObjStm')) {
        this.bytes.moveTo(start);
        return super.parseIndirectObject();
      }
      this.skipWhitespaceAndComments();
      this.matchKeyword([...utf8('endobj')]);
      this.context.assign(ref, o);
      return ref;
    }
  }
  const ctx = await new Raw(plain).parseDocument();
  const key = rand(32);
  const [a, b, c, e] = [rand(8), rand(8), rand(8), rand(8)];
  const U = cat(await sha(cat(utf8(user), a)), a, b);
  const UE = (await aes(await sha(cat(utf8(user), b)), new Uint8Array(16), key)).slice(0, 32);
  const O = cat(await sha(cat(utf8(owner), c, U)), c, e);
  const OE = (await aes(await sha(cat(utf8(owner), e, U)), new Uint8Array(16), key)).slice(0, 32);
  const enc = async (x) => {
    const iv = rand(16);
    return cat(iv, await aes(key, iv, x));
  };
  const strings = async (o) => {
    const items = o instanceof PDFDict ? o.entries() : o instanceof PDFArray ? o.asArray().map((v, i) => [i, v]) : [];
    for (const [k, v] of items)
      if (v instanceof PDFString || v instanceof PDFHexString) o.set(k, hex(await enc(v.asBytes())));
      else await strings(v);
  };
  let objStms = 0;
  for (const [ref, o] of ctx.enumerateIndirectObjects()) {
    if (!(o instanceof PDFStream)) {
      await strings(o);
      continue;
    }
    if (o.dict.lookup(PDFName.of('Type')) === PDFName.of('ObjStm')) objStms++;
    await strings(o.dict);
    const x = await enc(o.getContents());
    o.dict.set(PDFName.of('Length'), PDFNumber.of(x.length));
    ctx.assign(ref, PDFRawStream.of(o.dict, x));
  }
  assert.ok(objStms > 0);
  ctx.trailerInfo.Encrypt = ctx.register(
    ctx.obj({
      Filter: 'Standard', V: 5, R: 5, Length: 256, P: -4,
      CF: { StdCF: { AuthEvent: 'DocOpen', CFM: 'AESV3', Length: 32 } }, StmF: 'StdCF', StrF: 'StdCF',
      O: hex(O), U: hex(U), OE: hex(OE), UE: hex(UE), Perms: hex(rand(16)),
    }),
  );
  return PDFWriter.forContext(ctx, 50).serializeToBuffer();
}

test('decryptPdf opens R5 files with object streams, by user or owner password', async () => {
  const enc = await r5WithObjectStreams(await sample({ useObjectStreams: true }), 'user', 'owner');
  await assert.rejects(PDFDocument.load(enc), /encrypted/);
  for (const pw of ['user', 'owner']) {
    const out = await decryptPdf(enc, pw);
    assert.equal((await PDFDocument.load(out)).getTitle(), 'My Title');
    assert.equal(await textOf(out), 'Hello secret');
  }
  await assert.rejects(decryptPdf(enc, 'nope'), { code: 'badPassword' });
});

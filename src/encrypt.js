import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFStream, PDFString } from "pdf-lib";

// Password-protects a PDF with AES-256 (PDF 2.0 standard security, revision 6),
// using the platform's WebCrypto. The password is needed to open the file;
// once open, nothing is restricted.
// ponytail: password used as raw UTF-8 (no SASLprep); fine unless it has
// unusual Unicode spacing/compatibility characters.

const subtle = globalThis.crypto.subtle;
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};
const hexOf = (b) => PDFHexString.of([...b].map((x) => x.toString(16).padStart(2, "0")).join(""));
const ZERO_IV = new Uint8Array(16);

// AES-CBC. WebCrypto always pads; for whole-block input without padding, the
// extra pad block is simply cut off.
async function aes(key, iv, data, pad = true) {
  const k = await subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
  const out = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, k, data));
  return pad ? out : out.slice(0, data.length);
}
const sha = async (bits, data) => new Uint8Array(await subtle.digest(`SHA-${bits}`, data));

// ISO 32000-2, algorithm 2.B
async function hash(pw, salt, udata) {
  let k = await sha(256, cat(pw, salt, udata));
  for (let round = 0; ; round++) {
    const block = cat(pw, k, udata);
    const e = await aes(k.slice(0, 16), k.slice(16, 32), cat(...Array(64).fill(block)), false);
    const mod = e.slice(0, 16).reduce((a, b) => a + b, 0) % 3; // 16-byte big-endian number mod 3
    k = await sha([256, 384, 512][mod], e);
    if (round >= 63 && e.at(-1) <= round - 31) break;
  }
  return k.slice(0, 32);
}

export async function encryptPdf(bytes, password) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const pw = new TextEncoder().encode(password).slice(0, 127);
  const none = new Uint8Array(0);

  const key = rand(32);
  const [uvs, uks, ovs, oks] = [rand(8), rand(8), rand(8), rand(8)];
  const U = cat(await hash(pw, uvs, none), uvs, uks);
  const UE = await aes(await hash(pw, uks, none), ZERO_IV, key, false);
  // same password as owner: whoever can open it has full rights
  const O = cat(await hash(pw, ovs, U), ovs, oks);
  const OE = await aes(await hash(pw, oks, U), ZERO_IV, key, false);
  const P = -4; // every permission
  const perms = cat(new Uint8Array(new Int32Array([P]).buffer), [0xff, 0xff, 0xff, 0xff], [84, 97, 100, 98], rand(4)); // "Tadb"
  const Perms = await aes(key, ZERO_IV, perms, false); // one block: CBC with a zero IV is ECB

  const enc = async (data) => {
    const iv = rand(16);
    return cat(iv, await aes(key, iv, data));
  };
  const strings = async (o) => {
    if (o instanceof PDFDict)
      for (const [k, v] of o.entries())
        if (v instanceof PDFString || v instanceof PDFHexString) o.set(k, hexOf(await enc(v.asBytes())));
        else await strings(v);
    else if (o instanceof PDFArray)
      for (let i = 0; i < o.size(); i++) {
        const v = o.get(i);
        if (v instanceof PDFString || v instanceof PDFHexString) o.set(i, hexOf(await enc(v.asBytes())));
        else await strings(v);
      }
  };

  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream) {
      if (obj.dict.get(PDFName.of("Type"))?.toString() === "/XRef") continue;
      await strings(obj.dict);
      const data = await enc(obj.getContents());
      obj.dict.set(PDFName.of("Length"), PDFNumber.of(data.length));
      ctx.assign(ref, PDFRawStream.of(obj.dict, data));
    } else await strings(obj);
  }

  ctx.trailerInfo.Encrypt = ctx.register(
    ctx.obj({
      Filter: "Standard",
      V: 5,
      R: 6,
      Length: 256,
      P,
      CF: { StdCF: { AuthEvent: "DocOpen", CFM: "AESV3", Length: 32 } },
      StmF: "StdCF",
      StrF: "StdCF",
      O: hexOf(O),
      U: hexOf(U),
      OE: hexOf(OE),
      UE: hexOf(UE),
      Perms: hexOf(Perms),
    }),
  );
  const id = hexOf(rand(16));
  ctx.trailerInfo.ID = ctx.obj([id, id]);
  return doc.save({ useObjectStreams: false });
}

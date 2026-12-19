import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObjectStreamParser,
  PDFParser,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  PDFWriter,
} from "pdf-lib";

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
// AES-CBC decrypt. WebCrypto always expects PKCS#7 padding; for unpadded
// whole-block input, append the block that decrypts to a full pad block.
async function unaes(key, iv, data, pad = true) {
  if (!pad) data = cat(data, await aes(key, data.slice(-16), new Uint8Array(16).fill(16), false));
  const k = await subtle.importKey("raw", key, "AES-CBC", false, ["decrypt"]);
  return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, k, data));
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

const fail = (code, msg) => Object.assign(new Error(msg), { code });
const bytesOf = (o) => (o instanceof PDFString || o instanceof PDFHexString ? o.asBytes() : new Uint8Array(0));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const ENDOBJ = [...new TextEncoder().encode("endobj")];

// pdf-lib unpacks object streams while parsing, which fails on encrypted ones.
// This parser keeps them whole, so they can be decrypted and unpacked after.
class RawParser extends PDFParser {
  async parseIndirectObject() {
    const start = this.bytes.offset();
    const ref = this.parseIndirectObjectHeader();
    this.skipWhitespaceAndComments();
    const object = this.parseObject();
    if (object instanceof PDFRawStream && object.dict.lookup(PDFName.of("Type")) === PDFName.of("ObjStm")) {
      this.skipWhitespaceAndComments();
      this.matchKeyword(ENDOBJ);
      this.context.assign(ref, object);
      return ref;
    }
    this.bytes.moveTo(start);
    return super.parseIndirectObject();
  }
}

// Opens an AES-256 (V5, R5/R6) password-protected PDF with the user or owner
// password and returns it unencrypted. Errors carry .code "badPassword" or
// "unsupported" (RC4, AES-128, other handlers).
// ponytail: per-stream /Crypt filters are not handled, only StmF/StrF.
export async function decryptPdf(bytes, password) {
  const ctx = await new RawParser(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).parseDocument();
  const encRef = ctx.trailerInfo.Encrypt;
  const E = ctx.lookup(encRef);
  if (!(E instanceof PDFDict)) throw fail("unsupported", "No encryption dictionary");
  const num = (k) => E.lookup(PDFName.of(k))?.asNumber?.();
  const name = (o) => o?.decodeText?.() ?? o?.toString().slice(1);
  const R = num("R");
  if (name(E.lookup(PDFName.of("Filter"))) !== "Standard" || num("V") !== 5 || (R !== 5 && R !== 6))
    throw fail("unsupported", "Only AES-256 encryption is supported");

  const [U, O, UE, OE] = ["U", "O", "UE", "OE"].map((k) => bytesOf(E.lookup(PDFName.of(k))));
  const pw = new TextEncoder().encode(password).slice(0, 127);
  const h = (salt, udata) => (R === 5 ? sha(256, cat(pw, salt, udata)) : hash(pw, salt, udata));
  const u48 = U.slice(0, 48);
  let key;
  if (same(await h(U.slice(32, 40), new Uint8Array(0)), U.slice(0, 32)))
    key = await unaes(await h(U.slice(40, 48), new Uint8Array(0)), ZERO_IV, UE.slice(0, 32), false);
  else if (same(await h(O.slice(32, 40), u48), O.slice(0, 32)))
    key = await unaes(await h(O.slice(40, 48), u48), ZERO_IV, OE.slice(0, 32), false);
  else throw fail("badPassword", "Wrong password");

  // no filter, Identity, or a CFM of None means "not encrypted"
  const encrypted = (f) => {
    const n = name(E.lookup(PDFName.of(f)));
    if (!n || n === "Identity") return false;
    return name(E.lookup(PDFName.of("CF"))?.lookup?.(PDFName.of(n))?.lookup?.(PDFName.of("CFM"))) !== "None";
  };
  const doStm = encrypted("StmF");
  const doStr = encrypted("StrF");
  const skipMeta = E.lookup(PDFName.of("EncryptMetadata"))?.asBoolean?.() === false;

  const dec = async (data) => {
    if (data.length < 32) return data;
    const iv = data.slice(0, 16);
    try {
      return await unaes(key, iv, data.slice(16));
    } catch {
      return unaes(key, iv, data.slice(16), false); // bad padding from some writers: keep the bytes
    }
  };
  const strings = async (o) => {
    if (o instanceof PDFDict)
      for (const [k, v] of o.entries())
        if (v instanceof PDFString || v instanceof PDFHexString) o.set(k, hexOf(await dec(v.asBytes())));
        else await strings(v);
    else if (o instanceof PDFArray)
      for (let i = 0; i < o.size(); i++) {
        const v = o.get(i);
        if (v instanceof PDFString || v instanceof PDFHexString) o.set(i, hexOf(await dec(v.asBytes())));
        else await strings(v);
      }
  };

  const objStms = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (ref === encRef || obj === E) continue;
    if (obj instanceof PDFStream) {
      const type = obj.dict.get(PDFName.of("Type"));
      if (type === PDFName.of("XRef")) continue;
      if (doStr) await strings(obj.dict);
      if (doStm && !(skipMeta && type === PDFName.of("Metadata"))) {
        const data = await dec(obj.getContents());
        obj.dict.set(PDFName.of("Length"), PDFNumber.of(data.length));
        ctx.assign(ref, PDFRawStream.of(obj.dict, data));
      }
      if (type === PDFName.of("ObjStm")) objStms.push(ref);
    } else if (doStr) await strings(obj);
  }
  // objects inside object streams have no encrypted strings of their own
  for (const ref of objStms) {
    await PDFObjectStreamParser.forStream(ctx.lookup(ref)).parseIntoContext();
    ctx.delete(ref);
  }

  if (encRef instanceof PDFRef) ctx.delete(encRef);
  delete ctx.trailerInfo.Encrypt;
  return PDFWriter.forContext(ctx, 50).serializeToBuffer();
}

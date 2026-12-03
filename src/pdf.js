import { PDFArray, PDFDict, PDFRef, PDFStream } from "pdf-lib";

// Every edited PDF is written through here.
// - pdf-lib's object streams come out corrupt for some files (seen on ReportLab
//   output: pdf.js reports "bad ObjStm stream" and loses fonts drawn into the
//   page), so they are turned off.
// - pdf-lib writes every object it ever loaded, so a replaced content stream
//   or image would still ship with the original text or pixels in it. Objects
//   nothing points to any more are dropped first: an edit or a redaction must
//   leave no copy of what it removed.
export async function savePdf(doc) {
  await doc.flush(); // fonts and embedded pages only become objects here
  dropUnreachable(doc.context);
  return doc.save({ useObjectStreams: false });
}

function dropUnreachable(ctx) {
  const seen = new Set();
  const visit = (o) => {
    if (o instanceof PDFRef) {
      const key = o.toString();
      if (seen.has(key)) return;
      seen.add(key);
      visit(ctx.lookup(o));
    } else if (o instanceof PDFDict) for (const [, v] of o.entries()) visit(v);
    else if (o instanceof PDFArray) for (const v of o.asArray()) visit(v);
    else if (o instanceof PDFStream) visit(o.dict);
  };
  const { Root, Info, Encrypt } = ctx.trailerInfo;
  [Root, Info, Encrypt].forEach(visit);
  for (const [ref] of ctx.enumerateIndirectObjects())
    if (!seen.has(ref.toString())) ctx.delete(ref);
}

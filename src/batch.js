import { PDFDocument } from "pdf-lib";
import { editFor, readPage, writeEdits } from "./edits.js";
import { countMatches, replaceMatches } from "./text.js";
import { findText, redact, scrubStrings } from "./redact.js";
import { mergeOcr, needsOcr, ocrMatchBoxes } from "./ocr.js";
import { savePdf } from "./pdf.js";

// Folder runs: the editor's Replace all and Redact matches, over many files.
// tools = { getDocument (pdf.js), ocrPage?, fontBytes?, jpeg? } — without
// ocrPage, scanned pages (see needsOcr) are counted as such and only their
// real text is used.

// Each page's text runs, plus OCR of its scanned part when it can be.
async function pagesOf(bytes, tools, each) {
  const task = tools.getDocument({ data: bytes.slice() });
  let scanned = 0;
  let ocred = 0;
  try {
    const pdf = await task.promise;
    for (let n = 1; n <= pdf.numPages; n++) {
      const pg = await pdf.getPage(n);
      const page = await readPage(pg, n);
      if (await needsOcr(pg, page.items)) {
        if (!tools.ocrPage) {
          scanned += 1;
          if (!page.items.length) continue;
        } else {
          page.items = mergeOcr(page.items, (await tools.ocrPage(pg, n)).items);
          ocred += 1;
        }
      }
      each(page);
    }
  } finally {
    task.destroy();
  }
  return { scanned, ocred };
}

// Returns { found, written, failed, scanned, ocred, bytes|null }; bytes is
// null when nothing matched.
export async function replaceInPdf(bytes, { find, replace, matchCase }, tools) {
  const edits = [];
  let found = 0;
  const counts = await pagesOf(bytes, tools, (page) => {
    for (const it of page.items) {
      const c = countMatches(it.str, find, matchCase);
      if (!c) continue;
      found += c;
      edits.push(editFor(it, page, replaceMatches(it.str, find, replace, matchCase)));
    }
  });
  if (!edits.length) return { found, written: 0, failed: 0, ...counts, bytes: null };
  const r = await writeEdits(bytes, edits, tools.fontBytes);
  return { found, written: edits.length - r.failed.length, failed: r.failed.length, ...counts, bytes: r.bytes };
}

// Redacts every match of `find`, and scrubs it from the text kept outside the
// pages. Returns { found, failed, scrubbed, scanned, ocred, unplaced,
// bytes|null }: bytes is null when nothing matched or when any match could
// not be removed (no half-redacted files).
export async function redactInPdf(bytes, { find, matchCase }, tools) {
  const scan = []; // boxes from OCR lines on scanned pages
  let seen = 0; // matches pdf.js sees in the text layer
  const counts = await pagesOf(bytes, tools, (page) => {
    for (const it of page.items)
      if (it.ocr) scan.push(...ocrMatchBoxes(it, find, matchCase));
      else seen += countMatches(it.str, find, matchCase);
  });
  const doc = await PDFDocument.load(bytes);
  const { boxes, matches, unplaced } = findText(doc, find, matchCase);
  const all = [...boxes, ...scan].map((b, i) => ({ ...b, id: i }));
  const { failed } = await redact(doc, all, tools);
  const scrubbed = scrubStrings(doc, find, matchCase); // bookmarks, metadata...
  // pdf.js reads more matches than we could place: some would stay
  const missed = Math.max(0, seen - matches);
  const done = !failed.length && !missed && (all.length || scrubbed);
  return {
    found: matches + scan.length,
    failed: failed.length + missed,
    scrubbed,
    ...counts,
    unplaced,
    bytes: done ? await savePdf(doc) : null,
  };
}

// Runs `each(bytes)` over every PDF in folder `dir` (a
// FileSystemDirectoryHandle); results with bytes are written to subfolder
// `out` under the same name, originals are not touched. onFile(result) is
// called per file with { name, saved, ...result without bytes | error }.
export async function inFolder(dir, out, each, onFile) {
  const files = [];
  for await (const [name, h] of dir.entries())
    if (h.kind === "file" && /\.pdf$/i.test(name)) files.push([name, h]);
  files.sort(([a], [b]) => a.localeCompare(b));
  let target = null;
  for (const [name, h] of files) {
    try {
      const r = await each(new Uint8Array(await (await h.getFile()).arrayBuffer()));
      if (r.bytes) {
        target ??= await dir.getDirectoryHandle(out, { create: true });
        const w = await (await target.getFileHandle(name, { create: true })).createWritable();
        await w.write(r.bytes);
        await w.close();
      }
      onFile({ name, ...r, bytes: undefined, saved: !!r.bytes });
    } catch (err) {
      onFile({ name, error: err.message });
    }
  }
  return files.length;
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDocument } from "./pdfjs";
import { PDFDocument } from "pdf-lib";
import PdfPage from "./PdfPage";
import { applyPastes } from "./paste";
import { mergeOcr, needsOcr, ocrMatchBoxes } from "./ocr";
import { ocrPage } from "./ocr-worker";
import { fontBytes } from "./font-match";
import { findText, redact, scrubStrings } from "./redact";
import { blackenJpeg } from "./jpeg";
import { savePdf } from "./pdf";
import { countMatches, replaceMatches } from "./text";
import { editFor, readPage, writeEdits } from "./edits";
import { inFolder, redactInPdf, replaceInPdf } from "./batch";

const SCALE = 1.5;

// One line per file in a folder run's results.
function folderLine(kind, r) {
  if (r.error) return `could not read — ${r.error}`;
  const pages = (n) => `${n} page${n === 1 ? "" : "s"}`;
  const notes = [
    r.ocred && `${pages(r.ocred)} read with OCR${kind === "redact" && r.found ? " — check the boxes there" : ""}`,
    r.scanned && `${pages(r.scanned)} scanned, not searched`,
    r.unplaced && `text on ${pages(r.unplaced)} could not be searched`,
    r.scrubbed && `${r.scrubbed} in bookmarks/metadata`,
  ].filter(Boolean);
  const tail = notes.length ? ` (${notes.join("; ")})` : "";
  if (kind === "redact" && r.failed) return `not saved — ${r.failed} of ${r.found} matches could not be removed${tail}`;
  if (!r.found) return `no matches${tail}`;
  if (kind === "redact") return `${r.found} redacted${tail}`;
  return `${r.found} replaced${r.failed ? `, ${r.failed} not written` : ""}${tail}`;
}

export default function App() {
  const [pages, setPages] = useState([]);
  const [edits, setEdits] = useState({});
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(new Set());
  const [placed, setPlaced] = useState({});
  const [stale, setStale] = useState(false);
  const original = useRef(null); // untouched bytes for pdf-lib (pdf.js consumes its copy)
  const name = useRef("document.pdf");
  const basePages = useRef([]); // unedited page proxies, kept to restore reverted pages
  const baseTask = useRef(null); // pdf.js loading task of the open file
  const preview = useRef(null); // pdf.js loading task of the edited file currently on screen
  const built = useRef(null); // the exact bytes the canvas was rendered from
  const [docId, setDocId] = useState(0);
  const [pastes, setPastes] = useState([]);
  const [clip, setClip] = useState(null); // copied region; kept across opening another PDF
  const [mode, setMode] = useState(null); // "copy" | "paste" | "redact" | null
  const [redactions, setRedactions] = useState([]); // { id, pageIndex, left, bottom, right, top }
  const [redactTerms, setRedactTerms] = useState([]); // { find, matchCase } from Redact matches
  const [batch, setBatch] = useState(null); // per-file results of Replace in folder
  const opened = useRef(0); // bumps per open, so a slow OCR never lands on the next file

  async function open(file) {
    if (!file) return;
    setStatus("Loading…");
    const seq = ++opened.current;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      original.current = bytes.slice();
      name.current = file.name;
      const task = getDocument({ data: bytes });
      const pdf = await task.promise;
      const out = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const vp = page.getViewport({ scale: SCALE });
        out.push({ num: n, page, vp, ...(await readPage(page, n)) });
      }
      basePages.current = out.map((p) => p.page);
      // free the previous file's documents
      for (const t of [baseTask.current, preview.current]) t?.destroy().catch(() => {});
      baseTask.current = task;
      preview.current = null;
      built.current = null;
      setPages(out);
      setEdits({});
      setFailed(new Set());
      setPlaced({});
      setStale(false);
      setPastes([]);
      setRedactions([]);
      setRedactTerms([]);
      setDocId((d) => d + 1);
      setStatus(`${pdf.numPages} page${pdf.numPages > 1 ? "s" : ""}`);

      // Scanned pages (or scanned parts of pages) are read with OCR, one at a time.
      const scanned = [];
      for (const p of out) if (await needsOcr(p.page, p.items)) scanned.push(p);
      try {
        for (const [k, p] of scanned.entries()) {
          setStatus(`Reading scanned page ${p.num} (${k + 1} of ${scanned.length})…`);
          const { items, styles } = await ocrPage(p.page, p.num);
          if (seq !== opened.current) return;
          setPages((prev) =>
            prev.map((q) =>
              q.num === p.num
                ? { ...q, items: mergeOcr(q.items, items), styles: { ...q.styles, ...styles } }
                : q,
            ),
          );
        }
        if (scanned.length)
          setStatus(`${pdf.numPages} page${pdf.numPages > 1 ? "s" : ""}, ${scanned.length} scanned (read with OCR)`);
      } catch (err) {
        if (seq === opened.current) setStatus(`Could not read scanned pages — ${err.message}`);
        console.error(err);
      }
    } catch (err) {
      if (seq !== opened.current) return;
      setPages([]);
      setStatus(`Could not open this PDF — ${err.message}`);
    }
  }

  const onEdit = useCallback((id, text) => {
    setEdits((prev) => {
      if (prev[id] === text) return prev;
      setStale(true);
      return { ...prev, [id]: text };
    });
  }, []);

  // Text under a redaction box is going away: it can't be edited or found.
  const covered = (it) => {
    const size = Math.hypot(it.transform[2], it.transform[3]);
    const [x, y] = [it.transform[4], it.transform[5]];
    const box = it.ocr ?? { left: x, right: x + it.width, bottom: y - 0.25 * size, top: y + size };
    return redactions.some(
      (b) =>
        b.pageIndex === it.page - 1 &&
        b.left < box.right && box.left < b.right && b.bottom < box.top && box.bottom < b.top,
    );
  };
  const allItems = useMemo(
    () => pages.flatMap((p) => p.items).filter((it) => !covered(it)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pages, redactions],
  );
  const textOf = (it) => edits[it.id] ?? it.str;

  const matches = useMemo(() => {
    if (!find) return [];
    return allItems
      .map((it) => ({ it, n: countMatches(textOf(it), find, matchCase) }))
      .filter((m) => m.n > 0);
  }, [allItems, edits, find, matchCase]);

  const total = matches.reduce((a, m) => a + m.n, 0);
  const approx = allItems.filter((it) => it.ocr?.approx);
  const changed = allItems.filter((it) => textOf(it) !== it.str);
  const editList = () =>
    changed.map((it) => editFor(it, pages[it.page - 1], textOf(it)));

  // The one place an edited document is built. Preview and export MUST go
  // through this: a preview that used different inputs from the export is
  // exactly the bug this replaced.
  const buildEdited = async () => {
    const r = await writeEdits(original.current, editList(), fontBytes);
    let bytes = await applyPastes(r.bytes, pastes);
    let cut = [];
    if (redactions.length || redactTerms.length) {
      const doc = await PDFDocument.load(bytes);
      cut = (await redact(doc, redactions, { jpeg: blackenJpeg, getDocument })).failed;
      // a searched-for term also goes from bookmarks, metadata and the like
      for (const t of redactTerms) scrubStrings(doc, t.find, t.matchCase);
      bytes = await savePdf(doc);
    }
    return { ...r, failed: [...r.failed, ...cut], bytes };
  };

  const changeRedactions = (fn) => {
    setRedactions(fn);
    setStale(true);
  };

  const changePastes = (fn) => {
    setPastes(fn);
    setStale(true);
  };

  // A box dragged on the page: a redaction, or a region to copy.
  async function onArea(pageIndex, [x0, y0, x1, y1]) {
    const vp = pages[pageIndex].vp;
    const [ax, ay] = vp.convertToPdfPoint(x0, y0);
    const [bx, by] = vp.convertToPdfPoint(x1, y1);
    const box = {
      left: Math.min(ax, bx),
      right: Math.max(ax, bx),
      bottom: Math.min(ay, by),
      top: Math.max(ay, by),
    };
    if (mode === "redact") {
      // stays in redact mode: several boxes are usually needed
      changeRedactions((prev) => [...prev, { id: crypto.randomUUID(), pageIndex, ...box }]);
      return;
    }
    setMode(null);
    // Copy from what the page shows now (edits, pastes and redactions included).
    const bytes =
      changed.length || pastes.length || redactions.length
        ? (await buildEdited()).bytes
        : original.current.slice();
    setClip({ bytes, pageIndex, box });
    setStatus("Region copied — press Paste, then click where it goes");
  }

  // Drop the clip centred on a viewport point, or move an existing paste there.
  function place(pageIndex, vx, vy, id) {
    const [cx, cy] = pages[pageIndex].vp.convertToPdfPoint(vx, vy);
    changePastes((prev) => {
      const old = prev.find((q) => q.id === id);
      const c = old?.clip ?? clip;
      const at = {
        pageIndex,
        x: cx - (c.box.right - c.box.left) / 2,
        y: cy - (c.box.top - c.box.bottom) / 2,
      };
      return old
        ? prev.map((q) => (q === old ? { ...q, ...at } : q))
        : [...prev, { id: crypto.randomUUID(), clip: c, ...at }];
    });
    setMode(null);
  }

  // Re-render the canvas from the real edited PDF, so what you see on the page
  // IS the output — the text layer never paints over it.
  useEffect(() => {
    if (!pages.length) return undefined;
    let dead = false;
    const timer = setTimeout(async () => {
      const list = editList();
      const dirty = new Set([
        ...list.map((e) => e.pageIndex),
        ...pastes.map((q) => q.pageIndex),
        ...redactions.map((b) => b.pageIndex),
      ]);
      const fresh = [];
      if (!dirty.size) built.current = null; // nothing edited: no old build to reuse
      if (dirty.size) {
        try {
          const { bytes, failed: bad, placed: moved } = await buildEdited();
          if (dead) return; // a newer change started its own build
          built.current = { bytes, failed: bad, placed: moved };
          {
            setPlaced(moved);
            // a redaction that can't be cut shows red at once, not at save
            setFailed((prev) => {
              const ids = new Set(redactions.map((b) => b.id));
              return new Set([...[...prev].filter((id) => !ids.has(id)), ...bad.filter((id) => ids.has(id))]);
            });
          }
          // pdf.js 6 frees a document through its loading task, not the proxy
          const task = getDocument({ data: bytes.slice() });
          const pdf = await task.promise;
          for (const i of dirty) fresh[i] = await pdf.getPage(i + 1);
          const old = preview.current;
          preview.current = task;
          setTimeout(() => old?.destroy().catch(() => {}), 1000);
        } catch (err) {
          // never leave an older build for Download to pick up
          built.current = null;
          if (!dead) {
            setStale(false);
            setStatus(`Could not build the edited file — ${err.message}`);
          }
          return;
        }
      }
      if (dead) return;
      setPages((prev) =>
        prev.map((p, i) => {
          const want = (dirty.has(i) && fresh[i]) || basePages.current[i];
          return p.page === want ? p : { ...p, page: want };
        }),
      );
      setStale(false);
    }, 150);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edits, pastes, redactions, docId]);

  const jump = (id) =>
    document
      .getElementById(`t${id}`)
      ?.scrollIntoView({ block: "center", behavior: "smooth" });

  function replaceAll() {
    setEdits((prev) => {
      const next = { ...prev };
      for (const it of allItems) {
        const cur = next[it.id] ?? it.str;
        const r = replaceMatches(cur, find, replace, matchCase);
        if (r !== cur) next[it.id] = r;
      }
      return next;
    });
  }

  // Replace, or redact, every match of Find in every PDF of a folder the user
  // picks. Results go to a subfolder; the originals are not touched.
  async function folderRun(kind) {
    let dir;
    try {
      dir = await window.showDirectoryPicker({ mode: "readwrite" });
    } catch {
      return; // picker closed
    }
    const opts = { find, replace, matchCase };
    const tools = { getDocument, ocrPage, fontBytes, jpeg: blackenJpeg };
    const [out, each] =
      kind === "redact"
        ? ["redacted", (b) => redactInPdf(b, opts, tools)]
        : ["edited", (b) => replaceInPdf(b, opts, tools)];
    const results = [];
    setBatch({ kind, results });
    setStatus(`Working in ${dir.name}…`);
    try {
      const n = await inFolder(dir, out, each, (r) => {
        results.push(r);
        setBatch({ kind, results: [...results] });
        setStatus(`Working in ${dir.name}… ${results.length} done`);
      });
      const saved = results.filter((r) => r.saved).length;
      setStatus(n ? `${saved} of ${n} PDF${n === 1 ? "" : "s"} saved to ${dir.name}/${out}` : `No PDFs in ${dir.name}`);
    } catch (err) {
      setStatus(`Could not finish the folder — ${err.message}`);
    }
  }

  // Every match of Find becomes a redaction box (each can still be removed).
  async function redactMatches() {
    try {
      setStatus("Finding matches to redact…");
      const bytes =
        changed.length || pastes.length || redactions.length
          ? (await buildEdited()).bytes
          : original.current.slice();
      const { boxes, matches: placed, unplaced } = findText(await PDFDocument.load(bytes), find, matchCase);
      // what the text layer shows: more than we placed means some would stay
      const seen = matches.filter((m) => !m.it.ocr).reduce((a, m) => a + m.n, 0);
      const missed = Math.max(0, seen - placed);
      // scanned pages: the words are only in the OCR lines
      const scan = allItems.filter((it) => it.ocr).flatMap((it) => ocrMatchBoxes(it, find, matchCase));
      const add = [...boxes, ...scan].map((b) => ({ ...b, id: crypto.randomUUID() }));
      changeRedactions((prev) => [...prev, ...add]);
      setRedactTerms((prev) => [...prev, { find, matchCase }]);
      setStatus(
        `${add.length} box${add.length === 1 ? "" : "es"} added over "${find}"` +
          (scan.length ? ` (${scan.length} on scanned pages, placed from OCR — check them)` : "") +
          (unplaced ? `. Text on ${unplaced} page${unplaced === 1 ? "" : "s"} could not be searched — check by eye.` : "") +
          (missed ? ` ${missed} match${missed === 1 ? "" : "es"} could not be placed — draw boxes over ${missed === 1 ? "it" : "them"} by hand.` : ""),
      );
    } catch (err) {
      setStatus(`Could not redact matches — ${err.message}`);
    }
  }

  async function save() {
    try {
      const list = editList();
      // Download exactly what the canvas is showing. Rebuilding here is what
      // let the export drift from the preview before.
      const {
        bytes,
        failed: bad,
        placed: moved,
      } = !stale && built.current ? built.current : await buildEdited();
      setFailed(new Set(bad));
      setPlaced(moved);
      // A file that only looks redacted is worse than no file.
      const uncut = redactions.filter((b) => bad.includes(b.id)).length;
      if (uncut) {
        setStatus(
          `Not saved — ${uncut} redaction${uncut === 1 ? "" : "s"} (red) cover content this app can't remove yet. Remove or move ${uncut === 1 ? "it" : "them"} and try again.`,
        );
        return;
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(
        new Blob([bytes.slice()], { type: "application/pdf" }),
      );
      a.download = `${name.current.replace(/\.pdf$/i, "")}-edited.pdf`;
      a.click();
      URL.revokeObjectURL(a.href);
      setStatus(
        (bad.length
          ? `Saved — ${list.length - bad.length} of ${list.length} edits written; ${bad.length} marked red`
          : `Saved — ${list.length} edit${list.length === 1 ? "" : "s"} written`) +
          (pastes.length ? `, ${pastes.length} pasted` : "") +
          (redactions.length ? `, ${redactions.length} redacted` : ""),
      );
    } catch (err) {
      setStatus(`Could not save — ${err.message}`);
      console.error(err);
    }
  }

  return (
    <div className="app">
      <aside>
        <h1>PDF Editor Free</h1>
        <label className="file">
          Open PDF
          <input
            type="file"
            accept="application/pdf"
            onChange={(e) => open(e.target.files[0])}
          />
        </label>

        <button
          onClick={() => setMode(mode === "copy" ? null : "copy")}
          disabled={!pages.length}
        >
          {mode === "copy" ? "Cancel copy" : "Copy region"}
        </button>
        <button
          onClick={() => setMode(mode === "paste" ? null : "paste")}
          disabled={!clip || !pages.length}
        >
          {mode === "paste" ? "Cancel paste" : "Paste"}
        </button>

        <button
          onClick={() => setMode(mode === "redact" ? null : "redact")}
          disabled={!pages.length}
        >
          {mode === "redact" ? "Done redacting" : "Redact area"}
        </button>

        <input
          placeholder="Find"
          value={find}
          onChange={(e) => setFind(e.target.value)}
        />
        <input
          placeholder="Replace with"
          value={replace}
          onChange={(e) => setReplace(e.target.value)}
        />
        <label className="chk">
          <input
            type="checkbox"
            checked={matchCase}
            onChange={(e) => setMatchCase(e.target.checked)}
          />
          Match case
        </label>
        <button onClick={replaceAll} disabled={!find || !pages.length}>
          Replace all ({total})
        </button>

        <button onClick={redactMatches} disabled={!find || !pages.length}>
          Redact matches
        </button>
        {"showDirectoryPicker" in window && (
          <>
            <button onClick={() => folderRun("replace")} disabled={!find} title="Replace in every PDF in a folder; changed copies go to its edited subfolder">
              Replace in folder…
            </button>
            <button onClick={() => folderRun("redact")} disabled={!find} title="Redact every match in every PDF in a folder; redacted copies go to its redacted subfolder">
              Redact in folder…
            </button>
          </>
        )}
        {batch && (
          <ul className="hits batch">
            {batch.results.map((r) => (
              <li key={r.name} className={r.error || r.failed || r.scanned || r.unplaced ? "bad" : ""}>
                <b>{r.name}</b> {folderLine(batch.kind, r)}
              </li>
            ))}
          </ul>
        )}

        {find && (
          <ul className="hits">
            {matches.map(({ it, n }) => (
              <li key={it.id}>
                <button
                  onClick={() => jump(it.id)}
                >
                  <b>p{it.page}</b> {textOf(it).slice(0, 60)}
                  {n > 1 && <i> ×{n}</i>}
                </button>
              </li>
            ))}
            {!matches.length && <li className="none">No matches</li>}
          </ul>
        )}

        {approx.length > 0 && (
          <>
            <p className="approx-title">Font approximate ({approx.length})</p>
            <ul className="hits">
              {approx.map((it) => (
                <li key={it.id}>
                  <button onClick={() => jump(it.id)} title={`Closest bundled font: ${it.ocr.family}`}>
                    <b>p{it.page}</b> {it.str.slice(0, 60)}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        <div className="foot">
          <button onClick={save} disabled={!changed.length && !pastes.length && !redactions.length && !redactTerms.length}>
            Download ({changed.length} edited
            {pastes.length > 0 && `, ${pastes.length} pasted`}
            {redactions.length > 0 && `, ${redactions.length} redacted`})
          </button>
          <button onClick={() => setEdits({})} disabled={!changed.length}>
            Revert all
          </button>
          <p>{status}</p>
          <p className="hint">
            Click any text on the page to edit it in place. Drag a pasted
            region to move it; select it and press Delete to remove it.
            Redact area: drag over what must go — it is removed from the
            file, not just covered. Select a box and press Delete to undo it.
          </p>
        </div>
      </aside>

      <main>
        {pages.map((p) => (
          <PdfPage
            key={p.num}
            p={p}
            edits={edits}
            failed={failed}
            placed={placed}
            stale={stale}
            onEdit={onEdit}
            find={find}
            matchCase={matchCase}
            mode={mode}
            pastes={pastes.filter((q) => q.pageIndex === p.num - 1)}
            redactions={redactions.filter((b) => b.pageIndex === p.num - 1)}
            onUnredact={(id) => changeRedactions((prev) => prev.filter((b) => b.id !== id))}
            hidden={covered}
            onArea={(rect) => onArea(p.num - 1, rect)}
            onPlace={(x, y, id) => place(p.num - 1, x, y, id)}
            onRemove={(id) =>
              changePastes((prev) => prev.filter((q) => q.id !== id))
            }
          />
        ))}
        {!pages.length && <p className="empty">Open a PDF to start.</p>}
      </main>
    </div>
  );
}

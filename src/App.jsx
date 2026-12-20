import workspaceArt from "./workspace.svg";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getDocument } from "./pdfjs";
import { PDFDocument } from "pdf-lib";
import PdfPage, { Thumb, viewport } from "./PdfPage";
import Signature from "./Signature";
import Paywall from "./Paywall";
import { FREE_DOWNLOADS, PLANS, allowPro, freeLeft, hasPro, launchFree, recheck } from "./pro";
import { native, onOpenedFile, refreshStore, saveFile } from "./native";
import { track } from "./track";
import { clearSession, loadSession, saveSession } from "./session";
import { applyPastes } from "./paste";
import { NOTE, applyAdditions, corners, onPage } from "./additions";
import { appendPdf, arrangePages } from "./pages";
import { decryptPdf, encryptPdf } from "./encrypt";
import { mergeOcr, needsOcr, ocrMatchBoxes } from "./ocr";
import { ocrPage } from "./ocr-worker";
import { fontBytes } from "./font-match";
import { findText, findWatermark, redact, scrubStrings, wipedBy } from "./redact";
import { scanMarks } from "./scan-marks";
import { stripMarks } from "./strip-marks";
import WatermarkPanel from "./WatermarkPanel";
import { blackenJpeg } from "./jpeg";
import { savePdf } from "./pdf";
import { countMatches, replaceMatches } from "./text";
import { editFor, readPage, writeEdits } from "./edits";
import { inFolder, redactInPdf, replaceInPdf } from "./batch";

const SCALE = 1.5; // 100% zoom, in CSS px per PDF unit
const LAUNCH_HIDDEN = "launch-banner-hidden";
// on a touch screen the words say tap, not click
const COARSE = matchMedia("(pointer: coarse)").matches;
const tapWords = (s) => (COARSE ? s.replace(/\bClick\b/g, "Tap").replace(/\bclick\b/g, "tap") : s);
const PRIMARY_TOOLS = [null, "addtext", "sign", "highlight"];
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const ADD_SIZE = 14; // new text, in pt
const ADD_COLOR = "#000000";
const STAMP_WIDTH = 200; // new images and signatures, in pt
const PHONE = "(max-width: 800px), (max-height: 500px) and (pointer: coarse)"; // keep in sync with index.css

// Everything the user has changed, as one value: each change is one undo step.
const EMPTY = { edits: {}, pastes: [], redactions: [], redactTerms: [], adds: [], fields: {}, order: [], watermarks: [] };

// A page's fillable form fields, as pdf.js reads them.
async function readFields(page) {
  return (await page.getAnnotations())
    .filter((a) => a.annotationType === 20 && a.fieldName && !a.pushButton && a.fieldType !== "Sig" && !a.hidden)
    .map((a) => {
      const kind = a.checkBox ? "check" : a.radioButton ? "radio" : a.fieldType === "Ch" ? "choice" : "text";
      const on = a.checkBox ? a.exportValue : a.buttonValue;
      // pdf-lib selects choices by their shown text
      const pick = [a.fieldValue].flat()[0];
      const value =
        kind === "check" ? a.fieldValue === on
        : kind === "choice" ? (a.options.find((o) => o.exportValue === pick)?.displayValue ?? "")
        : (a.fieldValue ?? "");
      return {
        id: a.id, name: a.fieldName, kind, on, value, rect: a.rect,
        options: a.options?.map((o) => o.displayValue), multiLine: a.multiLine, readOnly: a.readOnly,
      };
    });
}
const loadPage = async (page, num) => ({ num, page, ...(await readPage(page, num)), fields: await readFields(page) });

// A picked picture as PNG/JPEG bytes pdf-lib can embed. JPEGs are redrawn so a
// phone photo's orientation tag is applied; other formats (SVG, WebP, GIF…)
// become PNG. Decoded by an <img>, which reads every format the browser shows.
async function imageBytes(file) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(img.src);
  }
  const [w, h] = [img.naturalWidth || 600, img.naturalHeight || 600]; // an SVG may have no size of its own
  const ratio = h / w;
  if (file.type === "image/png") return { bytes: new Uint8Array(await file.arrayBuffer()), ratio };
  const c = document.createElement("canvas");
  [c.width, c.height] = [w, h];
  c.getContext("2d").drawImage(img, 0, 0, w, h);
  const jpeg = file.type === "image/jpeg";
  const blob = await new Promise((ok) => c.toBlob(ok, jpeg ? "image/jpeg" : "image/png", 0.92));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ratio };
}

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
  const [hist, setHist] = useState({ past: [], now: EMPTY, future: [] });
  const { edits, pastes, redactions, redactTerms, adds, fields, order, watermarks } = hist.now;
  const [find, setFind] = useState("");
  const [hit, setHit] = useState(-1); // the Find match last jumped to
  const [replace, setReplace] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(new Set());
  const [redrawn, setRedrawn] = useState({}); // id -> bundled font a run was redrawn in
  const [placed, setPlaced] = useState({});
  const [stale, setStale] = useState(false);
  const original = useRef(null); // untouched bytes for pdf-lib (pdf.js consumes its copy)
  const name = useRef("document.pdf");
  const basePages = useRef([]); // unedited page proxies, kept to restore reverted pages
  const baseTask = useRef(null); // pdf.js loading task of the open file
  const preview = useRef(null); // pdf.js loading task of the edited file currently on screen
  const built = useRef(null); // the exact bytes the canvas was rendered from
  const [docId, setDocId] = useState(0);
  const [clip, setClip] = useState(null); // copied region; kept across opening another PDF
  const [mode, setMode] = useState(null); // a TOOLS id
  const [batch, setBatch] = useState(null); // per-file results of Replace in folder
  const opened = useRef(0); // bumps per open, so a slow OCR never lands on the next file
  const [zoom, setZoom] = useState(1);
  const [current, setCurrent] = useState(1); // page most in view
  const [dragging, setDragging] = useState(false);
  const mainRef = useRef(null);
  const fileRef = useRef(null);
  const findRef = useRef(null);
  const imageRef = useRef(null);
  const mergeRef = useRef(null);
  const baseCount = useRef(0); // pages in the file as opened
  const [draft, setDraft] = useState(null); // new text or comment being typed, not yet a change
  const [selected, setSelected] = useState(null); // id of the selected addition
  const [stamp, setStamp] = useState(null); // { bytes, ratio } image or signature to place
  const [signing, setSigning] = useState(false);
  // the signature made this time the app is open, offered again on the next Sign (kept in memory only)
  const [lastSig, setLastSig] = useState(null);
  // the launch offer bar, once closed, stays closed on this device
  const [launchHidden, setLaunchHidden] = useState(() => localStorage.getItem(LAUNCH_HIDDEN) === "1");
  const [paywall, setPaywall] = useState(false);
  useEffect(() => {
    recheck();
    refreshStore();
  }, []);
  const [password, setPassword] = useState("");
  const [sheet, setSheet] = useState(false); // false, true, or "options": opened at Download options
  const optsRef = useRef(null);
  useEffect(() => {
    if (sheet === "options") optsRef.current?.scrollIntoView({ block: "start" });
  }, [sheet]);
  const [compact, setCompact] = useState(() => matchMedia(PHONE).matches);
  const [showPages, setShowPages] = useState(() => !matchMedia(PHONE).matches);
  const moreRef = useRef(null);
  const startTool = useRef(null);
  const chooseFile = (tool = null) => {
    startTool.current = tool;
    fileRef.current.click();
  };
  useEffect(() => {
    const query = matchMedia(PHONE);
    const update = () => {
      setCompact(query.matches);
      setShowPages(!query.matches);
      setSheet(false);
      moreRef.current?.close();
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const [resume, setResume] = useState(null); // auto-saved session offered on the start screen
  const downloaded = useRef(null); // the edits as last downloaded (or as opened)
  const [toast, setToast] = useState(null); // { text, at, entry, now }: a short note with Undo for `entry`, the step that made `now`
  const [skipMark, setSkipMark] = useState(-1); // docId whose watermark banner was dismissed
  // { text, done?, total? } while a watermark removal runs, its progress bar. The
  // success toast waits in `announce` until the pages are rebuilt, so "removed"
  // is only said once the page shows it.
  const [working, setWorking] = useState(null);
  const announce = useRef(null);
  const paint = () => new Promise((ok) => setTimeout(ok, 30)); // let the bar show before heavy work blocks the page
  const toastAt = toast?.at; // the timer restarts per toast, not when it notes its state
  useEffect(() => {
    if (!toastAt) return;
    const t = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(t);
  }, [toastAt]);
  // Its Undo is for the removal only: the toast goes once anything changes
  // after it (an edit, Undo, a new file).
  useEffect(() => setToast((t) => (t && t.now !== hist.now ? null : t)), [hist.now]);

  // One undo step per call; a call that changes nothing adds none.
  const change = useCallback(
    (fn) =>
      setHist((h) => {
        const now = fn(h.now);
        if (now === h.now) return h;
        setStale(true);
        return { past: [...h.past, h.now], now, future: [] };
      }),
    [],
  );
  const setter = (key) => (fn) =>
    change((d) => {
      const v = typeof fn === "function" ? fn(d[key]) : fn;
      return v === d[key] ? d : { ...d, [key]: v };
    });
  const setEdits = setter("edits");
  const setOrder = setter("order");
  const setFields = setter("fields");
  const step = (back) =>
    setHist((h) => {
      const [from, to] = back ? [h.past, h.future] : [h.future, h.past];
      if (!from.length) return h;
      setStale(true);
      const now = back ? from.at(-1) : from[0];
      const rest = back ? from.slice(0, -1) : from.slice(1);
      return back ? { past: rest, now, future: [h.now, ...to] } : { past: [...to, h.now], now, future: rest };
    });
  const undo = () => step(true);
  const redo = () => step(false);

  const rotOf = (i) => order.find((o) => o.i === i)?.rot ?? 0;
  const vpOf = (i) => viewport(pages[i].page, SCALE * zoom, rotOf(i));

  // a file saved from a link can keep the link's escapes: "My%20file.pdf"
  const plainName = (n) => {
    try {
      return decodeURIComponent(n);
    } catch {
      return n;
    }
  };
  // opening another file over changes not yet downloaded asks first: the auto-saved
  // session is replaced by the new file, so they could not be got back
  const open = async (file, tool = null) => {
    if (!file) return;
    if (unsaved && !confirm(`Your changes to "${name.current}" aren't downloaded yet. Open "${plainName(file.name)}" and lose them?`)) return;
    if (resume && !pages.length && !confirm(`Opening another PDF will replace your saved session for "${resume.name}". Continue?`)) return;
    load(new Uint8Array(await file.arrayBuffer()), plainName(file.name), null, tool);
  };
  // On a phone the status shows in the message area and fades, like an iOS
  // banner; one about work still going on ("…") stays until it is replaced.
  useEffect(() => {
    if (!compact || !status || status.endsWith("…")) return;
    const t = setTimeout(() => setStatus(""), 5000);
    return () => clearTimeout(t);
  }, [status, compact]);
  // Typed text is kept when it loses focus, but iOS doesn't take focus off it
  // when a button is tapped: a tap anywhere else ends the typing first.
  useEffect(() => {
    const end = (e) => {
      const a = document.activeElement;
      if (a?.isContentEditable && !a.contains(e.target)) a.blur();
    };
    document.addEventListener("pointerdown", end, true);
    return () => document.removeEventListener("pointerdown", end, true);
  }, []);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => onOpenedFile((f) => openRef.current(f)), []);

  async function openSample() {
    try {
      const r = await fetch("sample.pdf");
      if (!r.ok) throw Error();
      await load(new Uint8Array(await r.arrayBuffer()), "Sample invoice.pdf");
    } catch {
      setStatus("Could not open the sample. Choose a PDF from your device.");
    }
  }

  // `now`: edits to put back, from the auto-saved session
  async function load(bytes, fileName, now, tool = null) {
    setStatus("Loading…");
    const seq = ++opened.current;
    const copy = bytes.slice(); // pdf.js takes over `bytes`
    try {
      const task = getDocument({ data: bytes });
      const pdf = await task.promise;
      const out = [];
      for (let n = 1; n <= pdf.numPages; n++) out.push(await loadPage(await pdf.getPage(n), n));
      // another file was opened meanwhile, or this one failed: the open one stays as it was
      if (seq !== opened.current) return task.destroy();
      original.current = copy;
      name.current = fileName;
      basePages.current = out.map((p) => p.page);
      baseCount.current = out.length;
      // free the previous file's documents
      for (const t of [baseTask.current, preview.current]) t?.destroy().catch(() => {});
      baseTask.current = task;
      preview.current = null;
      built.current = null;
      setPages(out);
      const start = now ?? { ...EMPTY, order: out.map((p, i) => ({ i, rot: 0 })) };
      downloaded.current = now ? null : start; // restored edits count as not downloaded
      setHist({ past: [], now: start, future: [] });
      setFailed(new Set());
      setPlaced({});
      setStale(false);
      setDraft(null);
      setWorking(null); // a removal still running on the last file stops itself
      announce.current = null;
      setSelected(null);
      setRedrawn({});
      setResume(null);
      setMode(tool === "sign" ? null : tool);
      setStamp(null);
      setSigning(tool === "sign");
      setCurrent(1);
      setSheet(false);
      setShowPages(!matchMedia(PHONE).matches);
      setFind("");
      setReplace("");
      setBatch(null);
      setPassword("");
      setDocId((d) => d + 1);
      setStatus("");
      track("pdf-opened");
      const scanned = await readScans(out, seq);
      if (scanned && seq === opened.current)
        setStatus(`${pdf.numPages} page${pdf.numPages > 1 ? "s" : ""}, ${scanned} scanned (read with OCR)`);
    } catch (err) {
      if (seq !== opened.current) return;
      let why = err.message;
      try {
        const open = err.name === "PasswordException" && (await unlock(copy, fileName));
        if (open) return load(open, fileName, now, tool);
        if (open === null) return setStatus("");
      } catch (e) {
        why = e.message;
      }
      setStatus(`Could not open this PDF — ${why}`);
    }
  }

  // A password-protected PDF, unlocked with the password the user types; null
  // if they cancel.
  async function unlock(bytes, fileName) {
    let ask = `"${fileName}" is password protected. Enter its password to open it.`;
    for (;;) {
      const pw = prompt(ask);
      if (pw === null) return null;
      try {
        return await decryptPdf(bytes, pw);
      } catch (e) {
        if (e.code === "unsupported") throw Error("this kind of password protection isn't supported yet");
        if (e.code !== "badPassword") throw e;
        ask = "Wrong password. Try again.";
      }
    }
  }

  // Scanned pages (or scanned parts of pages) are read with OCR, one at a time.
  // Returns how many were read.
  async function readScans(list, seq) {
    const scanned = [];
    for (const p of list) if (await needsOcr(p.page, p.items)) scanned.push(p);
    try {
      for (const [k, p] of scanned.entries()) {
        setStatus(`Reading scanned page ${p.num} (${k + 1} of ${scanned.length})…`);
        const { items, styles } = await ocrPage(p.page, p.num);
        if (seq !== opened.current) return 0;
        setPages((prev) =>
          prev.map((q) =>
            q.num === p.num ? { ...q, items: mergeOcr(q.items, items), styles: { ...q.styles, ...styles } } : q,
          ),
        );
      }
    } catch (err) {
      if (seq === opened.current) setStatus(`Could not read scanned pages — ${err.message}`);
      console.error(err);
      return 0;
    }
    return scanned.length;
  }

  // Adds every page of another PDF at the end, one file after another: each
  // starts from the pages the last one left.
  const adding = useRef(Promise.resolve());
  const stripping = useRef(false); // one watermark removal at a time: the page and the sheet stay live while one runs
  const addPdf = (file) => (adding.current = adding.current.then(() => addPdfNow(file)));
  async function addPdfNow(file) {
    if (!file) return;
    const seq = opened.current;
    try {
      setStatus(`Adding ${file.name}…`);
      let more = new Uint8Array(await file.arrayBuffer());
      let bytes;
      try {
        bytes = await appendPdf(original.current, more);
      } catch (err) {
        if (!/is encrypted/.test(err.message)) throw err; // pdf-lib's error for a locked file
        more = await unlock(more, file.name);
        if (!more) return setStatus("");
        bytes = await appendPdf(original.current, more);
      }
      const task = getDocument({ data: bytes.slice() });
      const pdf = await task.promise;
      const proxies = [];
      for (let n = 1; n <= pdf.numPages; n++) proxies.push(await pdf.getPage(n));
      const added = [];
      for (let n = basePages.current.length + 1; n <= pdf.numPages; n++) added.push(await loadPage(proxies[n - 1], n));
      if (seq !== opened.current) return task.destroy();
      original.current = bytes;
      const old = baseTask.current;
      baseTask.current = task;
      basePages.current = proxies;
      setTimeout(() => old?.destroy().catch(() => {}), 2000); // the next render moves off its pages
      setPages((prev) => [...prev, ...added]);
      setOrder((o) => [...o, ...added.map((p) => ({ i: p.num - 1, rot: 0 }))]);
      setStatus(`Added ${added.length} page${added.length === 1 ? "" : "s"} from ${file.name}`);
      await readScans(added, seq);
    } catch (err) {
      setStatus(`Could not add ${file.name} — ${err.message}`);
    }
  }

  const onEdit = useCallback(
    (id, text) => change((d) => (d.edits[id] === text ? d : { ...d, edits: { ...d.edits, [id]: text } })),
    [change],
  );

  // Text under a redaction box, or in a removed watermark, is going away: it
  // can't be edited or found.
  const covered = (it) => {
    if (!it.ocr && watermarks.some((w) => w.cut && wipedBy(it, w.cut))) return true;
    const size = Math.hypot(it.transform[2], it.transform[3]);
    const [x, y] = [it.transform[4], it.transform[5]];
    const box = it.ocr ?? { left: x, right: x + it.width, bottom: y - 0.25 * size, top: y + size };
    return redactions.some(
      (b) =>
        b.pageIndex === it.page - 1 &&
        b.left < box.right && box.left < b.right && b.bottom < box.top && box.bottom < b.top,
    );
  };
  // what Find and Replace work on: text of the pages being kept
  const allItems = useMemo(() => {
    const kept = new Set(order.map((o) => o.i));
    return pages.flatMap((p) => p.items).filter((it) => kept.has(it.page - 1) && !covered(it));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, redactions, watermarks, order]);
  const textOf = useCallback((it) => edits[it.id] ?? it.str, [edits]);
  // gone once removed (its text leaves allItems), back on Undo
  const mark = useMemo(() => findWatermark(allItems), [allItems]);
  // Every watermark in the file (see watermarks.js), checked once per file in
  // the background; the panel lists them and removes them on request.
  const [scan, setScan] = useState({ state: "idle", items: [], signed: false, done: 0, total: 0 });
  const [marksOpen, setMarksOpen] = useState(false);
  const [focusMark, setFocusMark] = useState(null);
  const [before, setBefore] = useState(false); // the pages as they were, to compare
  useEffect(() => {
    if (!docId) return;
    let live = true;
    setScan({ state: "running", items: [], signed: false, done: 0, total: 0 });
    setFocusMark(null);
    if (shown.current.doc !== docId) {
      shown.current = { doc: docId };
      shown.current.done = new Promise((ok) => (shown.current.ok = ok));
    }
    (async () => {
      try {
        await shown.current.done;
        if (!live) return;
        const r = await scanMarks(original.current, { getDocument, onProgress: (done, total) => live && setScan((v) => ({ ...v, done, total })) });
        if (live) setScan({ state: "done", ...r });
      } catch (err) {
        if (live) setScan({ state: "failed", items: [], signed: false, error: err.message });
      }
    })();
    return () => void (live = false);
  }, [docId, pages.length]);
  // The scan is slow and would hold up drawing the first page: it waits for it.
  const shown = useRef({ doc: -1 });
  const onDrawn = useCallback(() => shown.current.ok?.(), []);
  // on phones the sheet covers the pages, so Before shows them with it closed
  useEffect(() => {
    if (!marksOpen && !compact) setBefore(false);
  }, [marksOpen, compact]);
  const removedMarks = new Set(watermarks.filter((w) => w.id).map((w) => w.id));
  // a likely logo that Remove all leaves doesn't keep the banner up
  const bannerMarks = scan.items.filter((it) => !removedMarks.has(it.id) && !it.oneByOne);
  const focused = scan.items.find((it) => it.id === focusMark);
  // a tap on the page must not open a slanted watermark copy for editing;
  // the banner removes them, level text with the same words stays editable
  const inMark = (it) =>
    !!mark && !it.ocr && Math.abs(it.transform[1]) > 0.05 * Math.abs(it.transform[0]) && mark.text.includes(it.str.trim());

  // the hits and the 40 pages that mark them follow the typing a moment later, so keys don't wait on them
  const shownFind = useDeferredValue(find);
  useEffect(() => setHit(-1), [shownFind, matchCase]);
  const matches = useMemo(() => {
    if (!shownFind) return [];
    return allItems
      .map((it) => ({ it, n: countMatches(textOf(it), shownFind, matchCase) }))
      .filter((m) => m.n > 0);
  }, [allItems, textOf, shownFind, matchCase]);

  const total = matches.reduce((a, m) => a + m.n, 0);
  const approx = allItems.filter((it) => it.ocr?.approx || redrawn[it.id]);
  const changed = allItems.filter((it) => textOf(it) !== it.str);
  const editList = () =>
    changed.map((it) => editFor(it, pages[it.page - 1], textOf(it)));
  // the document as it stands now: built if anything changed its content
  const edited = changed.length || pastes.length || redactions.length || adds.length || watermarks.length;
  const currentBytes = async () => (edited ? (await buildEdited()).bytes : original.current.slice());
  // May this Pro work go ahead? Uses a free Pro download, or shows the paywall.
  const proOk = (check) => {
    const ok = allowPro(check);
    if (!ok) setPaywall(true);
    return ok;
  };
  // each Pro tool counts once per opened PDF
  const counted = useRef({ doc: -1, tools: new Set() });
  const inUse = {
    redaction: redactions.length > 0,
    "redact-search": redactTerms.length > 0,
    watermark: watermarks.length > 0,
    password: !!password,
    "ocr-edit": changed.some((it) => it.ocr),
  };
  useEffect(() => {
    const c = counted.current;
    if (c.doc !== docId) Object.assign(c, { doc: docId, tools: new Set() });
    for (const [tool, on] of Object.entries(inUse))
      if (on && !c.tools.has(tool)) {
        c.tools.add(tool);
        track("pro-tool", { tool });
      }
  });
  const proNote = () => (freeLeft() < FREE_DOWNLOADS && !hasPro() && !launchFree() ? ` (${freeLeft()} free Pro download${freeLeft() === 1 ? "" : "s"} left)` : "");

  // Removing watermarks is slow, so it is done once per list of them, on the
  // original: every build starts from that copy, and pages nothing else
  // changed show it as is. Edits find their text by content and place, so
  // they apply on top the same, and a watermark can't take an edit with it.
  const unmarked = useRef(null); // { from, marks, bytes, task, pages }
  async function unmarkedCopy() {
    if (!watermarks.length) return { bytes: original.current };
    const c = unmarked.current;
    if (c?.from === original.current && c.marks.length === watermarks.length && c.marks.every((m, i) => m === watermarks[i])) return c;
    const next = { from: original.current, marks: watermarks, bytes: (await stripMarks(original.current, watermarks, getDocument)).bytes };
    unmarked.current = next;
    return next;
  }
  // its pages, for showing: loaded once
  async function unmarkedPages() {
    const c = await unmarkedCopy();
    if (!c.pages) {
      const task = getDocument({ data: c.bytes.slice() });
      const pdf = await task.promise;
      const list = [];
      for (let n = 1; n <= pdf.numPages; n++) list.push(await pdf.getPage(n));
      if (c.pages) return task.destroy().then(() => c.pages); // another call loaded them meanwhile
      const old = unmarkedTask.current;
      unmarkedTask.current = task;
      setTimeout(() => old?.destroy().catch(() => {}), 1000);
      c.pages = list;
    }
    return c.pages;
  }
  const unmarkedTask = useRef(null);

  // The one place an edited document is built. Preview and export MUST go
  // through this: a preview that used different inputs from the export is
  // exactly the bug this replaced.
  const buildEdited = async () => {
    const r = await writeEdits((await unmarkedCopy()).bytes, editList(), fontBytes);
    const added = await applyAdditions(await applyPastes(r.bytes, pastes), adds, fields, fontBytes);
    let bytes = added.bytes;
    let cut = [];
    if (redactions.length || redactTerms.length) {
      const doc = await PDFDocument.load(bytes);
      cut = (await redact(doc, redactions, { jpeg: blackenJpeg, getDocument })).failed;
      // a searched-for term also goes from bookmarks, metadata and the like
      for (const t of redactTerms) scrubStrings(doc, t.find, t.matchCase);
      bytes = await savePdf(doc);
    }
    return { ...r, failed: [...r.failed, ...added.failed, ...cut], bytes };
  };

  const changeRedactions = setter("redactions");
  const changePastes = setter("pastes");
  const changeAdds = setter("adds");
  // an image is kept on its page; a patch that changes nothing adds no undo step
  const patchAdd = (id, patch) =>
    changeAdds((prev) => {
      const a = prev.find((x) => x.id === id);
      if (!a) return prev;
      let next = { ...a, ...patch };
      if (next.kind === "image") next = { ...next, ...onPage(next, pages[next.pageIndex].page.view) };
      return Object.keys(next).every((k) => next[k] === a[k]) ? prev : prev.map((x) => (x === a ? next : x));
    });
  const removeAdd = (id) => changeAdds((prev) => prev.filter((a) => a.id !== id));

  // A screen-pixel drag, as a move in the page's own units.
  function pdfDelta(pageIndex, dx, dy) {
    const vp = vpOf(pageIndex);
    const [x0, y0] = vp.convertToPdfPoint(0, 0);
    const [x1, y1] = vp.convertToPdfPoint(dx, dy);
    return [x1 - x0, y1 - y0];
  }
  function moveAdd(id, dx, dy) {
    const a = adds.find((x) => x.id === id);
    const [mx, my] = pdfDelta(a.pageIndex, dx, dy);
    patchAdd(id, a.kind === "highlight"
      ? { left: a.left + mx, right: a.right + mx, bottom: a.bottom + my, top: a.top + my }
      : { x: a.x + mx, y: a.y + my });
  }
  // Image scaled by k: by its corner grip (its top-left corner on screen staying
  // put) or by a pinch (`centre`: its middle staying put).
  function resizeAdd(id, k, centre) {
    const a = adds.find((x) => x.id === id);
    if (!a || !Number.isFinite(k)) return;
    const vp = vpOf(a.pageIndex);
    k = Math.max(Math.min(1, 24 / (a.w * vp.scale)), k);
    const topLeft = (b) => {
      const v = corners(b).map(([x, y]) => vp.convertToViewportPoint(x, y));
      return [Math.min(...v.map((p) => p[0])), Math.min(...v.map((p) => p[1])), Math.max(...v.map((p) => p[0])), Math.max(...v.map((p) => p[1]))];
    };
    const [l0, t0, r0, b0] = topLeft(a);
    const b = { ...a, w: a.w * k, h: a.h * k };
    const [l1, t1, r1, b1] = topLeft(b);
    const [mx, my] = centre
      ? pdfDelta(a.pageIndex, (l0 + r0 - l1 - r1) / 2, (t0 + b0 - t1 - b1) / 2)
      : pdfDelta(a.pageIndex, l0 - l1, t0 - t1);
    patchAdd(id, { w: b.w, h: b.h, x: a.x + mx, y: a.y + my });
  }

  // A click on the page with a click tool.
  function onPoint(pageIndex, vx, vy) {
    if (mode === "paste") return place(pageIndex, vx, vy);
    const vp = vpOf(pageIndex);
    const rot = (pages[pageIndex].page.rotate + rotOf(pageIndex)) % 360; // so it reads upright here
    const [cx, cy] = vp.convertToPdfPoint(vx, vy);
    if (mode === "watermark") return pickWatermark(pageIndex, cx, cy); // a miss keeps the mode, to try again
    setMode(null);
    if (mode === "addtext") {
      const [x, y] = vp.convertToPdfPoint(vx, vy + ADD_SIZE * vp.scale); // click = top-left
      setDraft({ kind: "text", pageIndex, x, y, size: ADD_SIZE, color: ADD_COLOR, rot });
    } else if (mode === "comment") {
      setDraft({ kind: "comment", pageIndex, x: cx - NOTE / 2, y: cy + NOTE / 2 });
    } else if (stamp) {
      const [w, h] = [STAMP_WIDTH, STAMP_WIDTH * stamp.ratio];
      const c = corners({ x: 0, y: 0, w, h, rot });
      const id = crypto.randomUUID();
      const img = { id, kind: "image", signature: mode === "sign", pageIndex, x: cx - (c[0][0] + c[2][0]) / 2, y: cy - (c[0][1] + c[2][1]) / 2, w, h, rot, bytes: stamp.bytes };
      // a tap near the edge places it just inside
      changeAdds((prev) => [...prev, { ...img, ...onPage(img, pages[pageIndex].page.view) }]);
      setSelected(id);
    }
  }
  // A click on watermark text: it and every run styled like it go, on every
  // page. Tried on the current document first, so a miss says so.
  async function pickWatermark(pageIndex, x, y) {
    if (stripping.current) return; // a second tap while the first is still removing
    stripping.current = true;
    const seq = opened.current;
    try {
      setWorking({ text: "Looking for the watermark…" });
      await paint();
      const [{ n, cut }] = (await stripMarks(await currentBytes(), [{ pageIndex, x, y }])).results;
      if (seq !== opened.current) return; // another file was opened meanwhile
      if (!n) return await removeImageMark(pageIndex, { x, y });
      setMode(null);
      const entry = { pageIndex, x, y, cut };
      change((d) => ({ ...d, watermarks: [...d.watermarks, entry] }));
      setStatus("");
      announce.current = { text: `Watermark removed — ${n} cop${n === 1 ? "y" : "ies"} gone from every page`, entry };
      setWorking({ text: "Updating the pages…" });
    } catch (err) {
      setWorking(null);
      setStatus(`Could not remove the watermark — ${err.message}`);
    } finally {
      stripping.current = false;
    }
  }
  // A watermark baked into the picture tapped at `at` (a scan): painted out of
  // the pixels. Tried on the current document first, so a miss says so.
  async function removeImageMark(pageIndex, at) {
    const seq = opened.current;
    try {
      setWorking({ text: "Removing the watermark from the page image…" });
      await paint();
      const { n } = (await stripMarks(await currentBytes(), [{ pageIndex, image: true, at }], getDocument)).results[0];
      if (seq !== opened.current) return; // another file was opened meanwhile
      if (!n) {
        setWorking(null);
        return setStatus(tapWords("No watermark there — click right on one of its letters"));
      }
      setMode(null);
      const entry = { pageIndex, image: true, at };
      change((d) => ({ ...d, watermarks: [...d.watermarks, entry] }));
      setStatus("");
      announce.current = { text: "Watermark removed from the page image", entry };
      setWorking({ text: "Updating the pages…" });
    } catch (err) {
      setWorking(null);
      setStatus(`Could not remove the watermark — ${err.message}`);
    }
  }
  // Removes watermarks the analysis found. A possible security mark, or a
  // signed file, asks first; the user says they may change the document.
  async function removeMarks(list) {
    list = list.filter((it) => !it.unreliable && !removedMarks.has(it.id));
    if (!list.length || stripping.current) return;
    const risky = list.filter((it) => it.caution);
    if (risky.length || scan.signed) {
      const why = [scan.signed && "This file is digitally signed: removing anything will break the signature.", ...risky.map((it) => `${it.label}: ${it.caution}`)];
      if (!confirm(`${why.filter(Boolean).join("\n\n")}\n\nOnly remove it if you own this document or are allowed to change it. Remove anyway?`)) return;
    }
    stripping.current = true;
    try {
      setWorking({ text: `Removing ${list.length === 1 ? "watermark" : "watermarks"}…` });
      await paint();
      // tried on the copy with the other watermarks gone, which then is the next build's start
      const [seq, from] = [opened.current, original.current];
      const r = await stripMarks((await unmarkedCopy()).bytes, list, getDocument);
      if (seq !== opened.current) return; // another file was opened meanwhile; pages added meanwhile just miss the cache (`from`)
      const entries = list.flatMap((it, k) => (r.results[k].n ? [{ id: it.id, spec: it.spec, cut: r.results[k].cut }] : [])); // a miss says so
      if (!entries.length) {
        setWorking(null);
        return setStatus("Nothing to remove — that watermark was already edited away");
      }
      setStatus("");
      unmarked.current = { from, marks: [...watermarks, ...entries], bytes: r.bytes };
      change((d) => ({ ...d, watermarks: [...d.watermarks, ...entries] }));
      announce.current = { text: entries.length === 1 ? "Watermark removed" : `${entries.length} watermarks removed`, entry: entries[0] };
      setWorking({ text: "Updating the pages…" });
    } catch (err) {
      setWorking(null);
      setStatus(`Could not remove the watermark — ${err.message}`);
    } finally {
      stripping.current = false;
    }
  }
  // outlines a watermark and brings its first page into view
  function showMark(it) {
    setFocusMark(it.id);
    const k = order.findIndex((o) => it.pages.includes(o.i));
    if (k >= 0) document.querySelector(`[data-page="${k + 1}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    if (compact) setMarksOpen(false);
  }
  // The new text or comment is done: it becomes a change if anything was typed.
  function onDraft(text) {
    const d = draft;
    setDraft(null);
    if (!d || !text.trim()) return;
    const { kind, ...rest } = d;
    changeAdds((prev) => [...prev, { id: crypto.randomUUID(), kind, ...rest, text }]);
  }

  // A box dragged on the page: a redaction, or a region to copy.
  async function onArea(pageIndex, [x0, y0, x1, y1]) {
    const vp = vpOf(pageIndex);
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
    if (mode === "highlight") {
      changeAdds((prev) => [...prev, { id: crypto.randomUUID(), kind: "highlight", pageIndex, ...box }]);
      return;
    }
    setMode(null);
    // Copy from what the page shows now (edits, pastes and redactions included).
    const bytes = await currentBytes();
    setClip({ bytes, pageIndex, box });
    setMode("paste"); // the next thing is always placing it
    setStatus(tapWords("Region copied — click where it goes"));
  }

  // Drop the clip centred on a viewport point, or move an existing paste there.
  function place(pageIndex, vx, vy, id) {
    const [cx, cy] = vpOf(pageIndex).convertToPdfPoint(vx, vy);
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
        ...adds.map((a) => a.pageIndex),
      ]);
      const fresh = [];
      let base = basePages.current; // what a page nothing else changed shows
      if (!dirty.size && !watermarks.length) built.current = null; // nothing edited: no old build to reuse
      if (dirty.size || watermarks.length) {
        try {
          if (watermarks.length) base = await unmarkedPages();
          const { bytes, failed: bad, placed: moved, redrawn: drawn } = await buildEdited();
          if (dead) return; // a newer change started its own build
          built.current = { bytes, failed: bad, placed: moved, redrawn: drawn };
          {
            setPlaced(moved);
            setRedrawn(drawn);
            // a redaction that can't be cut shows red at once, not at save
            setFailed((prev) => {
              const ids = new Set(redactions.map((b) => b.id));
              return new Set([...[...prev].filter((id) => !ids.has(id)), ...bad.filter((id) => ids.has(id))]);
            });
          }
          // pdf.js 6 frees a document through its loading task, not the proxy
          if (dirty.size) {
            const task = getDocument({ data: bytes.slice() });
            const pdf = await task.promise;
            for (const i of dirty) fresh[i] = await pdf.getPage(i + 1);
            const old = preview.current;
            preview.current = task;
            setTimeout(() => old?.destroy().catch(() => {}), 1000);
          }
        } catch (err) {
          // never leave an older build for Download to pick up
          built.current = null;
          if (!dead) {
            setStale(false);
            announce.current = null;
            setWorking(null);
            setStatus(`Could not build the edited file — ${err.message}`);
          }
          return;
        }
      }
      if (dead) return;
      setPages((prev) =>
        prev.map((p, i) => {
          const want = (dirty.has(i) && fresh[i]) || base[i];
          return p.page === want ? p : { ...p, page: want };
        }),
      );
      setStale(false);
      // a watermark removal waits for the pages to show it before saying so
      // with Undo only while the removal is still the last step taken
      const a = announce.current;
      announce.current = null;
      const last = hist.now.watermarks.includes(a?.entry) && !hist.past.at(-1)?.watermarks.includes(a.entry);
      if (last) setToast({ ...a, at: Date.now(), now: hist.now });
      else if (a && hist.now.watermarks.includes(a.entry)) setStatus(a.text);
      setWorking(null);
    }, 150);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hist.now, docId, changed.length]);
  // restored edits on a scanned page apply once OCR has read its lines: the
  // build above reruns, and Download must not take the build from before it
  useEffect(() => {
    if (changed.length) setStale(true);
  }, [changed.length]);

  const jump = (id) => {
    if (compact) setSheet(false);
    setHit(matches.findIndex((m) => m.it.id === id));
    document
      .getElementById(`t${id}`)
      ?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  function replaceAll() {
    if (compact) setSheet(false);
    setEdits((prev) => {
      const next = { ...prev };
      for (const it of allItems) {
        const cur = next[it.id] ?? it.str;
        const r = replaceMatches(cur, find, replace, matchCase);
        if (r !== cur) next[it.id] = r;
      }
      return Object.keys(next).length === Object.keys(prev).length && Object.keys(next).every((k) => next[k] === prev[k]) ? prev : next;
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
    if (!proOk()) return;
    track("pro-tool", { tool: `folder-${kind}` });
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
    if (compact) setSheet(false);
    try {
      setStatus("Finding matches to redact…");
      const seq = opened.current;
      const bytes = await currentBytes();
      const { boxes, matches: placed, unplaced } = findText(await PDFDocument.load(bytes), find, matchCase);
      if (seq !== opened.current) return; // another file was opened meanwhile
      // what the text layer shows: more than we placed means some would stay
      const seen = matches.filter((m) => !m.it.ocr).reduce((a, m) => a + m.n, 0);
      const missed = Math.max(0, seen - placed);
      // scanned pages: the words are only in the OCR lines
      const scan = allItems.filter((it) => it.ocr).flatMap((it) => ocrMatchBoxes(it, find, matchCase));
      const add = [...boxes, ...scan].map((b) => ({ ...b, id: crypto.randomUUID() }));
      change((d) => ({ ...d, redactions: [...d.redactions, ...add], redactTerms: [...d.redactTerms, { find, matchCase }] }));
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
        bytes: edited,
        failed: bad,
        placed: moved,
        redrawn: drawn,
      } = !stale && built.current ? built.current : await buildEdited();
      setFailed(new Set(bad));
      setPlaced(moved);
      setRedrawn(drawn);
      // A file that only looks redacted is worse than no file.
      const uncut = redactions.filter((b) => bad.includes(b.id)).length;
      if (uncut) {
        setStatus(
          `Not saved — ${uncut} redaction${uncut === 1 ? "" : "s"} (red) cover content this app can't remove yet. Remove or move ${uncut === 1 ? "it" : "them"} and try again.`,
        );
        return;
      }
      const pro = redactions.length || redactTerms.length || watermarks.length || password || changed.some((it) => it.ocr);
      if (pro && !proOk(true)) return setStatus("Not saved — this file uses Pro features");
      let bytes = await arrangePages(edited, order);
      if (password) bytes = await encryptPdf(bytes, password);
      await saveFile(`${name.current.replace(/\.pdf$/i, "")}-edited.pdf`, bytes);
      if (pro) allowPro(); // a free Pro download is used only once the file is saved
      downloaded.current = hist.now;
      const badAdds = adds.filter((x) => bad.includes(x.id)).length;
      const badEdits = bad.length - badAdds;
      // only what was done: a file with just its pages moved isn't "0 edits written"
      const parts = [
        badEdits ? `${list.length - badEdits} of ${list.length} edits written; ${badEdits} marked red` : list.length && `${list.length} edit${list.length === 1 ? "" : "s"} written`,
        pastes.length && `${pastes.length} pasted`,
        adds.length && `${adds.length} added` + (badAdds ? ` (${badAdds} added text${badAdds === 1 ? "" : "s"} in red can't be written in the bundled font)` : ""),
        redactions.length && `${redactions.length} redacted`,
        watermarks.length && "watermark removed",
        password && "password protected",
      ].filter(Boolean);
      setStatus(`Saved${parts.length ? ` — ${parts.join(", ")}` : ""}${pro ? proNote() : ""}`);
    } catch (err) {
      // closing the iOS share sheet is not an error
      if (/cancel/i.test(err.message)) return setStatus("Not saved — sharing was cancelled");
      setStatus(`Could not save — ${err.message}`);
      console.error(err);
    }
  }

  const fieldCount = Object.keys(fields).length;
  const pagesChanged = order.length !== baseCount.current || order.some((o, k) => o.i !== k || o.rot);
  const changes = changed.length + pastes.length + redactions.length + adds.length + watermarks.length + fieldCount + (pagesChanged ? 1 : 0);
  const canSave = changes || redactTerms.length || password || draft;

  // Auto-save the open file and its edits in this browser, a moment after each change.
  useEffect(() => {
    if (!pages.length) return undefined;
    const t = setTimeout(() => saveSession({ name: name.current, bytes: original.current, now: hist.now }), 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hist.now, docId]);
  useEffect(() => {
    loadSession().then((s) => s && setResume((r) => r ?? s));
  }, []);
  // Leaving (the logo link, closing or reloading the tab) asks first while edits aren't downloaded.
  const unsaved = changes > 0 && hist.now !== downloaded.current;
  useEffect(() => {
    if (!unsaved) return undefined;
    const warn = (e) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [unsaved]);

  // A new zoom with the point (x, y) of the view staying where it is (the
  // middle, unless a pinch says otherwise); dx, dy: the fingers also moved.
  // ponytail: the page gaps don't scale, so far down a long file the anchor drifts a little
  function zoomTo(next, x, y, dx = 0, dy = 0) {
    const m = mainRef.current;
    const k = next / zoomNow.current;
    if (!m || Math.abs(k - 1) < 0.001) return;
    [x, y] = [x ?? m.clientWidth / 2, y ?? m.clientHeight / 2];
    pinchScroll.current = [(m.scrollLeft + x) * k - x - dx, (m.scrollTop + y) * k - y - dy];
    setZoom(next);
  }
  // zooming out goes as far as the page fitting the width (below 50% on a phone)
  const zoomBy = (dir) => {
    const z = zoom;
    const low = minZoom();
    zoomTo((dir > 0 ? ZOOMS.find((n) => n > z + 0.01) : ZOOMS.findLast((n) => n < z - 0.01 && n >= low)) ??
      (dir < 0 && low < z - 0.01 ? low : z));
  };
  // Pinch to zoom on touch screens: the view scales live while the fingers move, then the pages
  // re-render at the new zoom when they lift, with the point between the fingers kept in place.
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  const pinchScroll = useRef(null);
  const minZoomNow = useRef(null);
  const resizeNow = useRef(null);
  const zoomToNow = useRef(null);
  const hasPages = pages.length > 0;
  const image = adds.find((a) => a.kind === "image" && a.id === selected && order.some((o) => o.i === a.pageIndex));
  const imageLabel = image?.signature ? "signature" : "image";
  // Moving to another page ends image adjustment, so pinches never resize an offscreen signature.
  useEffect(() => {
    if (image && order[current - 1]?.i !== image.pageIndex) {
      const el = mainRef.current.querySelector(".add.image.selected");
      const r = el?.getBoundingClientRect();
      const view = mainRef.current.getBoundingClientRect();
      if (r && (r.bottom < view.top || r.top > view.bottom)) setSelected(null);
    }
  }, [current, image, order]);
  useEffect(() => {
    const m = mainRef.current;
    if (!m) return undefined;
    let p = null;
    const gap = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const mid = (t) => {
      const r = m.getBoundingClientRect();
      return [(t[0].clientX + t[1].clientX) / 2 - r.left, (t[0].clientY + t[1].clientY) / 2 - r.top];
    };
    function start(e) {
      if (e.touches.length !== 2 || p) return;
      const [x, y] = mid(e.touches);
      // A selected image owns the pinch even if both fingers start outside its thin outline.
      const el = m.querySelector(".add.image.selected");
      p = { d: Math.max(1, gap(e.touches)), z: zoomNow.current, floor: minZoomNow.current(), x, y, k: 1, dx: 0, dy: 0, el };
      (el ?? m).dataset.pinch = "1"; // a one-finger drag under it stops (PdfPage)
      // the pages scale, not main: scaling main shrank its window too, so a pinch out showed only the crop that was on screen
      if (!el) for (const c of m.children) c.style.transformOrigin = `${m.scrollLeft + x - c.offsetLeft}px ${m.scrollTop + y - c.offsetTop}px`;
    }
    function move(e) {
      if (!p || e.touches.length !== 2) return;
      e.preventDefault();
      if (p.el) {
        p.k = Math.max(Math.min(1, 24 / p.el.offsetWidth), gap(e.touches) / p.d);
        p.el.style.transform = `scale(${p.k})`;
        return;
      }
      // the page follows the fingers: spread to zoom, move together to scroll
      p.k = Math.min(ZOOMS.at(-1), Math.max(p.floor, (p.z * gap(e.touches)) / p.d)) / p.z;
      const [x, y] = mid(e.touches);
      [p.dx, p.dy] = [x - p.x, y - p.y];
      for (const c of m.children) c.style.transform = `translate(${p.dx}px, ${p.dy}px) scale(${p.k})`;
    }
    function end(e) {
      if (!p) return;
      const { k, z, x, y, dx, dy, el } = p;
      p = null;
      delete (el ?? m).dataset.pinch;
      if (el) {
        el.style.transform = "";
        if (e.type !== "touchcancel" && Math.abs(k - 1) >= 0.01) resizeNow.current(el.dataset.id, k, true);
        return;
      }
      for (const c of m.children) c.style.transform = c.style.transformOrigin = "";
      if (e.type === "touchcancel") return;
      if (Math.abs(k - 1) < 0.01) return m.scrollBy(-dx, -dy);
      zoomToNow.current(z * k, x, y, dx, dy);
    }
    m.addEventListener("touchstart", start, { passive: true });
    m.addEventListener("touchmove", move, { passive: false });
    m.addEventListener("touchend", end);
    m.addEventListener("touchcancel", end);
    return () => {
      m.removeEventListener("touchstart", start);
      m.removeEventListener("touchmove", move);
      m.removeEventListener("touchend", end);
      m.removeEventListener("touchcancel", end);
    };
  }, [hasPages]);
  useLayoutEffect(() => {
    const at = pinchScroll.current;
    pinchScroll.current = null;
    if (at) mainRef.current?.scrollTo(...at);
  }, [zoom]);
  // the zoom at which `page` fills the width of the view
  function fitZoom(page, rot) {
    const m = mainRef.current;
    if (!m) return null;
    const pad = parseFloat(getComputedStyle(m).paddingLeft) * 2;
    return page && Math.min(ZOOMS.at(-1), (m.clientWidth - pad) / viewport(page, SCALE, rot).width);
  }
  // the smallest zoom: 50%, or less where the page only fits the width below that
  function minZoom() {
    const o = order[current - 1];
    return Math.min(ZOOMS[0], (o && fitZoom(pages[o.i].page, o.rot)) || ZOOMS[0]);
  }
  minZoomNow.current = minZoom;
  resizeNow.current = resizeAdd;
  zoomToNow.current = zoomTo;
  function fitWidth() {
    const o = order[current - 1];
    const z = o && fitZoom(pages[o.i].page, o.rot);
    if (z) zoomTo((fitted.current = { z, width: true }).z, 0, 0);
  }
  // Measure the editor after the welcome screen unmounts. Keep the page fitted
  // when side panels or orientation change, without reacting to the keyboard,
  // but leave a zoom the user picked alone.
  const fitted = useRef(null);
  const fitCurrent = useRef(null);
  fitCurrent.current = (first) => {
    const o = order[first ? 0 : current - 1];
    if (!o) return;
    const fit = fitZoom(pages[o.i].page, o.rot);
    const width = !first && fitted.current?.width;
    const next = compact || width ? fit : Math.min(1, fit);
    fitted.current = { z: next, width };
    if (first) {
      setZoom(next);
      mainRef.current.scrollTo(0, 0);
    } else zoomTo(next, 0, 0);
  };
  useLayoutEffect(() => {
    if (!docId) return;
    const main = mainRef.current;
    fitCurrent.current(true);
    let width = main.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === main.clientWidth) return;
      width = main.clientWidth;
      if (zoomNow.current === fitted.current?.z) fitCurrent.current(false);
    });
    observer.observe(main);
    return () => observer.disconnect();
  }, [docId]);
  // turning the page in view keeps it fitted, unless the user zoomed
  const turned = order[current - 1]?.rot;
  useEffect(() => {
    if (fitted.current && zoomNow.current === fitted.current.z) fitCurrent.current(false);
  }, [turned]);
  useLayoutEffect(() => {
    if (current > order.length && order.length) setCurrent(order.length);
  }, [order.length, current]);

  const movePage = (from, to) =>
    setOrder((prev) => {
      if (to < 0 || to >= prev.length || to === from) return prev;
      const next = [...prev];
      next.splice(to, 0, ...next.splice(from, 1));
      return next;
    });
  const goTo = (n) => {
    if (compact) setShowPages(false);
    mainRef.current?.querySelector(`[data-page="${n}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  // the page that fills the top third of the view
  function onScroll(e) {
    const m = e.currentTarget;
    const line = m.scrollTop + m.clientHeight / 3;
    let n = 1;
    for (const el of m.querySelectorAll(".page")) if (el.offsetTop <= line) n = +el.dataset.page;
    if (n !== current) setCurrent(n);
  }

  // Cmd/Ctrl+O open, +S download, +F find; Esc leaves the current tool.
  const keys = useRef(null);
  keys.current = (e) => {
    if (e.target.closest?.("dialog")) return; // the signature pad or plans are open: not the page behind
    const cmd = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    // inside a field, undo is the field's own
    const typing = e.target.closest?.("input, textarea, select, [contenteditable]");
    if (cmd && k === "z" && !typing && pages.length) {
      if (e.shiftKey) redo();
      else undo();
    }
    else if (cmd && k === "y" && !typing && pages.length) redo();
    else if (cmd && k === "o") chooseFile();
    else if (cmd && k === "s" && canSave) save();
    else if (cmd && k === "f" && pages.length) {
      if (compact) setShowPages(false);
      setSheet(true);
      requestAnimationFrame(() => findRef.current?.select());
    }
    else if (e.key === "Escape" && marksOpen) setMarksOpen(false);
    else if (e.key === "Escape" && sheet) setSheet(false);
    else if (e.key === "Escape" && compact && showPages) setShowPages(false);
    else if (e.key === "Escape" && (mode || selected)) {
      setMode(null);
      setSelected(null);
    }
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const on = (e) => keys.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  const mac = /Mac/.test(navigator.platform);
  const key = (k) => (mac ? `⌘${k}` : `Ctrl+${k}`);
  const TOOLS = [
    { id: null, label: "Edit text", icon: "text", hint: "Click any text on the page to change it. Press Enter when done." },
    { id: "addtext", label: "Add text", icon: "addtext", hint: "Click the page to start typing." },
    { id: "image", label: "Image", icon: "image", hint: "Click the page to place your image.", pick: () => imageRef.current.click() },
    { id: "sign", label: "Sign", icon: "sign", hint: "Click the page to place your signature.", pick: () => setSigning(true) },
    { id: "highlight", label: "Highlight", icon: "highlight", hint: "Drag across text to highlight it. Click a highlight to delete it." },
    { id: "comment", label: "Comment", icon: "comment", hint: "Click where the note goes, then type it." },
    { id: "copy", label: "Copy area", icon: "copy", hint: "Drag a box around the part of the page to copy." },
    { id: "paste", label: "Paste", icon: "paste", off: !clip, hint: "Click the page to paste the copied area." },
    { id: "watermark", label: "Watermark", icon: "watermark", hint: "Click a watermark to remove it from all pages, or review the ones found." },
    { id: "redact", label: "Redact", icon: "redact", hint: "Drag over content to remove it permanently on export." },
  ];
  for (const t of TOOLS) {
    t.hint = tapWords(t.hint);
    if (COARSE && /^Drag/.test(t.hint)) t.hint += " Two fingers scroll."; // one finger draws the box, as in iOS Markup
  }
  const tool = TOOLS.find((t) => t.id === mode) ?? TOOLS[0];
  const toolButton = (t) => (
    <button key={t.label} className={mode === t.id ? "on" : ""} aria-pressed={mode === t.id}
      aria-label={t.label} title={t.label} disabled={t.off}
      onClick={() => {
        moreRef.current?.close();
        setSelected(null);
        if (t.pick) t.pick();
        else if (t.id === "watermark") setMarksOpen(true); // tapping a mark on the page starts from the sheet
        else setMode(t.id);
      }}>
      <Icon name={t.icon} /> {t.label}
    </button>
  );
  // the way it opened; the download password is a download setting, not an edit, so it stays (Undo could not bring it back)
  const revert = () => {
    change(() => ({ ...EMPTY, order: Array.from({ length: baseCount.current }, (_, i) => ({ i, rot: 0 })) }));
  };
  const modalPanel = hasPages && compact && (showPages || sheet || marksOpen);
  const pagesButton = (
    <button className="ghost pages-toggle" aria-expanded={showPages} aria-label="Show pages" onClick={() => setShowPages(!showPages)}>
      <Icon name="pages" /> {compact ? `${current} / ${order.length}` : "Pages"}
    </button>
  );
  const searchButton = (
    <button className="ghost sheet-toggle" onClick={() => setSheet(!sheet)} aria-label="Find, replace and download options" aria-expanded={!!sheet}>
      <Icon name="search" /> Find & replace
    </button>
  );
  const zoomControls = image ? (
    <span className="move-hint">Drag the corner to resize</span>
  ) : (
    <div className="zoom" role="group" aria-label="Page zoom">
      <button onClick={() => zoomBy(-1)} disabled={zoom <= minZoom() + 0.001} aria-label="Zoom out"><Icon name="minus" /></button>
      <button className="fit" onClick={fitWidth} aria-label="Fit width" title="Fit width">
        {Math.round(zoom * 100)}% <Icon name="fit" />
      </button>
      <button onClick={() => zoomBy(1)} disabled={zoom >= ZOOMS.at(-1)} aria-label="Zoom in"><Icon name="plus" /></button>
    </div>
  );

  // a phone steps through Find's hits from a bar, like Safari's, once the sheet is closed
  const findBar = compact && hasPages && !sheet && !mode && matches.length > 0;
  const stepHit = (d) => jump(matches[(Math.max(hit, d > 0 ? -1 : 0) + d + matches.length) % matches.length].it.id);
  // a watermark picked in the sheet: outlined on the page, with its Remove to hand
  const markBar = compact && hasPages && !marksOpen && focused && !removedMarks.has(focused.id);
  const note = working ? "working" : before && !marksOpen ? "before" : toast ? "toast" : compact && status ? "status" : null;
  // a phone zooms by pinching: once away from the fitted size, one tap fits it again
  const zoomed = compact && hasPages && !modalPanel && fitted.current && Math.abs(zoom - fitted.current.z) > 0.01;

  return (
    <div
      className={`app${pages.length ? "" : " welcome"}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return; // a thumbnail being moved
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => !e.relatedTarget && setDragging(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(false);
        const f = [...e.dataTransfer.files].find((x) => /pdf$/i.test(x.type) || /\.pdf$/i.test(x.name));
        if (f) open(f);
        else setStatus("That isn't a PDF. Drop a .pdf file to open it.");
      }}
    >
      <input ref={fileRef} type="file" accept="application/pdf" hidden onChange={(e) => {
        open(e.target.files[0], startTool.current);
        startTool.current = null;
        e.target.value = "";
      }} />
      <input
        ref={mergeRef}
        type="file"
        accept="application/pdf"
        hidden
        onChange={(e) => {
          addPdf(e.target.files[0]);
          e.target.value = ""; // the same file can be added again
        }}
      />
      <input
        ref={imageRef}
        type="file"
        accept="image/*"
        hidden
        onChange={async (e) => {
          const f = e.target.files[0];
          e.target.value = "";
          if (!f) return;
          try {
            setStamp(await imageBytes(f));
            setMode("image");
          } catch {
            setStatus(`Could not read ${f.name} as a picture`);
          }
        }}
      />
      {paywall && (
        <Paywall
          onClose={() => setPaywall(false)}
          onUnlocked={() => {
            setPaywall(false);
            setStatus("Pro unlocked — thank you! Press Download again.");
          }}
        />
      )}
      {signing && (
        <Signature
          last={lastSig}
          onClose={() => setSigning(false)}
          onDone={(sig) => {
            setSigning(false);
            setStamp(sig);
            setLastSig(sig);
            setMode("sign");
          }}
        />
      )}

      <header className="top" inert={modalPanel}>
        <a className="brand" href={native ? undefined : "/"} title={native ? undefined : "PDF Owner home"}>
          <svg className="mark" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <rect width="24" height="24" rx="6" fill="currentColor" />
            <path d="M8 6h5.5L17 9.5V18H8z" fill="#fff" />
            <path d="M10 12.5h5M10 15h3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
          <span className="name">PDF Owner</span>
        </a>
        {pages.length > 0 && (
          <div className="doc">
            <b title={name.current}>{name.current}</b>
            <span>{order.length} page{order.length > 1 ? "s" : ""}</span>
          </div>
        )}
        {!hasPages && <span className="privacy"><Icon name="shield" /> Files stay on this device</span>}
        {hasPages && (
          <div className="actions">
            {compact && pagesButton}
            <button className="ghost icon-only" onClick={undo} disabled={!hist.past.length} title={`Undo (${key("Z")})`} aria-label="Undo">
              <Icon name="undo" />
            </button>
            <button className="ghost icon-only" onClick={redo} disabled={!hist.future.length} title={`Redo (${key(mac ? "⇧Z" : "Y")})`} aria-label="Redo">
              <Icon name="redo" />
            </button>
            <button className="ghost" onClick={() => chooseFile()} title={`Open (${key("O")})`} aria-label="Open">
              <Icon name="open" /> <span className="label">Open</span>
            </button>
            <button className="ghost revert" onClick={revert} disabled={!changes}>Revert all</button>
            {!compact && searchButton}
            <button className="primary" onClick={save} disabled={!canSave} title={`Download (${key("S")})`} aria-label="Download">
              <Icon name="download" /> <span>{compact ? "Save" : "Download"}</span>
              {unsaved && <span className="badge">{changes}</span>}
            </button>
          </div>
        )}
      </header>
      {launchFree() && !hasPro() && !launchHidden && (
        <div className="notice launch" inert={modalPanel}>
          <Icon name="spark" /><span>
            Launch offer: every Pro feature is free until 8 January.{native || compact ? "" : ` Pro is normally from ${PLANS[0].price} a month.`}
          </span>
          <button className="primary" onClick={() => setPaywall(true)}>
            See Pro plans
          </button>
          <button
            className="ghost icon-only"
            aria-label="Dismiss"
            onClick={() => (localStorage.setItem(LAUNCH_HIDDEN, "1"), setLaunchHidden(true))}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {hasPages && (
        <div className="tools" inert={modalPanel}>
          {!compact && pagesButton}
          {image ? (
            <div className="image-tools" role="group" aria-label={`Adjust ${imageLabel}`}>
              <div className="selection-name"><Icon name={image.signature ? "sign" : "image"} />
                {compact ? <span>Pinch or drag the dot to resize</span> : <><b>{image.signature ? "Signature" : "Image"}</b><span>Drag to move</span></>}
              </div>
              <button aria-label={`Shrink ${imageLabel}`} onClick={() => resizeAdd(image.id, 1 / 1.15, true)}><Icon name="minus" /></button>
              <button aria-label={`Enlarge ${imageLabel}`} onClick={() => resizeAdd(image.id, 1.15, true)}><Icon name="plus" /></button>
              <button className="ghost" aria-label={`Delete ${imageLabel}`} onClick={() => { removeAdd(image.id); setSelected(null); }}><Icon name="trash" /></button>
              <button className="primary" onClick={() => setSelected(null)}>Done</button>
            </div>
          ) : compact && mode ? (
            <div className={`tool-hint${mode === "redact" ? " danger" : ""}`}>
              <Icon name={tool.icon} /><span>{tool.hint}</span>
              <button className="primary" onClick={() => setMode(null)}>{["highlight","redact"].includes(mode) ? "Done" : "Cancel"}</button>
            </div>
          ) : (
            <div className="tool-list" role="group" aria-label="Tools">
              {(compact ? TOOLS.filter((t) => PRIMARY_TOOLS.includes(t.id)) : TOOLS).map(toolButton)}
              {compact && <button aria-expanded={!!sheet} onClick={() => setSheet(true)}><Icon name="search" />Find</button>}
              {compact && <button onClick={() => moreRef.current.showModal()}><Icon name="more" />More</button>}
            </div>
          )}
          {!compact && zoomControls}
        </div>
      )}
      {hasPages && compact && (
        <dialog ref={moreRef} className="more" aria-label="More tools">
          <h3 {...dragToClose(() => moreRef.current.close())}>More tools<button className="ghost icon-only" aria-label="Close" onClick={() => moreRef.current.close()}><Icon name="close" /></button></h3>
          <div className="more-grid">
            {TOOLS.filter((t) => !PRIMARY_TOOLS.includes(t.id)).map(toolButton)}
            <button onClick={() => { moreRef.current.close(); setSheet("options"); }}><Icon name="lock" />Download options</button>
            <button disabled={!changes} onClick={() => { moreRef.current.close(); if (confirm("Revert all changes? This puts the file back the way it opened.")) revert(); }}><Icon name="undo" />Revert all</button>
          </div>
        </dialog>
      )}
      {hasPages && !marksOpen && bannerMarks.length > 0 && skipMark !== docId && (
        // hidden, not removed, while a tool is on: the pages mustn't jump under the finger
        <div className="notice" inert={modalPanel || !!mode || !!image} style={mode || image ? { visibility: "hidden" } : undefined}>
          <Icon name="watermark" />
          <span>
            {bannerMarks.length} watermark{bannerMarks.length === 1 ? "" : "s"} found
          </span>
          <button className="primary" onClick={() => setMarksOpen(true)}>
            Review
          </button>
          <button className="ghost icon-only" onClick={() => setSkipMark(docId)} aria-label="Dismiss">
            <Icon name="close" />
          </button>
        </div>
      )}

      <div className="body">
        {hasPages && modalPanel && (
          <button className="scrim" tabIndex={-1} aria-label="Close panel" onClick={() => { setShowPages(false); setSheet(false); setMarksOpen(false); }} />
        )}
        {hasPages && showPages && (
          <nav className="thumbs" aria-label="Pages">
            <h3 {...(compact && dragToClose(() => setShowPages(false)))}>Pages <span>{order.length}</span>
              <button className="ghost icon-only" autoFocus={compact} aria-label="Close pages" onClick={() => setShowPages(false)}><Icon name="close" /></button>
            </h3>
            {order.map((o, k) => (
              <Thumb
                key={o.i}
                page={pages[o.i].page}
                num={k + 1}
                rot={o.rot}
                active={k + 1 === current}
                onClick={() => goTo(k + 1)}
                first={k === 0}
                last={k === order.length - 1}
                only={order.length === 1}
                onMove={(d) => movePage(k, k + d)}
                onTurn={() => setOrder((prev) => prev.map((x, j) => (j === k ? { ...x, rot: (x.rot + 90) % 360 } : x)))}
                onDelete={() => confirm(`Delete page ${k + 1}?`) && setOrder((prev) => (prev.length > 1 ? prev.filter((_, j) => j !== k) : prev))}
                onDropPage={(from) => movePage(from, k)}
              />
            ))}
            <button className="add-pages" onClick={() => mergeRef.current.click()}>
              <Icon name="plus" /> Add pages
            </button>
          </nav>
        )}

        <main inert={modalPanel} ref={mainRef} onScroll={onScroll}>
          {order.map((o, k) => {
            const p = pages[o.i];
            const own = (x) => x.pageIndex === o.i;
            return (
            <PdfPage
              key={o.i}
              p={before && basePages.current[o.i] ? { ...p, page: basePages.current[o.i] } : p}
              outline={focused && !removedMarks.has(focused.id) && !before && (marksOpen || compact) ? focused.regions[o.i] : null}
              at={k + 1}
              rot={o.rot}
              scale={SCALE * zoom}
              edits={edits}
              failed={failed}
              placed={placed}
              stale={stale}
              onEdit={onEdit}
              find={shownFind}
              matchCase={matchCase}
              mode={mode}
              pastes={pastes.filter(own)}
              redactions={redactions.filter(own)}
              onUnredact={(id) => changeRedactions((prev) => prev.filter((b) => b.id !== id))}
              hidden={(it) => covered(it) || inMark(it)}
              onArea={(rect) => onArea(o.i, rect)}
              onPoint={(x, y) => onPoint(o.i, x, y)}
              onPlace={(x, y, id) => place(o.i, x, y, id)}
              onRemove={(id) => changePastes((prev) => prev.filter((q) => q.id !== id))}
              adds={adds.filter(own)}
              draft={draft && own(draft) ? draft : null}
              onDraft={onDraft}
              onDrawn={onDrawn}
              selected={selected}
              onSelect={setSelected}
              onMoveAdd={moveAdd}
              onResizeAdd={resizeAdd}
              onChangeAdd={patchAdd}
              onRemoveAdd={(id) => {
                removeAdd(id);
                setSelected(null);
              }}
              values={fields}
              onField={(name, v) => setFields((prev) => (prev[name] === v ? prev : { ...prev, [name]: v }))}
            />
            );
          })}
          {!pages.length && (
            <div className={`drop${dragging ? " over" : ""}`}>
              <section className="intro">
                <img src={workspaceArt} alt="" />
                <div>
                  <h1>Edit your PDF</h1>
                  <p>{native ? "Choose one from Files, or share a PDF to PDF Owner from another app." : compact ? "Choose a file to edit, sign or highlight." : "Drop a file here or choose a PDF to get started."}</p>
                  <div className="open-actions">
                    <button className="primary" onClick={() => chooseFile()}><Icon name="open" /> Choose PDF <kbd>{key("O")}</kbd></button>
                    {!resume && <button className="sample" onClick={openSample}>Try a sample <Icon name="arrow" /></button>}
                  </div>
                </div>
              </section>
              {status && <p className="note" role="status">{status}</p>}
              {resume && (
                <div className="resume">
                  <Icon name="pages" /><span>Continue editing<b>{resume.name}</b></span>
                  <button className="primary" onClick={() => load(resume.bytes.slice(), resume.name, resume.now)}>Continue</button>
                  <button onClick={() => { setResume(null); clearSession(); }}>Discard</button>
                </div>
              )}
              <h2>Quick tools</h2>
              <div className="quick">
                {[
                  ["sign", "Sign", "Draw or type a signature"],
                  ["addtext", "Add text", "Fill in a document"],
                  ["highlight", "Highlight", "Mark important details"],
                  ["redact", "Redact", "Remove sensitive data"],
                ].map(([id, title, detail]) => (
                  <button key={id} className={`quick-${id}`} onClick={() => chooseFile(id)}>
                    <span><Icon name={id} /></span><Icon name="arrow" />
                    <b>{title}</b><small>{detail}</small>
                  </button>
                ))}
              </div>
              <p className="legal"><a href="https://pdfowner.com/privacy" target="_blank" rel="noreferrer">Privacy</a> · <a href="https://pdfowner.com/terms" target="_blank" rel="noreferrer">Terms</a></p>
            </div>
          )}
        </main>

        {hasPages && marksOpen && (
          <WatermarkPanel
            scan={scan}
            working={!!working}
            removed={removedMarks}
            tapped={watermarks.filter((w) => !w.id).length}
            focus={focusMark}
            onFocus={showMark}
            onRemove={(list) => {
              if (compact) setMarksOpen(false); // the sheet covers the progress bar and toast on phones
              removeMarks(list);
            }}
            onRestore={(it) => {
              if (compact) setMarksOpen(false);
              setToast(null); // its Undo would remove the mark again
              announce.current = null;
              change((d) => ({ ...d, watermarks: d.watermarks.filter((w) => w.id !== it.id) }));
              setWorking({ text: "Updating the pages…" });
            }}
            before={before}
            onBefore={(v) => {
              setBefore(v);
              if (v && compact) setMarksOpen(false);
            }}
            onTap={() => {
              setMode("watermark");
              if (compact) setMarksOpen(false);
            }}
            onClose={() => setMarksOpen(false)}
            grab={compact && dragToClose(() => setMarksOpen(false))}
            Icon={Icon}
            compact={compact}
          />
        )}
        {hasPages && sheet && (
          <aside className="panel" aria-label="Find, replace and download options">
            <section>
              <h3 {...(compact && dragToClose(() => setSheet(false)))}>
                Find and replace
                <button className="ghost icon-only sheet-close" autoFocus={compact && sheet === "options"} onClick={() => setSheet(false)} aria-label="Close">
                  <Icon name="close" />
                </button>
              </h3>
              <div className="field search">
                <Icon name="search" />
                <input
                  ref={findRef}
                  autoFocus={compact && sheet === true}
                  placeholder="Find"
                  value={find}
                  onChange={(e) => setFind(e.target.value)}
                  aria-label="Find"
                />
                {find && <span className="count">{total}</span>}
              </div>
              <div className="field">
                <input
                  placeholder="Replace with"
                  value={replace}
                  onChange={(e) => setReplace(e.target.value)}
                  aria-label="Replace with"
                />
              </div>
              <label className="chk">
                <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} />
                Match case
              </label>
              <div className="row">
                <button className="primary" onClick={replaceAll} disabled={!find || !total}>
                  Replace all
                </button>
                <button onClick={redactMatches} disabled={!find || !total}>
                  Redact matches
                </button>
              </div>
              {find && (
                <ul className="hits">
                  {matches.map(({ it, n }) => (
                    <li key={it.id}>
                      <button onClick={() => jump(it.id)}>
                        <b>{it.page}</b>
                        <span>{textOf(it)}</span>
                        {n > 1 && <i>×{n}</i>}
                      </button>
                    </li>
                  ))}
                  {!matches.length && <li className="none">No matches on these pages.</li>}
                </ul>
              )}
            </section>

            <section ref={optsRef}>
              <h3>Download options</h3>
              <div className="field">
                <Icon name="lock" />
                <input
                  type="password"
                  placeholder="Password (optional)"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-label="Password for the downloaded file"
                  autoComplete="new-password"
                />
              </div>
              <p className="sub">
                {password ? "The downloaded file will need this password to open." : "Leave empty to download without a password."}
              </p>
              <button className="primary" disabled={!canSave} onClick={() => { setSheet(false); save(); }}>Download</button>
            </section>

            {"showDirectoryPicker" in window && (
              <section>
                <h3>Whole folder</h3>
                <p className="sub">
                  Run Find and replace, or redaction, on every PDF in a folder. Changed copies go to a
                  subfolder. The originals stay as they are.
                </p>
                <div className="row">
                  <button onClick={() => folderRun("replace")} disabled={!find}>
                    <Icon name="folder" /> Replace…
                  </button>
                  <button onClick={() => folderRun("redact")} disabled={!find}>
                    <Icon name="folder" /> Redact…
                  </button>
                </div>
                {batch && (
                  <ul className="hits batch">
                    {batch.results.map((r) => (
                      <li key={r.name} className={r.error || r.failed || r.scanned || r.unplaced ? "bad" : ""}>
                        <b>{r.name}</b> {folderLine(batch.kind, r)}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {approx.length > 0 && (
              <section>
                <h3>Fonts to check</h3>
                <p className="sub">These lines are written in the closest bundled font. Check them after editing.</p>
                <ul className="hits">
                  {approx.map((it) => (
                    <li key={it.id}>
                      <button onClick={() => jump(it.id)} title={`Closest bundled font: ${it.ocr?.family ?? redrawn[it.id]}`}>
                        <b>{it.page}</b>
                        <span>{it.str}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </aside>
        )}
      </div>

      {pages.length > 0 && !compact && (
        <footer className="status">
          <span className={`msg${mode === "redact" ? " danger" : ""}`} role="status">
            {status || (!compact && (image ? "Use the size buttons for small adjustments. Select Done to finish." : tool.hint))}
          </span>
          <span className="where">Page {current} of {order.length}</span>
          <span className="change-count">
            {!changes ? "No changes" : unsaved ? `${changes} change${changes > 1 ? "s" : ""} not downloaded` : "All changes downloaded"}
          </span>
        </footer>
      )}
      {/* one place for messages: progress, then Before, then the Undo toast, then a phone's status line */}
      {(note || zoomed || findBar || markBar) && (
        <div className="float">
          {findBar && (
            <div className="toast tool-bar find-bar" role="group" aria-label="Find">
              <button className="icon-only" onClick={() => stepHit(-1)} aria-label="Previous match">
                <Icon name="up" />
              </button>
              <button className="icon-only" onClick={() => stepHit(1)} aria-label="Next match">
                <Icon name="down" />
              </button>
              <span>{hit >= 0 ? `${hit + 1} of ${matches.length}` : `${matches.length} found`}</span>
              <button className="icon-only" onClick={() => setFind("")} aria-label="Close Find">
                <Icon name="close" />
              </button>
            </div>
          )}
          {markBar && (
            <div className="toast tool-bar" role="group" aria-label="Watermark">
              <span>{focused.label}</span>
              {!focused.unreliable && <button disabled={!!working} onClick={() => removeMarks([focused])}>Remove this</button>}
              <button onClick={() => setMarksOpen(true)}>Back</button>
              <button className="icon-only" onClick={() => setFocusMark(null)} aria-label="Stop showing it">
                <Icon name="close" />
              </button>
            </div>
          )}
          {zoomed && (
            <button className="reset-zoom" onClick={() => fitCurrent.current(false)}>
              <Icon name="fit" /> Reset zoom
            </button>
          )}
          {note === "working" && (
            <div className="toast busy" role="status" aria-live="polite">
              <progress max={working.total || undefined} value={working.total ? working.done + 0.5 : undefined} aria-label={working.text} />
              {working.text}
              {working.total > 1 && (
                <span>
                  {Math.min(working.done + 1, working.total)} of {working.total}
                </span>
              )}
            </div>
          )}
          {note === "before" && (
            <div className="toast" role="status">
              Showing the original
              <button onClick={() => setBefore(false)}>Show edited</button>
            </div>
          )}
          {note === "toast" && (
            <div className="toast" role="status" key={toast.at}>
              {toast.text}
              <button
                onClick={() => {
                  undo();
                  setToast(null);
                }}
              >
                Undo
              </button>
            </div>
          )}
          {note === "status" && (
            <div className={`toast${mode === "redact" ? " danger" : ""}`} role="status">
              {status}
            </div>
          )}
        </div>
      )}
      {dragging && pages.length > 0 && <div className="dropping">Drop to open this PDF</div>}
    </div>
  );
}

// A phone sheet follows a finger dragging its header down, and closes when
// let go far enough down (spread the result on the header).
function dragToClose(close) {
  let y0 = 0;
  let dy = 0;
  const sheet = (e) => e.currentTarget.closest(".panel, .thumbs, dialog");
  return {
    onTouchStart: (e) => {
      y0 = e.touches[0].clientY;
      dy = 0;
      sheet(e).classList.add("dragging");
    },
    onTouchMove: (e) => {
      dy = Math.max(0, e.touches[0].clientY - y0);
      sheet(e).style.translate = `0 ${dy}px`;
    },
    onTouchEnd: (e) => {
      const el = sheet(e);
      el.classList.remove("dragging");
      el.style.translate = "";
      if (dy > 80) close();
    },
  };
}

// 16px line icons.
const PATHS = {
  pages: "M8 3h9l4 4v11H8zM17 3v5h4M3 7v14h13",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  shield: "M12 3 4 6v5q0 6 8 10 8-4 8-10V6zM8.5 12l2 2 5-5",
  fit: "M3 5v14M21 5v14M6 12h12M9 9l-3 3 3 3m6-6 3 3-3 3",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  more: "M4 11a1 1 0 1 1 0 2 1 1 0 0 1 0-2m8 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2m8 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2",
  spark: "M10 3Q10 12 2 13Q10 13 10 22Q11 13 19 13Q11 12 10 3ZM19 2v6m-3-3h6",
  open: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  text: "M5 6V4h14v2M12 4v16M9 20h6",
  copy: "M8 8h11v11H8zM5 16V5h11",
  paste: "M9 4h6v3H9zM7 5H5v15h14V5h-2",
  redact: "M4 5h16v14H4zM7 10.5h10v3H7z",
  watermark: "M12 3c3 4 6 7.5 6 11a6 6 0 0 1-12 0c0-3.5 3-7 6-11zM5 5l14 14",
  minus: "M5 12h14",
  plus: "M12 5v14M5 12h14",
  search: "M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM21 21l-5-5",
  file: "M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM14 2v6h6M12 18v-6M9 15l3-3 3 3",
  undo: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
  redo: "M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3",
  addtext: "M4 7V5h11v2M9.5 5v14M7 19h5M17 13v6M14 16h6",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5h.01",
  sign: "M3 17c3-1 4-9 7-9 2 0-1 8 1 8s2-4 4-4 1 3 3 3 2-1 3-1M3 21h18",
  highlight: "M15 4l5 5-8 8H7v-5zM4 21h16",
  comment: "M4 5h16v11H9l-5 4z",
  lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
  close: "M6 6l12 12M18 6L6 18",
  up: "M6 15l6-6 6 6",
  down: "M6 9l6 6 6-6",
};
function Icon({ name }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

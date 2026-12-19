import { getDocument as open, GlobalWorkerOptions, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

// Every document is opened through here, so pdf.js can find its JPEG 2000 /
// JBIG2 decoders, standard fonts and colour profiles (served by vite.config.js).
// Without them those images draw as nothing and non-embedded fonts fall back.
// One worker thread for all of them: each rebuild opening its own started a
// new 1.3 MB worker every time.
const at = (dir) => new URL(`pdfjs/${dir}/`, document.baseURI).href;
let worker;
export const getDocument = (opts) =>
  open({
    worker: (worker ??= new PDFWorker()),
    wasmUrl: at("wasm"),
    standardFontDataUrl: at("standard_fonts"),
    iccUrl: at("iccs"),
    ...opts,
  });

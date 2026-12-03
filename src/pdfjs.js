import { getDocument as open, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

// Every document is opened through here, so pdf.js can find its JPEG 2000 /
// JBIG2 decoders, standard fonts and colour profiles (served by vite.config.js).
// Without them those images draw as nothing and non-embedded fonts fall back.
const at = (dir) => new URL(`pdfjs/${dir}/`, document.baseURI).href;
export const getDocument = (opts) =>
  open({
    wasmUrl: at("wasm"),
    standardFontDataUrl: at("standard_fonts"),
    iccUrl: at("iccs"),
    ...opts,
  });

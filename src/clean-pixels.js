import { cleanImageMark } from "./unmark.js";

// cleanImageMark (rgba changed in place; returns how many pixels changed). In
// the browser a worker does it: on a big scan it is seconds of pixel work,
// and the screen would stand still. Node (the tests) runs it here.
export async function cleanPixels(rgba, W, H) {
  if (typeof window === "undefined") return cleanImageMark(rgba, W, H);
  const worker = new Worker(new URL("./clean-worker.js", import.meta.url), { type: "module" });
  try {
    const { n, px } = await new Promise((ok, fail) => {
      worker.onmessage = ({ data }) => ok(data);
      worker.onerror = (e) => fail(new Error(e.message || "the image cleaner failed"));
      worker.postMessage({ px: rgba, W, H });
    });
    rgba.set(px);
    return n;
  } finally {
    worker.terminate();
  }
}

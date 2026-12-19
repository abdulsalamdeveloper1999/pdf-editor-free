import { cleanImageMark } from "./unmark.js";

// See cleanPixels.
self.onmessage = ({ data: { px, W, H } }) => {
  const n = cleanImageMark(px, W, H);
  self.postMessage({ n, px }, [px.buffer]);
};

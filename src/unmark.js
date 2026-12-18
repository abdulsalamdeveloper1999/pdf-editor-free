// Watermarks baked into a page image (a scan, or a page exported as a picture):
// a faint, even mark laid over the page. Each pixel is compared with the page
// background around it; the mark is the band of pixels all darkened by about
// the same fraction, lighter than the text. Those pixels are repainted from the
// background next to them, so tinted table cells keep their tint.

const BINS = 64; // darkening histogram, 0..1

// Per-pixel luminance and the background under it: the lightest pixel within
// `r`, which is wider than a text stroke, so text and mark both see paper.
export function measure(rgba, W, H) {
  const n = W * H;
  const L = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) L[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  const r = Math.max(4, Math.round(Math.min(W, H) / 200));
  const a = new Uint8Array(n);
  const B = new Uint8Array(n);
  // ponytail: O(n·r) max filter; van Herk/Gil-Werman if pages get huge
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let m = 0;
      for (let k = Math.max(0, x - r), e = Math.min(W - 1, x + r); k <= e; k++) if (L[y * W + k] > m) m = L[y * W + k];
      a[y * W + x] = m;
    }
  for (let x = 0; x < W; x++)
    for (let y = 0; y < H; y++) {
      let m = 0;
      for (let k = Math.max(0, y - r), e = Math.min(H - 1, y + r); k <= e; k++) if (a[k * W + x] > m) m = a[k * W + x];
      B[y * W + x] = m;
    }
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = B[i] > 40 ? (B[i] - L[i]) / B[i] : 0;
  return f;
}

// The mark's darkening, or 0 if the page has none: a clear peak in the light
// band that covers a real share of the page. Text edges spread evenly instead.
// Is the darkening band lo..hi present in most of a page's 8x8 cells? A tiled
// mark is; a tinted band or cell sits in a few rows.
function everywhere(f, W, H, lo, hi) {
  const hits = new Uint32Array(64);
  for (let i = 0; i < f.length; i++) if (f[i] >= lo && f[i] < hi) hits[(((i / W) | 0) * 8 / H | 0) * 8 + ((i % W) * 8 / W | 0)]++;
  const need = 0.01 * (f.length / 64); // a mark is a real share of each cell, not a few stray pixels
  return hits.filter((n) => n > need).length >= 40;
}

function peak(f, W, H) {
  const h = new Uint32Array(BINS);
  for (const v of f) if (v > 0.02 && v < 0.6) h[Math.floor(v * BINS)]++;
  // the tallest local maximum: tints and text edges only fall away from 0
  let best = 0;
  for (let b = 2; b < 0.5 * BINS; b++)
    if (h[b] >= h[b - 1] && h[b] >= h[b + 1] && h[b] > h[b - 2] && h[b] > h[b + 2] && h[b] > h[best]) best = b;
  if (!best) return 0;
  const around = (h[best - 1] + h[best] + h[best + 1]) || 0;
  // it stands above the histogram on at least one side (the other side may hold
  // another band, such as the edges of tinted cells)
  const side = (a, b) => Math.max(h[a] ?? 0, h[b] ?? 0);
  const floor = Math.max(1, Math.min(side(best - 4, best - 5), side(best + 4, best + 5)));
  // ponytail: thresholds tuned on generated samples; loosen if real marks are missed
  if (!(around > 0.004 * f.length && around > 6 * floor)) return 0;
  // a very faint mark (under 6% darkening) is told from a tint by where it is,
  // and from sensor noise on off-white paper (a bell of that size over most of
  // the page) by how little of the page it covers
  // ponytail: 20% of the page and 40 of 64 cells, from one real file and synthetic noise; tune on more scans
  if (best < 4 && (around > 0.2 * f.length || !everywhere(f, W, H, (best - 1) / BINS, (best + 2) / BINS))) return 0;
  return (best + 0.5) / BINS;
}

// Does this page picture carry a baked-in watermark?
export function hasImageMark(rgba, W, H) {
  return peak(measure(rgba, W, H), W, H) > 0;
}

// Paints the watermark out of `rgba` in place. Returns the pixels changed (0 if
// no mark was found).
export function cleanImageMark(rgba, W, H) {
  const f = measure(rgba, W, H);
  const f0 = peak(f, W, H);
  if (!f0) return 0;
  const lo = f0 * 0.35;
  const hi = f0 + Math.min(0.12, f0); // a faint mark leaves light edges and shading alone
  const n = W * H;
  const near = (i, fn) => {
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && xx < W && yy >= 0 && yy < H) fn(yy * W + xx);
      }
  };
  // 0 paper, 1 mark, 2 content (text, lines, logos: darker than the mark)
  const kind = new Uint8Array(n);
  for (let i = 0; i < n; i++) kind[i] = f[i] > hi ? 2 : f[i] >= lo ? 1 : 0;
  // the mark is one colour: a pixel as dark as it but of another colour (a red
  // stamp, a coloured logo) is content. Colour here is chroma, max - min channel.
  const chroma = (i) => Math.max(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]) - Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  const hues = [];
  for (let i = 0; i < n; i += 7) if (Math.abs(f[i] - f0) < 0.02) hues.push(chroma(i));
  hues.sort((a, b) => a - b);
  const c0 = hues[hues.length >> 1] ?? 0;
  // ponytail: chroma only, so a mark and a stamp of equal saturation but other hue mix; compare hue if they do
  for (let i = 0; i < n; i++) if (kind[i] === 1 && Math.abs(chroma(i) - c0) > 18) kind[i] = 2;
  // a mark pixel touching content is the content's own soft edge, unless it is
  // darkened just like the mark (the mark running into a letter)
  const core = kind.slice();
  for (let i = 0; i < n; i++)
    if (core[i] === 1 && Math.abs(f[i] - f0) > 0.04) near(i, (j) => core[j] === 2 && (kind[i] = 2));
  // long straight rules and borders (and the edge of a tinted cell, which reads
  // as darkened next to white paper) are kept, even when as light as the mark.
  // 3 = a line: never painted, but its colour fills the mark where it crosses
  // the line. Mark there is darker than the line itself, so it is still taken.
  const keepRuns = (len, step, count, at) => {
    const fs = new Float32Array(len);
    for (let s = 0; s < count; s++) {
      let run = 0;
      let gap = 0; // JPEG noise breaks a faint edge into pieces: a few px of paper don't end it
      for (let k = 0; k <= len; k++) {
        // content where the mark crosses the line doesn't end it
        const i = k < len ? at(s, k) : -1;
        if (i >= 0 && kind[i]) [run, gap] = [run + gap + 1, 0];
        else if (i >= 0 && run && gap < 3) gap++;
        else {
          k -= gap; // the run ended before the gap
          gap = 0;
          if (run > len / 8) {
            let m = 0;
            for (let b = k - run; b < k; b++) if (kind[at(s, b)] === 1) fs[m++] = f[at(s, b)];
            const line = fs.subarray(0, m).sort()[m >> 1];
            for (let b = k - run; b < k; b++) {
              const j = at(s, b);
              if (kind[j] === 1 && f[j] < line + f0 / 2) kind[j] = 3;
            }
          }
          run = 0;
        }
      }
    }
  };
  keepRuns(W, 1, H, (y, x) => y * W + x);
  keepRuns(H, W, W, (x, y) => y * W + x);

  // the mark's soft edge (and JPEG ringing) is fainter than `lo`: take the
  // faint pixels touching it too, or its outline stays behind
  for (let pass = 0; pass < 2; pass++) {
    const grow = [];
    for (let i = 0; i < n; i++)
      if (kind[i] === 0 && f[i] > 0.015) near(i, (j) => kind[j] === 1 && grow.push(i));
    for (const i of grow) kind[i] = 1;
  }

  // fill with the paper colour around it: an average over blocks of paper,
  // so the bright JPEG halo next to the mark isn't copied in as specks
  const S = 4;
  const gw = Math.ceil(W / S), gh = Math.ceil(H / S), g = gw * gh;
  const sum = [0, 1, 2, 3].map(() => new Float32Array(g)); // r, g, b, count
  for (let i = 0; i < n; i++) {
    if (kind[i] === 1 || kind[i] === 2) continue; // paper and lines fill the mark
    const c = (((i / W) | 0) / S | 0) * gw + ((i % W) / S | 0);
    for (let k = 0; k < 3; k++) sum[k][c] += rgba[i * 4 + k];
    sum[3][c]++;
  }
  const box = (a, K) => {
    const t = new Float32Array(g), o = new Float32Array(g);
    for (let y = 0; y < gh; y++)
      for (let x = 0, acc = 0; x < gw + K; x++) {
        if (x < gw) acc += a[y * gw + x];
        if (x - 2 * K - 1 >= 0) acc -= a[y * gw + x - 2 * K - 1];
        if (x - K >= 0) t[y * gw + x - K] = acc;
      }
    for (let x = 0; x < gw; x++)
      for (let y = 0, acc = 0; y < gh + K; y++) {
        if (y < gh) acc += t[y * gw + x];
        if (y - 2 * K - 1 >= 0) acc -= t[(y - 2 * K - 1) * gw + x];
        if (y - K >= 0) o[(y - K) * gw + x] = acc;
      }
    return o;
  };
  const paper = new Float32Array(g * 3);
  const done = new Uint8Array(g);
  // widen the window until every block has paper in reach (a huge mark)
  for (let K = 2; K < Math.max(gw, gh) * 2 && done.some((d) => !d); K *= 2) {
    const [r, gg, b, c] = sum.map((a) => box(a, K));
    for (let k = 0; k < g; k++)
      if (!done[k] && c[k]) [paper[k * 3], paper[k * 3 + 1], paper[k * 3 + 2], done[k]] = [r[k] / c[k], gg[k] / c[k], b[k] / c[k], 1];
  }
  // each mark pixel takes the colour between the paper either side of it, along
  // whichever axis has the same colour on both sides: along a tinted row's edge,
  // not across it. The block average is the fallback (a mark with no paper in line).
  const src = (i) => kind[i] === 0 || kind[i] === 3;
  const D = 64;
  // the paper pixel past the mark, one more step on to skip the JPEG halo
  const reach = (i, x, y, dx, dy) => {
    for (let d = 1; d <= D; d++) {
      const xx = x + dx * d, yy = y + dy * d;
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) return null;
      const j = yy * W + xx;
      if (!src(j)) continue;
      const x2 = xx + dx, y2 = yy + dy, k = y2 * W + x2;
      return x2 >= 0 && y2 >= 0 && x2 < W && y2 < H && src(k) ? [k, d + 1] : [j, d];
    }
    return null;
  };
  const diff = (a, b) => Math.abs(rgba[a * 4] - rgba[b * 4]) + Math.abs(rgba[a * 4 + 1] - rgba[b * 4 + 1]) + Math.abs(rgba[a * 4 + 2] - rgba[b * 4 + 2]);
  const fill = new Uint8ClampedArray(n * 3);
  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (kind[i] !== 1) continue;
    const x = i % W, y = (i / W) | 0;
    let best = null, score = Infinity;
    for (const [dx, dy] of [[1, 0], [0, 1]]) {
      const a = reach(i, x, y, -dx, -dy), b = reach(i, x, y, dx, dy);
      if (a && b && diff(a[0], b[0]) < score) [best, score] = [[a, b], diff(a[0], b[0])];
    }
    if (!best) continue;
    const [[a, da], [b, db]] = best;
    for (let k = 0; k < 3; k++) fill[i * 3 + k] = (rgba[a * 4 + k] * db + rgba[b * 4 + k] * da) / (da + db);
    filled[i] = 1;
  }
  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (kind[i] !== 1) continue;
    const c = (((i / W) | 0) / S | 0) * gw + ((i % W) / S | 0);
    if (!filled[i] && !done[c]) continue;
    for (let k = 0; k < 3; k++) rgba[i * 4 + k] = filled[i] ? fill[i * 3 + k] : paper[c * 3 + k];
    changed++;
  }
  // JPEG leaves a thin fringe, lighter or darker than the paper, around each
  // stroke; hidden by the stroke, it shows once the stroke is gone. Paper
  // pixels within 2 px of the mark that stray from the paper colour around
  // them take it, unless content or a line is that close (its own edge).
  const reachOf = (want, px) => {
    let m = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (want(kind[i])) m[i] = 1;
    for (let pass = 0; pass < px; pass++) {
      const next = m.slice();
      for (let i = 0; i < n; i++) if (m[i]) near(i, (j) => (next[j] = 1));
      m = next;
    }
    return m;
  };
  // In flat paper or tint the mark and the band around it, where JPEG rings a
  // few levels light and dark, take the paper colour from just beyond: the
  // median of an 11x11 window, leaving out the band itself. Near content or
  // a line the colours above stand, so edges stay where they are.
  const band = reachOf((k) => k === 1, 3);
  const nearContent = reachOf((k) => k === 2 || k === 3, 3);
  const orig = rgba.slice();
  const lumAt = (j) => (orig[j * 4] * 77 + orig[j * 4 + 1] * 150 + orig[j * 4 + 2] * 29) >> 8;
  const around = [];
  for (let i = 0; i < n; i++) {
    if (!band[i] || nearContent[i] || kind[i] === 2 || kind[i] === 3) continue;
    const x = i % W, y = (i / W) | 0;
    around.length = 0;
    for (let yy = Math.max(0, y - 5); yy <= Math.min(H - 1, y + 5); yy++)
      for (let xx = Math.max(0, x - 5); xx <= Math.min(W - 1, x + 5); xx++) {
        const j = yy * W + xx;
        if (!band[j] && kind[j] === 0) around.push(j);
      }
    if (around.length < 12) continue;
    around.sort((p, q) => lumAt(p) - lumAt(q));
    const m = around[around.length >> 1];
    if (kind[i] === 0 && Math.abs(lumAt(i) - lumAt(m)) <= 1) continue;
    for (let k = 0; k < 3; k++) rgba[i * 4 + k] = orig[m * 4 + k];
    if (kind[i] === 0) changed++;
  }
  return changed;
}

// Browser side of redact.js: blackens pixel rects in a JPEG image and
// re-encodes it. PDF ignores EXIF orientation, so the browser must too.
export async function blackenJpeg(bytes, w, h, rects) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }), {
    imageOrientation: "none",
  });
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0, w, h);
  g.fillStyle = "#000";
  for (const r of rects) g.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  return new Uint8Array(await blob.arrayBuffer());
}

// RGBA pixels -> JPEG bytes, for an image cleaned in redact.js.
export async function rgbaJpeg(rgba, w, h) {
  const c = new OffscreenCanvas(w, h);
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), w, h), 0, 0);
  const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  return new Uint8Array(await blob.arrayBuffer());
}

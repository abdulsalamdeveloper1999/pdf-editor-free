import { useEffect, useRef, useState } from "react";

// Draw or type a signature; it comes back as a trimmed transparent PNG.
const SCRIPT = "DancingScript_400Regular.ttf"; // served at /fonts (vite.config.js)
const FACE = "signature-script";
const INK = "#111";

// The canvas cropped to its ink -> { bytes, ratio }.
async function trimmed(canvas) {
  const { width, height } = canvas;
  const px = canvas.getContext("2d").getImageData(0, 0, width, height).data;
  let [l, t, r, b] = [width, height, -1, -1];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (px[(y * width + x) * 4 + 3]) {
        l = Math.min(l, x);
        r = Math.max(r, x);
        t = Math.min(t, y);
        b = Math.max(b, y);
      }
  const pad = 6;
  [l, t, r, b] = [Math.max(0, l - pad), Math.max(0, t - pad), Math.min(width - 1, r + pad), Math.min(height - 1, b + pad)];
  const out = document.createElement("canvas");
  out.width = r - l + 1;
  out.height = b - t + 1;
  out.getContext("2d").drawImage(canvas, -l, -t);
  const blob = await new Promise((ok) => out.toBlob(ok, "image/png"));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ratio: out.height / out.width };
}

export default function Signature({ onDone, onClose }) {
  const dlg = useRef(null);
  const pad = useRef(null);
  const last = useRef(null);
  const [tab, setTab] = useState("draw");
  const [name, setName] = useState("");
  const [inked, setInked] = useState(false);

  useEffect(() => {
    dlg.current.showModal();
    const face = new FontFace(FACE, `url(${new URL(`fonts/${SCRIPT}`, document.baseURI)})`);
    face.load().then((f) => document.fonts.add(f), () => {});
  }, []);

  const at = (e) => {
    const c = pad.current;
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height];
  };
  const stroke = (e) => {
    if (!last.current) return;
    const ctx = pad.current.getContext("2d");
    const p = at(e);
    Object.assign(ctx, { lineWidth: 7, lineCap: "round", lineJoin: "round", strokeStyle: INK });
    ctx.beginPath();
    ctx.moveTo(...last.current);
    ctx.lineTo(...p);
    ctx.stroke();
    last.current = p;
    setInked(true);
  };
  const clear = () => {
    pad.current.getContext("2d").clearRect(0, 0, pad.current.width, pad.current.height);
    setInked(false);
  };

  async function use() {
    let src = pad.current;
    if (tab === "type") {
      await document.fonts.load(`160px "${FACE}"`);
      src = document.createElement("canvas");
      const ctx = src.getContext("2d");
      ctx.font = `160px "${FACE}"`;
      src.width = Math.ceil(ctx.measureText(name).width) + 80;
      src.height = 300;
      ctx.font = `160px "${FACE}"`; // resizing the canvas reset it
      ctx.fillStyle = INK;
      ctx.fillText(name, 40, 200);
    }
    onDone(await trimmed(src));
  }

  const ready = tab === "draw" ? inked : name.trim();
  return (
    <dialog ref={dlg} className="sign" onClose={onClose}>
      <h2>Add your signature</h2>
      <div className="seg" role="tablist">
        {["draw", "type"].map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => (setTab(t), setInked(false))}>
            {t === "draw" ? "Draw" : "Type"}
          </button>
        ))}
      </div>
      {tab === "draw" ? (
        <canvas
          ref={pad}
          className="pad"
          width={1200}
          height={400}
          aria-label="Draw your signature here"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            last.current = at(e);
          }}
          onPointerMove={stroke}
          onPointerUp={() => (last.current = null)}
        />
      ) : (
        <input
          className="typed"
          autoFocus
          placeholder="Type your name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          style={{ fontFamily: `"${FACE}", cursive` }}
        />
      )}
      <div className="row end">
        {tab === "draw" && (
          <button className="ghost" onClick={clear} disabled={!inked}>
            Clear
          </button>
        )}
        <button onClick={() => dlg.current.close()}>Cancel</button>
        <button className="primary" disabled={!ready} onClick={use}>
          Place signature
        </button>
      </div>
    </dialog>
  );
}

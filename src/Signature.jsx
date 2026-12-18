import { useEffect, useMemo, useRef, useState } from "react";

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

export default function Signature({ last: previous, onDone, onClose }) {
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
  // one finger draws: a second one (or a palm) is ignored, not joined to it by a line
  const stroke = (e) => {
    if (last.current?.id !== e.pointerId) return;
    const ctx = pad.current.getContext("2d");
    const p = at(e);
    Object.assign(ctx, { lineWidth: 7, lineCap: "round", lineJoin: "round", strokeStyle: INK });
    ctx.beginPath();
    ctx.moveTo(...last.current.p);
    ctx.lineTo(...p);
    ctx.stroke();
    last.current = { id: e.pointerId, p };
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
  const lastUrl = useMemo(() => previous && URL.createObjectURL(new Blob([previous.bytes], { type: "image/png" })), [previous]);
  useEffect(() => () => lastUrl && URL.revokeObjectURL(lastUrl), [lastUrl]);
  return (
    <dialog ref={dlg} className="sign" aria-labelledby="sign-title" onClose={onClose}>
      <h2 id="sign-title">Add your signature</h2>
      {previous && (
        <button className="last-sig" onClick={() => onDone(previous)}>
          <img src={lastUrl} alt="" />
          Use last signature
        </button>
      )}
      <div className="seg" role="group" aria-label="Signature method">
        {["draw", "type"].map((t) => (
          <button key={t} aria-pressed={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t === "draw" ? "Draw" : "Type"}
          </button>
        ))}
      </div>
      {/* the pad stays mounted on the Type tab, so going back keeps the drawing */}
      <canvas
          ref={pad}
          className="pad"
          width={1200}
          height={400}
          aria-label="Draw your signature here"
          hidden={tab !== "draw"}
          onPointerDown={(e) => {
            if (last.current) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            last.current = { id: e.pointerId, p: at(e) };
          }}
          onPointerMove={stroke}
          onPointerUp={(e) => last.current?.id === e.pointerId && (last.current = null)}
          onPointerCancel={(e) => last.current?.id === e.pointerId && (last.current = null)}
        />
      {tab === "type" && (
        <input
          className="typed"
          autoFocus
          aria-label="Type your name"
          placeholder="Type your name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          style={{ fontFamily: `"${FACE}", cursive` }}
        />
      )}
      <p className="sub">Choose where to place it on the next screen. You can move and resize it there.</p>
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

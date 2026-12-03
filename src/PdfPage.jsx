import { useEffect, useRef, useState } from "react";
import { Util } from "pdfjs-dist";
import { countMatches } from "./text";

export default function PdfPage({
  p,
  edits,
  failed,
  placed,
  stale,
  onEdit,
  find,
  matchCase,
  mode,
  pastes,
  redactions,
  onUnredact,
  hidden,
  onArea,
  onPlace,
  onRemove,
}) {
  const canvasRef = useRef(null);
  const [sel, setSel] = useState(null); // [x0, y0, x1, y1] while dragging a copy box
  const [drag, setDrag] = useState(null); // { id, sx, sy, dx, dy } while moving a paste
  const local = (e) => {
    const r = e.currentTarget.parentElement.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    canvas.width = p.vp.width;
    canvas.height = p.vp.height;
    const task = p.page.render({ canvas, viewport: p.vp });
    task.promise.catch(() => {}); // cancelled on unmount / StrictMode re-run
    return () => task.cancel();
  }, [p]);

  return (
    <div className="page" style={{ width: p.vp.width, height: p.vp.height }}>
      <canvas ref={canvasRef} />
      <div className="layer">
        {p.items.filter((it) => !hidden(it)).map((it) => {
          // pdf.js text-layer placement: transform[4,5] is the baseline origin.
          const tx = Util.transform(p.vp.transform, it.transform);
          const size = Math.hypot(tx[2], tx[3]);
          const val = edits[it.id] ?? it.str;
          const changed = val !== it.str;
          const hit = countMatches(val, find, matchCase) > 0;
          // a right-aligned run is redrawn further left; follow it so the
          // click target stays on the text
          const moved = (placed[it.id] ?? 0) * p.vp.scale;
          // sideways text: the box turns with it, pinned at the text's top-left
          const angle = Math.atan2(tx[1], tx[0]);
          const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
          return (
            <span
              key={it.id}
              id={`t${it.id}`}
              className={`tx${changed ? " changed" : ""}${changed && stale ? " pending" : ""}${hit ? " hit" : ""}${failed.has(it.id) ? " failed" : ""}`}
              style={{
                left: `${tx[4] + size * sin - moved * cos}px`,
                top: `${tx[5] - size * cos - moved * sin}px`,
                transform: angle ? `rotate(${angle}rad)` : undefined,
                fontSize: `${size}px`,
                lineHeight: `${size}px`,
                // match the original run so the box covers it exactly while focused
                fontFamily: p.styles?.[it.fontName]?.fontFamily || "sans-serif",
                minWidth: `${it.width * p.vp.scale + moved}px`,
              }}
              contentEditable
              suppressContentEditableWarning
              spellCheck={false}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "Escape") {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) =>
                onEdit(it.id, e.currentTarget.textContent.replace(/ /g, " "))
              }
            >
              {val}
            </span>
          );
        })}
      </div>

      {pastes.map((q) => {
        const w = q.clip.box.right - q.clip.box.left;
        const h = q.clip.box.top - q.clip.box.bottom;
        const [a, b] = p.vp.convertToViewportPoint(q.x, q.y);
        const [c, d] = p.vp.convertToViewportPoint(q.x + w, q.y + h);
        const off = drag?.id === q.id ? drag : { dx: 0, dy: 0 };
        return (
          <div
            key={q.id}
            className="pasted"
            tabIndex={0}
            style={{
              left: Math.min(a, c) + off.dx,
              top: Math.min(b, d) + off.dy,
              width: Math.abs(c - a),
              height: Math.abs(d - b),
            }}
            onKeyDown={(e) => {
              if (e.key === "Delete" || e.key === "Backspace") onRemove(q.id);
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({ id: q.id, sx: e.clientX, sy: e.clientY, dx: 0, dy: 0 });
            }}
            onPointerMove={(e) =>
              drag?.id === q.id &&
              setDrag({ ...drag, dx: e.clientX - drag.sx, dy: e.clientY - drag.sy })
            }
            onPointerUp={(e) => {
              // read the end point from this event: the last move may not
              // have rendered yet
              if (drag?.id !== q.id) return;
              setDrag(null);
              const dx = e.clientX - drag.sx;
              const dy = e.clientY - drag.sy;
              if (dx || dy) onPlace((a + c) / 2 + dx, (b + d) / 2 + dy, q.id);
            }}
          />
        );
      })}

      {redactions.map((b) => {
        const [a, c] = p.vp.convertToViewportPoint(b.left, b.top);
        const [d, e] = p.vp.convertToViewportPoint(b.right, b.bottom);
        return (
          <div
            key={b.id}
            className={`redact${failed.has(b.id) ? " failed" : ""}`}
            tabIndex={0}
            title={failed.has(b.id) ? "Can't remove what is under this box yet" : "Redacted — press Delete to undo"}
            style={{ left: Math.min(a, d), top: Math.min(c, e), width: Math.abs(d - a), height: Math.abs(e - c) }}
            onKeyDown={(ev) => {
              if (ev.key === "Delete" || ev.key === "Backspace") onUnredact(b.id);
            }}
          />
        );
      })}

      {mode && (
        <div
          className="pick"
          onPointerDown={(e) => {
            if (mode === "paste") return onPlace(...local(e));
            e.currentTarget.setPointerCapture(e.pointerId);
            const [x, y] = local(e);
            setSel([x, y, x, y]);
          }}
          onPointerMove={(e) => sel && setSel([sel[0], sel[1], ...local(e)])}
          onPointerUp={(e) => {
            if (!sel) return;
            setSel(null);
            const r = [sel[0], sel[1], ...local(e)]; // as above: not the last render
            if (Math.abs(r[2] - r[0]) > 3 && Math.abs(r[3] - r[1]) > 3) onArea(r);
          }}
        >
          {sel && (
            <div
              className="sel"
              style={{
                left: Math.min(sel[0], sel[2]),
                top: Math.min(sel[1], sel[3]),
                width: Math.abs(sel[2] - sel[0]),
                height: Math.abs(sel[3] - sel[1]),
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

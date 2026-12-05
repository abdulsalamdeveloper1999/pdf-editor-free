import { useEffect, useMemo, useRef, useState } from "react";
import { AnnotationMode, Util } from "pdfjs-dist";
import { countMatches } from "./text";
import { NOTE, corners } from "./additions";

// The page as shown: its own /Rotate plus the turns the user gave it.
export const viewport = (page, scale, rot = 0) => page.getViewport({ scale, rotation: (page.rotate + rot) % 360 });

// Where a run of text with PDF transform `t` sits on screen: pdf.js text-layer
// placement, turned with the text, pinned at its top-left.
function placeText(vp, t) {
  const tx = Util.transform(vp.transform, t);
  const size = Math.hypot(tx[2], tx[3]);
  const angle = Math.atan2(tx[1], tx[0]);
  return { left: tx[4] + size * Math.sin(angle), top: tx[5] - size * Math.cos(angle), size, angle };
}

// Screen box around PDF-space points.
function screenBox(vp, pts) {
  const v = pts.map(([x, y]) => vp.convertToViewportPoint(x, y));
  const xs = v.map((p) => p[0]);
  const ys = v.map((p) => p[1]);
  return { left: Math.min(...xs), top: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

// Draws a pdf.js page into `ref` at `vp`, sharp on high-density screens.
// Form fields are left off when `forms` is set: inputs are drawn over them.
function usePageCanvas(ref, page, vp, forms) {
  useEffect(() => {
    const canvas = ref.current;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = `${vp.width}px`;
    canvas.style.height = `${vp.height}px`;
    const task = page.render({
      canvas,
      viewport: vp,
      transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      annotationMode: forms ? AnnotationMode.ENABLE_FORMS : AnnotationMode.ENABLE,
    });
    task.promise.catch(() => {}); // cancelled on unmount / StrictMode re-run
    return () => task.cancel();
  }, [ref, page, vp, forms]);
}

// A page preview in the thumbnail strip, with its page tools.
export function Thumb({ page, num, rot, active, onClick, first, last, only, onMove, onTurn, onDelete, onDropPage }) {
  const ref = useRef(null);
  const vp = useMemo(() => viewport(page, 132 / viewport(page, 1, rot).width, rot), [page, rot]);
  usePageCanvas(ref, page, vp, false);
  return (
    <div
      className={`thumb${active ? " active" : ""}`}
      draggable
      onDragStart={(e) => e.dataTransfer.setData("text/x-page", String(num - 1))}
      onDragOver={(e) => e.dataTransfer.types.includes("text/x-page") && e.preventDefault()}
      onDrop={(e) => {
        const from = e.dataTransfer.getData("text/x-page");
        if (from === "") return;
        e.preventDefault();
        e.stopPropagation();
        onDropPage(+from);
      }}
    >
      <button className="view" onClick={onClick} aria-label={`Page ${num}`} aria-current={active || undefined}>
        <canvas ref={ref} />
        <span>{num}</span>
      </button>
      <div className="page-tools">
        <button onClick={() => onMove(-1)} disabled={first} aria-label={`Move page ${num} earlier`} title="Move earlier">
          <Glyph d="M15 18l-6-6 6-6" />
        </button>
        <button onClick={onTurn} aria-label={`Rotate page ${num}`} title="Rotate">
          <Glyph d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" />
        </button>
        <button onClick={onDelete} disabled={only} aria-label={`Delete page ${num}`} title="Delete page">
          <Glyph d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" />
        </button>
        <button onClick={() => onMove(1)} disabled={last} aria-label={`Move page ${num} later`} title="Move later">
          <Glyph d="M9 6l6 6-6 6" />
        </button>
      </div>
    </div>
  );
}
const Glyph = ({ d }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

// The PDF-space transform of an added text: size, turned by its rotation.
const textTransform = (a) => {
  const r = ((a.rot ?? 0) * Math.PI) / 180;
  return [a.size * Math.cos(r), a.size * Math.sin(r), -a.size * Math.sin(r), a.size * Math.cos(r), a.x, a.y];
};

// Something the user added: drag to move, click to select (text: to edit).
function Added({ a, vp, failed, selected, onSelect, onMove, onResize, onChange, onRemove }) {
  const ref = useRef(null);
  const [off, setOff] = useState(null); // { sx, sy, dx, dy, resize } while dragging
  const down = (resize) => (e) => {
    if (a.kind === "text" && document.activeElement === ref.current) return; // editing: the caret moves
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setOff({ sx: e.clientX, sy: e.clientY, dx: 0, dy: 0, resize });
  };
  const move = (e) => off && setOff({ ...off, dx: e.clientX - off.sx, dy: e.clientY - off.sy });
  const up = (e) => {
    if (!off) return;
    // the end point comes from this event: the last move may not have rendered
    const [dx, dy] = [e.clientX - off.sx, e.clientY - off.sy];
    setOff(null);
    if (Math.abs(dx) + Math.abs(dy) > 3) off.resize ? onResize(dx) : onMove(dx, dy);
    else {
      onSelect();
      if (a.kind === "text") ref.current.focus();
    }
  };
  const drag = { onPointerDown: down(false), onPointerMove: move, onPointerUp: up };
  const shift = off && !off.resize ? `translate(${off.dx}px, ${off.dy}px)` : "";
  const remove = (e) => {
    if (e.key === "Delete" || e.key === "Backspace") onRemove();
  };
  const cls = `add ${a.kind}${selected ? " selected" : ""}${failed ? " failed" : ""}`;

  if (a.kind === "text") {
    const p = placeText(vp, textTransform(a));
    return (
      <>
        <span
          ref={ref}
          className={cls}
          {...drag}
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          title={failed ? "The font has no letters for some of this text" : undefined}
          style={{
            left: p.left,
            top: p.top,
            transform: `${shift} rotate(${p.angle}rad)`,
            fontSize: p.size,
            lineHeight: `${p.size}px`,
            "--add-ink": a.color,
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            const text = e.currentTarget.textContent.replace(/ /g, " ");
            if (text.trim()) onChange({ text });
            else onRemove();
          }}
        >
          {a.text}
        </span>
        {selected && (
          <Bar at={{ left: p.left, top: p.top }}>
            <label>
              Size
              <input
                type="number"
                min="1"
                value={a.size}
                onChange={(e) => +e.target.value > 0 && onChange({ size: +e.target.value })}
              />
            </label>
            <input type="color" aria-label="Colour" value={a.color} onChange={(e) => onChange({ color: e.target.value })} />
            <button onClick={onRemove}>Delete</button>
          </Bar>
        )}
      </>
    );
  }

  const pts =
    a.kind === "image"
      ? corners(a)
      : a.kind === "highlight"
        ? [[a.left, a.bottom], [a.right, a.top]]
        : [[a.x, a.y], [a.x + NOTE, a.y - NOTE]];
  const b = screenBox(vp, pts);
  const grow = off?.resize ? Math.max(8, b.width + off.dx) / b.width : 1;
  return (
    <>
      <div
        className={cls}
        tabIndex={0}
        {...drag}
        onKeyDown={remove}
        aria-label={a.kind === "comment" ? `Comment: ${a.text}` : a.kind}
        style={{ left: b.left, top: b.top, width: b.width * grow, height: b.height * grow, transform: shift || undefined }}
      >
        {a.kind === "image" && selected && (
          <span className="grip" onPointerDown={down(true)} onPointerMove={move} onPointerUp={up} aria-hidden="true" />
        )}
      </div>
      {selected && (
        <Bar at={{ left: b.left, top: a.kind === "comment" ? b.top + b.height + 6 : b.top }} below={a.kind === "comment"}>
          {a.kind === "comment" && <Note text={a.text} onDone={(text) => (text.trim() ? onChange({ text }) : onRemove())} />}
          <button onClick={onRemove}>Delete</button>
        </Bar>
      )}
    </>
  );
}

// The little toolbar above a selected addition.
const Bar = ({ at, below, children }) => (
  <div className={`bar${below ? " below" : ""}`} style={{ left: at.left, top: at.top }} onPointerDown={(e) => e.stopPropagation()}>
    {children}
  </div>
);

const Note = ({ text, onDone }) => (
  <textarea
    className="note-text"
    autoFocus
    defaultValue={text}
    placeholder="Write a comment"
    rows={3}
    onBlur={(e) => onDone(e.target.value)}
    onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
  />
);

// A form field, filled in place.
function Field({ f, vp, value, onField }) {
  const b = screenBox(vp, [[f.rect[0], f.rect[1]], [f.rect[2], f.rect[3]]]);
  const style = { left: b.left, top: b.top, width: b.width, height: b.height, fontSize: Math.min(b.height * 0.7, 16 * vp.scale / 1.5) };
  const common = { className: `field-input ${f.kind}`, style, disabled: f.readOnly, "aria-label": f.name };
  if (f.kind === "check")
    return <input type="checkbox" {...common} checked={!!value} onChange={(e) => onField(f.name, e.target.checked)} />;
  if (f.kind === "radio")
    return <input type="radio" {...common} name={`${f.name}@${f.id}`} checked={value === f.on} onChange={() => onField(f.name, f.on)} />;
  if (f.kind === "choice")
    return (
      <select {...common} value={value} onChange={(e) => onField(f.name, e.target.value)}>
        <option value="" />
        {f.options.map((o) => <option key={o}>{o}</option>)}
      </select>
    );
  const Tag = f.multiLine ? "textarea" : "input";
  // committed on blur: one undo step per field, not per letter
  return <Tag key={value} {...common} defaultValue={value} onBlur={(e) => e.target.value !== value && onField(f.name, e.target.value)} />;
}

export default function PdfPage({
  p,
  at,
  rot,
  scale,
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
  onPoint,
  onPlace,
  onRemove,
  adds,
  draft,
  onDraft,
  selected,
  onSelect,
  onMoveAdd,
  onResizeAdd,
  onChangeAdd,
  onRemoveAdd,
  values,
  onField,
}) {
  const canvasRef = useRef(null);
  const draftRef = useRef(null);
  const [sel, setSel] = useState(null); // [x0, y0, x1, y1] while dragging a box
  const [drag, setDrag] = useState(null); // { id, sx, sy, dx, dy } while moving a paste
  const local = (e) => {
    const r = e.currentTarget.parentElement.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  const vp = useMemo(() => viewport(p.page, scale, rot), [p.page, scale, rot]);
  usePageCanvas(canvasRef, p.page, vp, p.fields.length > 0);
  useEffect(() => draftRef.current?.focus(), [draft]);

  const boxModes = ["copy", "redact", "highlight"]; // drag a box; the rest are a click

  return (
    <div
      className={`page${mode ? ` mode-${mode}` : ""}`}
      data-page={at}
      style={{ width: vp.width, height: vp.height }}
      onPointerDown={(e) => (e.target === e.currentTarget || e.target.classList.contains("layer")) && onSelect(null)}
    >
      <canvas ref={canvasRef} />
      <div className="layer">
        {p.items.filter((it) => !hidden(it)).map((it) => {
          const val = edits[it.id] ?? it.str;
          const changed = val !== it.str;
          const hit = countMatches(val, find, matchCase) > 0;
          // a right-aligned run is redrawn further left; follow it so the
          // click target stays on the text
          const moved = (placed[it.id] ?? 0) * vp.scale;
          const t = placeText(vp, it.transform);
          const [cos, sin] = [Math.cos(t.angle), Math.sin(t.angle)];
          return (
            <span
              key={it.id}
              id={`t${it.id}`}
              className={`tx${changed ? " changed" : ""}${changed && stale ? " pending" : ""}${hit ? " hit" : ""}${failed.has(it.id) ? " failed" : ""}`}
              style={{
                left: `${t.left - moved * cos}px`,
                top: `${t.top - moved * sin}px`,
                transform: t.angle ? `rotate(${t.angle}rad)` : undefined,
                fontSize: `${t.size}px`,
                lineHeight: `${t.size}px`,
                // match the original run so the box covers it exactly while focused
                fontFamily: p.styles?.[it.fontName]?.fontFamily || "sans-serif",
                minWidth: `${it.width * vp.scale + moved}px`,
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

      {p.fields.map((f) => (
        <Field key={f.id} f={f} vp={vp} value={values[f.name] ?? f.value} onField={onField} />
      ))}

      {pastes.map((q) => {
        const w = q.clip.box.right - q.clip.box.left;
        const h = q.clip.box.top - q.clip.box.bottom;
        const b = screenBox(vp, [[q.x, q.y], [q.x + w, q.y + h]]);
        const off = drag?.id === q.id ? drag : { dx: 0, dy: 0 };
        return (
          <div
            key={q.id}
            className="pasted"
            tabIndex={0}
            style={{ left: b.left + off.dx, top: b.top + off.dy, width: b.width, height: b.height }}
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
              if (dx || dy) onPlace(b.left + b.width / 2 + dx, b.top + b.height / 2 + dy, q.id);
            }}
          />
        );
      })}

      {adds.map((a) => (
        <Added
          key={a.id}
          a={a}
          vp={vp}
          failed={failed.has(a.id)}
          selected={selected === a.id}
          onSelect={() => onSelect(a.id)}
          onMove={(dx, dy) => onMoveAdd(a.id, dx, dy)}
          onResize={(dx) => onResizeAdd(a.id, dx)}
          onChange={(patch) => onChangeAdd(a.id, patch)}
          onRemove={() => onRemoveAdd(a.id)}
        />
      ))}

      {draft?.kind === "text" && (() => {
        const d = placeText(vp, textTransform(draft));
        return (
          <span
            ref={draftRef}
            className="add text draft"
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            style={{ left: d.left, top: d.top, transform: `rotate(${d.angle}rad)`, fontSize: d.size, lineHeight: `${d.size}px`, "--add-ink": draft.color }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === "Escape") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
            onBlur={(e) => onDraft(e.currentTarget.textContent.replace(/ /g, " "))}
          />
        );
      })()}
      {draft?.kind === "comment" && (() => {
        const b = screenBox(vp, [[draft.x, draft.y], [draft.x + NOTE, draft.y - NOTE]]);
        return (
          <>
            <div className="add comment draft" style={{ left: b.left, top: b.top, width: b.width, height: b.height }} />
            <Bar at={{ left: b.left, top: b.top + b.height + 6 }} below>
              <Note text="" onDone={onDraft} />
            </Bar>
          </>
        );
      })()}

      {redactions.map((b) => {
        const s = screenBox(vp, [[b.left, b.top], [b.right, b.bottom]]);
        return (
          <div
            key={b.id}
            className={`redact${failed.has(b.id) ? " failed" : ""}`}
            tabIndex={0}
            title={failed.has(b.id) ? "Can't remove what is under this box yet" : "Redacted — press Delete to undo"}
            style={s}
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
            if (!boxModes.includes(mode)) {
              // the tool ends on this press; without this the rest of the
              // click lands on the text below and starts editing it
              e.preventDefault();
              return onPoint(...local(e));
            }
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
              className={`sel${mode === "highlight" ? " hl" : ""}`}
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

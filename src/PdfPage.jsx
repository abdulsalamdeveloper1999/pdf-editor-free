import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
// Only pages within a screen or so of view are drawn: iOS blanks pages, or
// closes the app, once canvases take a few hundred MB.
function usePageCanvas(ref, page, vp, forms, onDrawn) {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver((list) => setNear(list.at(-1).isIntersecting), { // the latest, if a fast scroll queued several
      root: ref.current.closest("main, .thumbs"), // the scroller: a margin only reaches past its own edges
      rootMargin: "50% 0px",
    });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [ref]);
  useEffect(() => {
    const shown = ref.current;
    // iOS won't make a canvas over ~16.7M pixels (it stays blank): zoomed in,
    // the page is drawn a little less sharp instead
    const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(16e6 / (vp.width * vp.height)));
    // the old picture stretches to the new size until the new one is drawn:
    // resizing a canvas blanks it, which flashed white on every zoom
    shown.style.width = `${vp.width}px`;
    shown.style.height = `${vp.height}px`;
    if (!near) {
      shown.width = shown.height = 0; // its memory goes back
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    const task = page.render({
      canvas,
      viewport: vp,
      transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      annotationMode: forms ? AnnotationMode.ENABLE_FORMS : AnnotationMode.ENABLE,
    });
    task.promise
      .then(() => {
        shown.width = canvas.width;
        shown.height = canvas.height;
        shown.getContext("2d").drawImage(canvas, 0, 0);
      })
      .catch(() => {}) // cancelled on unmount / StrictMode re-run
      .finally(() => {
        canvas.width = canvas.height = 0; // iOS caps total canvas memory
        onDrawn?.();
      });
    return () => task.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new onDrawn is no reason to redraw
  }, [ref, page, vp, forms, near]);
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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The PDF-space transform of an added text: size, turned by its rotation.
const textTransform = (a) => {
  const r = ((a.rot ?? 0) * Math.PI) / 180;
  return [a.size * Math.cos(r), a.size * Math.sin(r), -a.size * Math.sin(r), a.size * Math.cos(r), a.x, a.y];
};

// Something the user added: drag to move, click to select (text: to edit).
function Added({ a, vp, failed, pending, selected, onSelect, onMove, onResize, onChange, onRemove }) {
  const ref = useRef(null);
  const [off, setOff] = useState(null); // { id, sx, sy, dx, dy, resize } while dragging
  // one finger drags; a second one means a pinch (App resizes or zooms), so the drag is dropped
  const down = (e) => {
    if (a.kind === "text" && document.activeElement === ref.current) return; // editing: the caret moves
    e.preventDefault();
    e.stopPropagation();
    if (off || !e.isPrimary) return setOff(null);
    if (a.kind === "image") onSelect();
    e.currentTarget.setPointerCapture(e.pointerId);
    const resize = !!e.target.closest(".grip");
    setOff({ id: e.pointerId, sx: e.clientX, sy: e.clientY, dx: 0, dy: 0, resize });
  };
  const mine = (e) => off && off.id === e.pointerId;
  const move = (e) => {
    if (!mine(e)) return;
    // a pinch started (App): it resizes this, or zooms the page; either way no drag
    if (e.currentTarget.closest("[data-pinch]")) return setOff(null);
    setOff({ ...off, dx: e.clientX - off.sx, dy: e.clientY - off.sy });
  };
  const cancel = (e) => mine(e) && setOff(null);
  const up = (e) => {
    if (!mine(e)) return;
    if (e.currentTarget.closest("[data-pinch]")) return setOff(null);
    // the end point comes from this event: the last move may not have rendered
    const [dx, dy] = [e.clientX - off.sx, e.clientY - off.sy];
    setOff(null);
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      if (off.resize) onResize(scaleOf(dx, dy));
      else onMove(...keep(dx, dy));
    } else {
      onSelect();
      if (a.kind === "text") ref.current.focus();
    }
  };
  const drag = { onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: cancel, onLostPointerCapture: cancel };
  const remove = (e) => {
    if (e.key === "Delete" || e.key === "Backspace") onRemove();
  };
  const pts =
    a.kind === "image"
      ? corners(a)
      : a.kind === "highlight"
        ? [[a.left, a.bottom], [a.right, a.top]]
        : a.kind === "comment"
          ? [[a.x, a.y], [a.x + NOTE, a.y - NOTE]]
          : null;
  const b = pts && screenBox(vp, pts);
  // an image stays on its page: the drag stops at the edge (App clamps the drop the same way)
  const keep = (dx, dy) =>
    a.kind === "image"
      ? [clamp(dx, -b.left, vp.width - b.left - b.width), clamp(dy, -b.top, vp.height - b.top - b.height)]
      : [dx, dy];
  // The corner grip keeps the opposite corner fixed.
  const scaleOf = (dx, dy) => {
    // Project the drag onto the diagonal so small vertical drift on a thin signature is harmless.
    const k = 1 + (dx * b.width + dy * b.height) / (b.width ** 2 + b.height ** 2);
    return clamp(k, Math.min(1, 24 / b.width), Math.min((vp.width - b.left) / b.width, (vp.height - b.top) / b.height));
  };
  const url = useMemo(() => a.bytes && URL.createObjectURL(new Blob([a.bytes])), [a.bytes]);
  useEffect(() => () => url && URL.revokeObjectURL(url), [url]);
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
            transform: `${off ? `translate(${off.dx}px, ${off.dy}px) ` : ""}rotate(${p.angle}rad)`,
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
          <Bar at={{ left: p.left, top: p.top, bottom: p.top + p.size }}>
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

  const grow = off?.resize ? scaleOf(off.dx, off.dy) : 1;
  const [mx, my] = off && !off.resize ? keep(off.dx, off.dy) : [0, 0];
  return (
    <>
      <div
        className={cls}
        tabIndex={0}
        data-id={a.id}
        {...drag}
        onKeyDown={remove}
        aria-label={a.kind === "comment" ? `Comment: ${a.text}` : a.signature ? "Signature" : a.kind}
        style={{
          "--preview": url ? `url(${url})` : undefined,
          left: b.left + mx,
          top: b.top + my,
          width: b.width * grow,
          height: b.height * grow,
        }}
      >
        {/* the picture itself moves with the finger, not just an outline */}
        {a.kind === "image" && (off || (pending && selected)) && <img className="ghost" src={url} alt="" draggable={false} />}
        {a.kind === "image" && selected && <span className="grip" aria-hidden="true" />}
      </div>
      {selected && a.kind !== "image" && (
        <Bar at={{ left: b.left, top: a.kind === "comment" ? b.top + b.height + 6 : b.top, bottom: b.top + b.height }} below={a.kind === "comment"}>
          {a.kind === "comment" && <Note text={a.text} onDone={(text) => (text.trim() ? onChange({ text }) : onRemove())} />}
          <button onClick={onRemove}>Delete</button>
        </Bar>
      )}
    </>
  );
}

// The little toolbar above a selected addition. `at.bottom`: the item's lower
// edge, where it goes instead when there is no room above (the top of a page).
// It is kept inside the page left and right.
function Bar({ at, below, children }) {
  const ref = useRef(null);
  const under = !below && at.bottom != null && at.top < 48;
  useLayoutEffect(() => {
    const el = ref.current;
    const room = el.parentElement.clientWidth - el.offsetWidth - 4;
    el.style.left = `${Math.max(4, Math.min(at.left, room))}px`;
  });
  return (
    <div
      ref={ref}
      className={`bar${below ? " below" : ""}${under ? " under" : ""}`}
      style={{ left: at.left, top: under ? at.bottom + 8 : at.top }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

// Done ends it by blurring it, as a tap elsewhere does; pressing Done mustn't blur it first
const Note = ({ text, onDone }) => (
  <>
    <textarea
      className="note-text"
      autoFocus
      defaultValue={text}
      placeholder="Write a comment"
      rows={3}
      onBlur={(e) => onDone(e.target.value)}
      onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
    />
    <button className="primary" onPointerDown={(e) => e.preventDefault()} onClick={(e) => e.currentTarget.previousElementSibling.blur()}>
      Done
    </button>
  </>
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
  onDrawn,
  selected,
  onSelect,
  onMoveAdd,
  onResizeAdd,
  onChangeAdd,
  onRemoveAdd,
  values,
  onField,
  outline, // boxes (page space) of the watermark being reviewed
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
  usePageCanvas(canvasRef, p.page, vp, p.fields.length > 0, onDrawn);
  useEffect(() => draftRef.current?.focus(), [draft]);

  const boxModes = ["copy", "redact", "highlight"]; // drag a box; the rest are a click

  return (
    <div
      className={`page${mode ? ` mode-${mode}` : ""}`}
      data-page={at}
      style={{ width: vp.width, height: vp.height }}
      onClick={(e) => (e.target === e.currentTarget || e.target.classList.contains("layer") || e.target.classList.contains("tx")) && onSelect(null)}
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
              onBlur={(e) => {
                // tapped in and out without typing: no change, no undo step
                const text = e.currentTarget.textContent.replace(/ /g, " ");
                if (text !== val) onEdit(it.id, text);
              }}
            >
              {val}
            </span>
          );
        })}
      </div>

      {outline?.map((b, k) => {
        const r = screenBox(vp, [[b.left, b.bottom], [b.right, b.top]]);
        return <div key={k} className="mark-region" style={{ left: r.left, top: r.top, width: r.width, height: r.height }} />;
      })}

      {p.fields.map((f) => (
        <Field key={f.id} f={f} vp={vp} value={values[f.name] ?? f.value} onField={onField} />
      ))}

      {pastes.map((q) => {
        const w = q.clip.box.right - q.clip.box.left;
        const h = q.clip.box.top - q.clip.box.bottom;
        const b = screenBox(vp, [[q.x, q.y], [q.x + w, q.y + h]]);
        const off = drag?.id === q.id ? drag : { dx: 0, dy: 0 };
        return (
          <Fragment key={q.id}>
          <div
            className={`pasted${selected === q.id ? " selected" : ""}`}
            tabIndex={0}
            style={{ left: b.left + off.dx, top: b.top + off.dy, width: b.width, height: b.height }}
            onKeyDown={(e) => {
              if (e.key === "Delete" || e.key === "Backspace") onRemove(q.id);
            }}
            onPointerDown={(e) => {
              if (drag) return setDrag(null); // a second finger: a pinch, not a drag
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({ id: q.id, pointer: e.pointerId, sx: e.clientX, sy: e.clientY, dx: 0, dy: 0 });
            }}
            onPointerMove={(e) =>
              drag?.pointer === e.pointerId &&
              setDrag(e.currentTarget.closest("[data-pinch]") ? null : { ...drag, dx: e.clientX - drag.sx, dy: e.clientY - drag.sy })
            }
            onPointerCancel={(e) => drag?.pointer === e.pointerId && setDrag(null)}
            onLostPointerCapture={(e) => drag?.pointer === e.pointerId && setDrag(null)}
            onPointerUp={(e) => {
              // read the end point from this event: the last move may not
              // have rendered yet
              if (drag?.id !== q.id || drag.pointer !== e.pointerId) return;
              setDrag(null);
              const dx = e.clientX - drag.sx;
              const dy = e.clientY - drag.sy;
              // a tap selects it, so a touch screen can delete it from the bar
              if (Math.abs(dx) + Math.abs(dy) > 3) onPlace(b.left + b.width / 2 + dx, b.top + b.height / 2 + dy, q.id);
              else onSelect(q.id);
            }}
          />
          {selected === q.id && (
            <Bar at={{ left: b.left, top: b.top, bottom: b.top + b.height }}>
              <button onClick={() => onRemove(q.id)}>Delete</button>
            </Bar>
          )}
          </Fragment>
        );
      })}

      {adds.map((a) => (
        <Added
          key={a.id}
          a={a}
          vp={vp}
          failed={failed.has(a.id)}
          pending={stale}
          selected={selected === a.id}
          onSelect={() => onSelect(a.id)}
          onMove={(dx, dy) => onMoveAdd(a.id, dx, dy)}
          onResize={(k) => onResizeAdd(a.id, k)}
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
          <Fragment key={b.id}>
            <div
              className={`redact${failed.has(b.id) ? " failed" : ""}${selected === b.id ? " selected" : ""}`}
              tabIndex={0}
              title={failed.has(b.id) ? "Can't remove what is under this box yet" : "Redacted — click it to remove it"}
              style={s}
              // a tap selects it: the bar's Delete works on a touch screen, which has no Delete key
              onClick={() => onSelect(b.id)}
              onKeyDown={(ev) => {
                if (ev.key === "Delete" || ev.key === "Backspace") onUnredact(b.id);
              }}
            />
            {selected === b.id && (
              <Bar at={{ left: s.left, top: s.top, bottom: s.top + s.height }}>
                <button onClick={() => onUnredact(b.id)}>Delete</button>
              </Bar>
            )}
          </Fragment>
        );
      })}

      {mode && (
        <div
          className={`pick${boxModes.includes(mode) ? " box" : ""}`}
          // a tap places: on click, so a scroll or pinch that starts on the page places nothing
          onClick={(e) => !boxModes.includes(mode) && onPoint(...local(e))}
          onPointerDown={(e) => {
            if (!boxModes.includes(mode)) return;
            // a second finger: two fingers scroll and zoom (App), so no box
            if (sel) return setSel(null);
            e.currentTarget.setPointerCapture(e.pointerId);
            const [x, y] = local(e);
            setSel([x, y, x, y, e.pointerId]);
          }}
          onPointerMove={(e) => sel?.[4] === e.pointerId && setSel([sel[0], sel[1], ...local(e), sel[4]])}
          onPointerCancel={() => setSel(null)}
          onPointerUp={(e) => {
            if (sel?.[4] !== e.pointerId) return;
            setSel(null);
            const r = [sel[0], sel[1], ...local(e)]; // the end point from this event, not the last render
            // a highlight swiped flat along a line takes the height of the text it crosses
            if (mode === "highlight" && Math.abs(r[3] - r[1]) <= 3) {
              const box = e.currentTarget.parentElement.getBoundingClientRect();
              const y = (r[1] + r[3]) / 2;
              const [l, rt] = [Math.min(r[0], r[2]), Math.max(r[0], r[2])];
              const on = [...e.currentTarget.parentElement.querySelectorAll(".tx")]
                .map((el) => el.getBoundingClientRect())
                .map((b) => [b.left - box.left, b.top - box.top, b.right - box.left, b.bottom - box.top])
                .filter(([x0, y0, x1, y1]) => y0 <= y && y <= y1 && x0 < rt && x1 > l);
              if (on.length) [r[1], r[3]] = [Math.min(...on.map((b) => b[1])), Math.max(...on.map((b) => b[3]))];
            }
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

// The watermarks found in the file: what each is, how sure the app is, where
// it is (outlined on the pages when shown), and removing them one by one or
// all at once, with a Before/After switch to check the result.

const KIND = {
  text: "Text",
  vector: "Vector",
  image: "Image",
  flattened: "In page image",
  annotation: "Annotation",
  tagged: "Tagged",
};

// "page 3", "pages 1–4", "pages 1, 3, 7"
function pageList(pages) {
  const n = pages.map((i) => i + 1);
  if (n.length === 1) return `page ${n[0]}`;
  const runs = n.every((v, k) => !k || v === n[k - 1] + 1);
  return runs ? `pages ${n[0]}–${n.at(-1)}` : `pages ${n.slice(0, 6).join(", ")}${n.length > 6 ? "…" : ""}`;
}

export default function WatermarkPanel({ scan, working, removed, tapped, focus, onFocus, onRemove, onRestore, before, onBefore, onTap, onClose, grab, Icon, compact }) {
  const open = scan.items.filter((it) => !removed.has(it.id));
  const removable = open.filter((it) => !it.unreliable && !it.oneByOne);
  const done = scan.items.length - open.length + tapped;
  const logos = scan.items.filter((it) => it.oneByOne).length; // the banner leaves these out
  return (
    <aside className="panel marks" aria-label="Watermarks">
      <section>
        <h3 {...grab}>
          Watermarks
          <button className="ghost icon-only sheet-close" autoFocus={compact} onClick={onClose} aria-label="Close">
            <Icon name="close" />
          </button>
        </h3>
        {scan.state === "running" && (
          <div className="scan-progress" role="status">
            <progress max={scan.total || undefined} value={scan.total ? scan.done : undefined} aria-label="Checking for watermarks" />
            <p className="note">Checking for watermarks{scan.total ? ` — page ${scan.done} of ${scan.total}` : "…"}</p>
          </div>
        )}
        {scan.state === "failed" && <p className="note warn" role="alert">Could not check this file for watermarks — {scan.error}</p>}
        {scan.signed && (
          <p className="note warn">
            <Icon name="shield" /> This file is digitally signed. Removing anything from it will break the signature.
          </p>
        )}
        {scan.state === "done" && scan.items.length > 0 && (
          <p className="note" role="status">
            Scan finished: {scan.items.length} found
            {logos > 0 && ` (${logos} could be ${logos === 1 ? "a logo" : "logos"})`}
          </p>
        )}
        {scan.state === "done" && !scan.items.length && (
          <p className="note">No watermarks found. If you can see one, choose Tap one on the page below.</p>
        )}
        {scan.items.length > 0 && (
          <ul className="mark-list">
            {scan.items.map((it) => {
              const gone = removed.has(it.id);
              return (
                <li key={it.id} className={`${focus === it.id ? "on" : ""}${gone ? " gone" : ""}`}>
                  <button className="mark-pick" onClick={() => onFocus(it)} aria-pressed={focus === it.id}>
                    <span className={`chip kind-${it.kind}`}>{KIND[it.kind]}</span>
                    <b>{it.label}</b>
                    <small>
                      {Math.round(it.confidence * 100)}% sure · {pageList(it.pages)}
                    </small>
                  </button>
                  {it.caution && !gone && <p className="caution">{it.caution}</p>}
                  {it.unreliable && <p className="unreliable">Can't be removed reliably: {it.unreliable}</p>}
                  {it.oneByOne && !gone && <p className="caution">Could be a logo, so Remove all leaves it. Check it before removing.</p>}
                  {gone ? (
                    <>
                      <span className="mark-done">Removed</span>
                      <button className="mark-remove" disabled={working} onClick={() => onRestore(it)}>
                        Restore
                      </button>
                    </>
                  ) : (
                    !it.unreliable && (
                      <button className="mark-remove" disabled={working} onClick={() => onRemove([it])}>
                        Remove
                      </button>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {tapped > 0 && (
          <p className="note" role="status">
            {tapped} removed with Tap one. Undo brings {tapped === 1 ? "it" : "them"} back.
          </p>
        )}
        <div className="mark-actions">
          {removable.length > 1 && (
            <button className="primary" disabled={working} onClick={() => onRemove(removable)}>
              Remove all {removable.length}
            </button>
          )}
          <button onClick={onTap}>Tap one on the page</button>
        </div>
        {done > 0 && (
          <div className="compare" role="group" aria-label="Compare">
            <button aria-pressed={before} className={before ? "on" : ""} onClick={() => onBefore(true)}>
              Before
            </button>
            <button aria-pressed={!before} className={before ? "" : "on"} onClick={() => onBefore(false)}>
              After
            </button>
          </div>
        )}
        {done > tapped && <p className="note">Check the pages, then download. Restore brings any watermark back.</p>}
      </section>
    </aside>
  );
}

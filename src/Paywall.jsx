import { useEffect, useRef, useState } from "react";
import { CHECKOUT, FREE_DOWNLOADS, PLANS, activate } from "./pro";
import { track } from "./track";

// Shown when a download uses Pro features and the free ones are used up.
export default function Paywall({ onClose, onUnlocked }) {
  const dlg = useRef(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => dlg.current.showModal(), []);

  async function unlock(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await activate(key);
      onUnlocked();
    } catch (err) {
      setError(err.message === "Failed to fetch" ? "No connection — activating a key needs the internet once" : err.message);
      setBusy(false);
    }
  }

  return (
    <dialog ref={dlg} className="paywall" onClose={onClose}>
      <h2>Unlock Pro</h2>
      <p className="lede">
        You've used your {FREE_DOWNLOADS} free Pro downloads. Redaction, OCR, folder find and replace, password protection and
        watermark removal need Pro. Everything else stays free.
      </p>
      <div className="plans">
        {PLANS.map((p) => (
          <a
            key={p.id}
            className={`plan${p.id === "yearly" ? " best" : ""}`}
            href={CHECKOUT[p.id] || undefined}
            target="_blank"
            rel="noreferrer"
            aria-disabled={!CHECKOUT[p.id]}
            onClick={() => track("plan-clicked", { plan: p.id, from: "paywall" })}
          >
            <b>{p.name}</b>
            <span className="price">{p.price}</span>
            <span className="per">{p.per}</span>
            {p.note && <span className="tag">{p.note}</span>}
          </a>
        ))}
      </div>
      <form className="key" onSubmit={unlock}>
        <label htmlFor="licence">Already bought? Enter your licence key from the receipt email.</label>
        <div className="row">
          <input id="licence" value={key} onChange={(e) => setKey(e.target.value)} placeholder="XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX" />
          <button className="primary" disabled={!key.trim() || busy}>
            {busy ? "Checking…" : "Activate"}
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </form>
      <p className="fine">Your files still never leave this device. Only the key is checked with our payment provider, Dodo Payments.</p>
      <div className="row end">
        <button onClick={() => dlg.current.close()}>Not now</button>
      </div>
    </dialog>
  );
}

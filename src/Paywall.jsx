import { useEffect, useRef, useState } from "react";
import { CHECKOUT, FREE_DOWNLOADS, PLANS, activate, launchCode, launchFree } from "./pro";
import { buyInStore, native, restoreStore, storePrices, webCheckoutAllowed } from "./native";
import { track } from "./track";

// Shown when a download uses Pro features and the free ones are used up, or from the launch banner.
export default function Paywall({ onClose, onUnlocked }) {
  const dlg = useRef(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [prices, setPrices] = useState(null); // app only: Apple prices by plan
  const [webOk, setWebOk] = useState(!native); // app only: US App Store may link to web checkout
  const code = launchCode();
  // focus the title, not the first plan, so no plan opens looking selected
  useEffect(() => {
    dlg.current.showModal();
    dlg.current.querySelector("h2").focus();
  }, []);
  useEffect(() => {
    if (!native) return;
    storePrices().then(setPrices, () => setPrices({}));
    webCheckoutAllowed().then(setWebOk);
  }, []);

  // app only: an Apple purchase or restore; a cancelled purchase just closes the sheet
  async function store(run, what) {
    setBusy(true);
    setError("");
    try {
      if (await run()) return onUnlocked();
      setError(what === "restore" ? "No Pro purchase found for this Apple ID." : "");
    } catch (err) {
      if (!/cancel/i.test(err.message)) setError(err.message || "The App Store couldn't complete this.");
    }
    setBusy(false);
  }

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
      <h2 tabIndex={-1}>Unlock Pro</h2>
      <button className="ghost icon-only paywall-close" onClick={() => dlg.current.close()} aria-label="Close">
        ×
      </button>
      <p className="lede">
        {launchFree()
          ? "Every Pro feature is free until 8 January. After that, redaction, OCR"
          : `You've used your ${FREE_DOWNLOADS} free Pro downloads. Redaction, OCR`}, folder find and replace, password protection and
        watermark removal need Pro. Everything else stays free.
      </p>
      {code && webOk && (
        <p className="launch-code">
          Thanks for trying PDF Owner at launch. Use code <b>{code}</b> for 30% off{native ? " on pdfowner.com" : " at checkout"}, until 31 January.
        </p>
      )}
      <div className="plans">
        {PLANS.map((p) => {
          const body = (
            <>
              <b>{p.name}</b>
              <span className="price">{native ? (prices?.[p.id] ?? "…") : p.price}</span>
              <span className="per">{p.per}</span>
              {p.note && <span className="tag">{p.note}</span>}
            </>
          );
          const cls = `plan${p.id === "yearly" ? " best" : ""}`;
          return native ? (
            <button key={p.id} className={cls} disabled={busy || !prices?.[p.id]} onClick={() => store(() => buyInStore(p.id))}>
              {body}
            </button>
          ) : (
            <a
              key={p.id}
              className={cls}
              href={CHECKOUT[p.id] || undefined}
              target="_blank"
              rel="noreferrer"
              aria-disabled={!CHECKOUT[p.id]}
              onClick={() => track("plan-clicked", { plan: p.id, from: "paywall" })}
            >
              {body}
            </a>
          );
        })}
      </div>
      {native && (
        <p className="fine">
          Monthly and Yearly renew automatically until you cancel in Settings › Apple ID › Subscriptions, at least 24 hours
          before the period ends. Payment is charged to your Apple ID. <a href="https://pdfowner.com/terms" target="_blank" rel="noreferrer">Terms</a> ·{" "}
          <a href="https://pdfowner.com/privacy" target="_blank" rel="noreferrer">Privacy</a> ·{" "}
          <button className="link" disabled={busy} onClick={() => store(restoreStore, "restore")}>
            Restore purchases
          </button>
          {webOk && (
            <>
              {" "}
              · Or <a href="https://pdfowner.com/#pricing" target="_blank" rel="noreferrer">buy on pdfowner.com</a> and enter the key below.
            </>
          )}
        </p>
      )}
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
      <p className="fine">
        Your files still never leave this device.{" "}
        {native ? "Purchases go through Apple; a key is checked with Dodo Payments." : "Only the key is checked with our payment provider, Dodo Payments."}
      </p>
      <div className="row end">
        <button onClick={() => dlg.current.close()}>Not now</button>
      </div>
    </dialog>
  );
}

// Pro: redaction, OCR edits, folder find/replace, password protection and
// watermark removal. Everyone gets FREE_DOWNLOADS downloads that use them;
// after that a Lemon Squeezy licence key unlocks them.
// The key and the free-download count live in this browser's localStorage.
// ponytail: a cleared localStorage gives the free downloads back; stopping
// that needs accounts and a server.

// Fill these in from your Lemon Squeezy dashboard.
export const STORE_ID = 0; // Settings > Stores: a key from another store is refused
export const CHECKOUT = {
  monthly: "", // Products > (variant) > Share: checkout link
  yearly: "",
  lifetime: "",
};
export const PLANS = [
  { id: "monthly", name: "Monthly", price: "$6.99", per: "a month" },
  { id: "yearly", name: "Yearly", price: "$39.99", per: "a year", note: "Save 52%" },
  { id: "lifetime", name: "Lifetime", price: "$69.99", per: "once", note: "Pay once, keep it" },
];
export const FREE_DOWNLOADS = 3;

const API = "https://api.lemonsqueezy.com/v1/licenses/";
const KEY = "pro-licence";
const USED = "pro-free-used";

export const licence = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY));
  } catch {
    return null;
  }
};
export const freeLeft = () => Math.max(0, FREE_DOWNLOADS - (Number(localStorage.getItem(USED)) || 0));

// May a download that uses Pro features go ahead? Uses up a free one if needed.
export function allowPro() {
  if (licence()) return true;
  const left = freeLeft();
  if (!left) return false;
  localStorage.setItem(USED, String(FREE_DOWNLOADS - left + 1));
  return true;
}

async function call(action, fields) {
  const r = await fetch(API + action, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams(fields),
  });
  return r.json();
}
const ours = (r) => !STORE_ID || r.meta?.store_id === STORE_ID;

// Activates a key on this device; throws with a message the user can act on.
export async function activate(key) {
  const r = await call("activate", { license_key: key.trim(), instance_name: navigator.userAgent.slice(0, 100) });
  if (!r.activated)
    throw new Error(/not found/i.test(r.error) ? "That key wasn't found. Copy it again from your receipt email." : r.error || "This key could not be activated");
  if (!ours(r)) throw new Error("This key is not for this app");
  localStorage.setItem(KEY, JSON.stringify({ key: key.trim(), instance: r.instance?.id }));
}

// At start: a key that was refunded, disabled or whose subscription ended is
// dropped. Offline, or if the check fails, the key is kept.
export async function recheck() {
  const l = licence();
  if (!l) return;
  try {
    const r = await call("validate", { license_key: l.key, ...(l.instance && { instance_id: l.instance }) });
    if (r.valid === false || !ours(r)) localStorage.removeItem(KEY);
  } catch {
    // offline: keep it
  }
}

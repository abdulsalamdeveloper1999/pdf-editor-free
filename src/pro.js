// Pro: redaction, OCR edits, folder find/replace, password protection and
// watermark removal. Everyone gets FREE_DOWNLOADS downloads that use them;
// after that a Dodo Payments licence key unlocks them.
// The key and the free-download count live in this browser's localStorage.
// ponytail: a cleared localStorage gives the free downloads back; stopping
// that needs accounts and a server.

// From the Dodo Payments dashboard, Live mode. For test cards, set TEST to true
// and use the test product IDs (test and live products are separate).
import { track } from "./track.js";

const TEST = false;
export const BUSINESS_ID = "bus_0NtRbpRtF2Nr9RGqKNMHy"; // Settings > Business: a key from another business is refused
const buy = (product) => `https://${TEST ? "test." : ""}checkout.dodopayments.com/buy/${product}?quantity=1`;
export const CHECKOUT = {
  monthly: buy("pdt_0Nu91ZR5WHBb55bGiZeNN"),
  yearly: buy("pdt_0Nu91ZIgzFXt4WRe2JWzD"),
  lifetime: buy("pdt_0Nu91Z84xh8XrODKLSA2X"),
};
export const PLANS = [
  { id: "monthly", name: "Monthly", price: "$6.99", per: "a month" },
  { id: "yearly", name: "Yearly", price: "$39.99", per: "a year", note: "Save 52%" },
  { id: "lifetime", name: "Lifetime", price: "$69.99", per: "once", note: "Pay once, keep it" },
];
export const FREE_DOWNLOADS = 3;
// Launch offer: every Pro feature is free for everyone, on every platform,
// until the end of 8 January 2027 (UTC). Free downloads aren't used up meanwhile.
export const LAUNCH_ENDS = Date.UTC(2027, 0, 9);
export const launchFree = (now = Date.now()) => now < LAUNCH_ENDS;
// Afterwards, anyone who used Pro during the launch sees a 30% off code in the
// paywall until the end of 31 January 2027 (UTC). Web checkout only: Apple
// purchases can't take it. Shown only once the code below is filled in.
export const LAUNCH_CODE = "LAUNCH30"; // the code made in Dodo Payments > Discounts
export const CODE_ENDS = Date.UTC(2027, 1, 1);
const LAUNCH_USER = "pro-launch-user";
export const launchCode = (now = Date.now(), code = LAUNCH_CODE) =>
  code && !launchFree(now) && now < CODE_ENDS && localStorage.getItem(LAUNCH_USER) === "1" ? code : null;

const API = `https://${TEST ? "test" : "live"}.dodopayments.com/licenses/`;
const KEY = "pro-licence";
const USED = "pro-free-used";
export const STORE_FLAG = "pro-store"; // set by native.js while this Apple ID owns Pro

export const licence = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY));
  } catch {
    return null;
  }
};
// Pro is unlocked by a Dodo key or, in the iPhone app, an Apple purchase.
export const hasPro = () => !!licence() || localStorage.getItem(STORE_FLAG) === "1";
export const freeLeft = () => Math.max(0, FREE_DOWNLOADS - (Number(localStorage.getItem(USED)) || 0));

// May a download that uses Pro features go ahead? Uses up a free one if needed;
// `check`: only asks, so a download can spend it once the file is really saved.
export function allowPro(check = false) {
  if (hasPro()) return true;
  if (launchFree()) {
    if (!check) localStorage.setItem(LAUNCH_USER, "1");
    return true;
  }
  const left = freeLeft();
  if (!left) {
    track("paywall-shown");
    return false;
  }
  if (check) return true;
  const used = FREE_DOWNLOADS - left + 1;
  localStorage.setItem(USED, String(used));
  track("free-download-used", { n: used });
  return true;
}

// These endpoints need no token and allow browser calls (CORS *).
async function call(action, fields) {
  const r = await fetch(API + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  return { status: r.status, body: await r.json() };
}

// Activates a key on this device; throws with a message the user can act on.
export async function activate(key) {
  const fail = (reason, message) => {
    track("key-failed", { reason });
    throw new Error(message);
  };
  const { status, body } = await call("activate", { license_key: key.trim(), name: navigator.userAgent.slice(0, 100) });
  if (status === 404) fail("not-found", "That key wasn't found. Copy it again from your receipt email.");
  if (status !== 200 && status !== 201) fail(String(status), body.message || "This key could not be activated");
  if (BUSINESS_ID && body.business_id !== BUSINESS_ID) fail("other-business", "This key is not for this app");
  localStorage.setItem(KEY, JSON.stringify({ key: key.trim(), instance: body.id }));
  track("key-activated");
}

// At start: a key that was refunded, disabled or whose subscription ended
// is dropped. Offline, or if the check fails, the key is kept.
export async function recheck() {
  const l = licence();
  if (!l) return;
  try {
    const { body } = await call("validate", { license_key: l.key, ...(l.instance && { license_key_instance_id: l.instance }) });
    if (body.valid === false) localStorage.removeItem(KEY);
  } catch {
    // offline: keep it
  }
}

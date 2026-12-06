// Everything that differs in the iPhone/iPad app (Capacitor): Apple in-app
// purchases, saving through the share sheet, and PDFs opened from Files or
// another app. On the web these fall back to what the browser does.
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { NativePurchases, PURCHASE_TYPE } from "@capgo/native-purchases";
import { STORE_FLAG } from "./pro.js";

export const native = Capacitor.isNativePlatform();

// App Store Connect product IDs; prices are set there to match the web plans.
export const STORE_IDS = {
  monthly: "com.pdfowner.app.pro.monthly",
  yearly: "com.pdfowner.app.pro.yearly",
  lifetime: "com.pdfowner.app.pro.lifetime",
};
const type = (plan) => (plan === "lifetime" ? PURCHASE_TYPE.INAPP : PURCHASE_TYPE.SUBS);

// Re-reads what this Apple ID owns: the lifetime unlock, or a subscription
// that hasn't ended or been refunded. If the store can't be reached, the last
// answer is kept.
export async function refreshStore() {
  if (!native) return;
  try {
    const { purchases } = await NativePurchases.getPurchases({ onlyCurrentEntitlements: true });
    const owned = purchases.some(
      (p) => !p.revocationDate && Object.values(STORE_IDS).includes(p.productIdentifier) && p.isActive !== false,
    );
    if (owned) localStorage.setItem(STORE_FLAG, "1");
    else localStorage.removeItem(STORE_FLAG);
  } catch {
    // store unavailable: keep the last answer
  }
}

// Store prices in the user's currency, by plan id; plans missing from the store are left out.
export async function storePrices() {
  const ids = (plans) => plans.map((p) => STORE_IDS[p]);
  const [subs, once] = await Promise.all([
    NativePurchases.getProducts({ productIdentifiers: ids(["monthly", "yearly"]), productType: PURCHASE_TYPE.SUBS }),
    NativePurchases.getProducts({ productIdentifiers: ids(["lifetime"]), productType: PURCHASE_TYPE.INAPP }),
  ]);
  const byId = Object.fromEntries([...subs.products, ...once.products].map((p) => [p.identifier, p.priceString]));
  return Object.fromEntries(Object.entries(STORE_IDS).filter(([, id]) => byId[id]).map(([plan, id]) => [plan, byId[id]]));
}

// Buys a plan with Apple; resolves true once Pro is unlocked.
export async function buyInStore(plan) {
  await NativePurchases.purchaseProduct({ productIdentifier: STORE_IDS[plan], productType: type(plan) });
  await refreshStore();
  return localStorage.getItem(STORE_FLAG) === "1";
}

export async function restoreStore() {
  await NativePurchases.restorePurchases();
  await refreshStore();
  return localStorage.getItem(STORE_FLAG) === "1";
}

// Only the US App Store lets the app point to buying on the website.
export async function webCheckoutAllowed() {
  if (!native) return true;
  try {
    const { countryCode } = await NativePurchases.getStorefront();
    return countryCode === "USA" || countryCode === "US";
  } catch {
    return false;
  }
}

const toBase64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// Saves a finished PDF: a download in the browser, the share sheet (Save to
// Files, Mail, AirDrop…) in the app.
export async function saveFile(name, bytes) {
  if (!native) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/pdf" }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
    return;
  }
  const { uri } = await Filesystem.writeFile({ path: name, data: toBase64(bytes), directory: Directory.Cache });
  await Share.share({ title: name, files: [uri] });
}

// Calls back with a File for each PDF opened into the app from Files, Mail or
// another app's share sheet, including the one that launched it.
export function onOpenedFile(cb) {
  if (!native) return () => {};
  const read = async (url) => {
    if (!url?.startsWith("file:")) return;
    const { data } = await Filesystem.readFile({ path: url });
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    cb(new File([bytes], decodeURIComponent(url.split("/").pop()), { type: "application/pdf" }));
  };
  App.getLaunchUrl().then((r) => read(r?.url));
  const sub = App.addListener("appUrlOpen", (e) => read(e.url));
  return () => sub.then((s) => s.remove());
}

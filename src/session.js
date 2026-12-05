// The last open PDF and its edits, kept in this browser (IndexedDB) so work
// survives a reload or a closed tab. Never uploaded. One file only.
const db = () =>
  new Promise((ok, fail) => {
    const req = indexedDB.open("pdf-editor", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("session");
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });

async function run(mode, fn) {
  const d = await db();
  return new Promise((ok, fail) => {
    const req = fn(d.transaction("session", mode).objectStore("session"));
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  }).finally(() => d.close());
}

// { name, bytes, now } or undefined
export const loadSession = () => run("readonly", (s) => s.get("last")).catch(() => undefined);
// failures (private mode, a full disk) only cost the auto-save, never the edit
export const saveSession = (v) => run("readwrite", (s) => s.put(v, "last")).catch(() => {});
export const clearSession = () => run("readwrite", (s) => s.delete("last")).catch(() => {});

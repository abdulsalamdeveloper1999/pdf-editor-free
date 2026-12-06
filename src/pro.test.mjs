import assert from 'node:assert/strict';
import { test } from 'node:test';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const events = [];
globalThis.umami = { track: (e, d) => events.push(d ? `${e} ${JSON.stringify(d)}` : e) };
const { FREE_DOWNLOADS, allowPro, freeLeft, licence } = await import('./pro.js');

test('free Pro downloads run out, then a licence lets them through', () => {
  for (let i = FREE_DOWNLOADS; i > 0; i--) {
    assert.equal(freeLeft(), i);
    assert.equal(allowPro(), true);
  }
  assert.equal(allowPro(), false);
  assert.equal(freeLeft(), 0);
  assert.deepEqual(events, ['free-download-used {"n":1}', 'free-download-used {"n":2}', 'free-download-used {"n":3}', 'paywall-shown']);
  localStorage.setItem('pro-licence', '{"key":"k"}');
  assert.deepEqual(licence(), { key: 'k' });
  assert.equal(allowPro(), true);
  localStorage.setItem('pro-licence', 'not json');
  assert.equal(licence(), null); // a damaged entry is no licence
});

test('an Apple purchase unlocks Pro like a key does', async () => {
  const { hasPro, STORE_FLAG } = await import('./pro.js');
  localStorage.removeItem('pro-licence');
  assert.equal(hasPro(), false);
  localStorage.setItem(STORE_FLAG, '1');
  assert.equal(hasPro(), true);
  assert.equal(allowPro(), true);
  localStorage.removeItem(STORE_FLAG);
});

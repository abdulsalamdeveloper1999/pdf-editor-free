import assert from 'node:assert/strict';
import { test } from 'node:test';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { FREE_DOWNLOADS, allowPro, freeLeft, licence } = await import('./pro.js');

test('free Pro downloads run out, then a licence lets them through', () => {
  for (let i = FREE_DOWNLOADS; i > 0; i--) {
    assert.equal(freeLeft(), i);
    assert.equal(allowPro(), true);
  }
  assert.equal(allowPro(), false);
  assert.equal(freeLeft(), 0);
  localStorage.setItem('pro-licence', '{"key":"k"}');
  assert.deepEqual(licence(), { key: 'k' });
  assert.equal(allowPro(), true);
  localStorage.setItem('pro-licence', 'not json');
  assert.equal(licence(), null); // a damaged entry is no licence
});

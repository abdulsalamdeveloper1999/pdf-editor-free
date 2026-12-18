import assert from 'node:assert/strict';
import { test } from 'node:test';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const events = [];
globalThis.umami = { track: (e, d) => events.push(d ? `${e} ${JSON.stringify(d)}` : e) };
const { FREE_DOWNLOADS, LAUNCH_ENDS, CODE_ENDS, allowPro, freeLeft, launchCode, launchFree, licence } = await import('./pro.js');
const realNow = Date.now;
Date.now = () => LAUNCH_ENDS; // the tests below run after the launch offer ends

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

test('during the launch offer Pro is free and no free downloads are used', () => {
  assert.equal(launchFree(LAUNCH_ENDS - 1), true);
  assert.equal(launchFree(LAUNCH_ENDS), false);
  store.clear();
  Date.now = () => LAUNCH_ENDS - 1;
  for (let i = 0; i < FREE_DOWNLOADS + 2; i++) assert.equal(allowPro(), true);
  assert.equal(freeLeft(), FREE_DOWNLOADS);
  // the 30% code: only after the launch, only until 31 January, only for launch users
  assert.equal(launchCode(LAUNCH_ENDS - 1, 'X30'), null);
  assert.equal(launchCode(LAUNCH_ENDS, 'X30'), 'X30');
  assert.equal(launchCode(CODE_ENDS, 'X30'), null);
  assert.equal(launchCode(LAUNCH_ENDS, ''), null); // no code filled in: nothing shown
  store.delete('pro-launch-user');
  assert.equal(launchCode(LAUNCH_ENDS, 'X30'), null);
  Date.now = realNow;
});

test('allowPro(true) only asks: no free download is used until the real call', () => {
  store.clear();
  Date.now = () => LAUNCH_ENDS;
  for (let i = 0; i < 5; i++) assert.equal(allowPro(true), true);
  assert.equal(freeLeft(), FREE_DOWNLOADS);
  assert.equal(allowPro(), true);
  assert.equal(freeLeft(), FREE_DOWNLOADS - 1);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pitchSpread } from './font-match.js';

// a line of words whose letters sit at the given centre-to-centre gaps
const line = (...words) => ({
  words: words.map((gaps) => {
    let x = 0;
    return { symbols: [0, ...gaps].map((g) => ((x += g), { bbox: { x0: x - 4, x1: x + 4 } })) };
  }),
});

test('typewriter text measures under the mono cut-off, proportional text over it', () => {
  const mono = pitchSpread([line([20, 20, 21, 20], [20, 19, 20, 20, 20], [20, 20, 20])]);
  // "illicit"-style narrow letters next to "MW"-style wide ones
  const prop = pitchSpread([line([9, 8, 22, 15], [26, 11, 18, 30], [14, 9, 24])]);
  assert.ok(mono < 0.05, `mono ${mono}`);
  assert.ok(prop > 0.25, `prop ${prop}`);
});

test('no letter boxes means no measure', () => {
  assert.equal(pitchSpread([{ words: [{ symbols: [] }] }]), null);
  assert.equal(pitchSpread([{}]), null);
});

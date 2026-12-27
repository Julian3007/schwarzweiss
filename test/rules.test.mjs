import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, mark, nextTurn, ending } from '../server/rules.mjs';

test('letters: capitals, accents folded, umlauts and ñ kept, ß stays one letter', () => {
  assert.equal(normalize(' straße '), 'STRAẞE');
  assert.equal(normalize('rápido'), 'RAPIDO');
  assert.equal(normalize('mañana'), 'MAÑANA');
  assert.equal(normalize('u\u0308ber'), 'ÜBER');
  for (const bad of ['', 'a b', 'ab1', 'a-b', '<b>', 'дом', null, 7, ['HUT'], 'a'.repeat(41)]) assert.equal(normalize(bad), null);
});

test('marks: every letter of the secret counts once', () => {
  const m = (g, s) => Object.values(mark(g, s)).join('/');
  assert.equal(m('HAUS', 'HAUS'), '4/0');
  assert.equal(m('SAUH', 'HAUS'), '2/2');
  assert.equal(m('OTTO', 'TORT'), '0/3');
  assert.equal(m('AAAA', 'HAUS'), '1/0');
  assert.equal(m('ANNA', 'NASE'), '0/2');
  assert.equal(m('BIRD', 'HOLZ'), '0/0');
});

const P = (id, more = {}) => ({ id, seat: id, found: 0, gone: 0, score: 0, ...more });

test('turns go round and pass over who is out, gone or has no target', () => {
  assert.equal(nextTurn('last', [P(1), P(2), P(3)], 3), 1);
  assert.equal(nextTurn('last', [P(1), P(2, { found: 1 }), P(3)], 1), 3);
  assert.equal(nextTurn('points', [P(1), P(2, { found: 1 }), P(3)], 1), 2);
  assert.equal(nextTurn('points', [P(1), P(2, { gone: 1 }), P(3)], 1), 3);
  assert.equal(nextTurn('points', [P(1, { found: 1 }), P(2, { found: 1 }), P(3)], 2), 1);
});

test('endings', () => {
  assert.equal(ending('last', [P(1), P(2), P(3, { found: 1 })]), null);
  assert.deepEqual(ending('last', [P(1, { found: 1 }), P(2)]), { winners: [2], bonus: null });
  assert.deepEqual(ending('points', [P(1, { score: 1, found: 1 }), P(2, { found: 1 }), P(3, { score: 1 })]), { winners: [3], bonus: 3 });
  assert.deepEqual(ending('points', [P(1, { score: 1, found: 1 }), P(2, { found: 1 }), P(3)]).winners, [1, 3]);
  assert.deepEqual(ending('points', [P(1), P(2, { gone: 1, score: 5 })]), { winners: [1], bonus: null });
  assert.equal(ending('race', [P(1), P(2)]), null);
  assert.deepEqual(ending('race', [P(1), P(2, { gone: 1 })]).winners, [1]);
});

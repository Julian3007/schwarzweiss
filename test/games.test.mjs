import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.mjs';
import { createGames, SKIP_AFTER_MS, LOBBY_MS, GAME_MS, GAMES_MAX } from '../server/games.mjs';
import { WORDS } from '../server/words.mjs';

const WORD = ['HAUS', 'BROT', 'MOND', 'WOLF', 'BERG', 'HEFT'];
/** A table with n people (ids 1..n); random: () => 0 keeps draws predictable. */
function table(n = 3, settings = {}) {
  const db = openDb(':memory:');
  const x = { db, t: 1e12, told: [] };
  for (let i = 1; i <= 7; i++) db.prepare('insert into users (name, created_at) values (?, 0)').run(`P${i}`);
  x.g = createGames({ db, now: () => x.t, changed: (users, id) => x.told.push({ users, id }), random: () => 0 });
  x.id = x.g.create(1, { mode: 'last', length: 4, max: 6, open: true, lang: 'de', ...settings }).id;
  for (let u = 2; u <= n; u++) x.g.join(u, { id: x.id });
  x.begin = () => {
    if (settings.mode !== 'race') for (let u = 1; u <= n; u++) x.g.setWord(u, x.id, WORD[u - 1]);
    x.g.start(1, x.id);
    return x;
  };
  x.view = (u) => x.g.view(u, x.id);
  x.pid = (u) => x.view(u).me;
  x.turn = () => { for (let u = 1; u <= n; u++) { try { if (x.view(u).turn === x.pid(u)) return u; } catch { /* left */ } } return null; };
  x.hit = (u, v) => x.g.guess(u, x.id, { target: x.pid(v), word: WORD[v - 1] });
  x.miss = (u, v) => x.g.guess(u, x.id, { target: x.pid(v), word: 'XXXX' });
  return x;
}
const code = (c) => (err) => err.message === c;

test('last: found players keep guessing, the last hidden word wins', () => {
  const x = table(3).begin();
  const [a, b, c] = order(x);
  assert.equal(x.turn(), a);
  x.hit(a, b);
  assert.equal(x.turn(), b, 'b goes on');
  assert.throws(() => x.g.guess(b, x.id, { target: x.pid(b), word: 'XXXX' }), code('target'));
  x.miss(b, a);
  assert.throws(() => x.g.guess(c, x.id, { target: x.pid(b), word: 'XXXX' }), code('target'));
  x.miss(c, a);
  x.hit(a, c);
  assert.deepEqual([x.view(b).status, x.view(b).winners], ['done', [x.pid(a)]]);
});

test('after the end: the last word stays hidden until each one finds it or asks', () => {
  for (const mode of ['last', 'points']) {
    const x = table(3, { mode }).begin();
    const [a, b, c] = order(x);
    x.hit(a, b); x.miss(b, a); x.miss(c, a); x.hit(a, c);
    const secret = WORD[a - 1];
    const sees = (u) => JSON.stringify(x.view(u)).includes(secret);
    assert.deepEqual([a, b, c].map(sees), [true, false, false]);
    assert.deepEqual([a, b, c].map((u) => x.view(u).after), [false, true, true]);
    assert.equal(x.view(b).last, x.pid(a));
    const before = JSON.stringify([x.view(b).winners, x.view(b).players.map((p) => p.score)]);
    x.miss(b, a); x.miss(b, a); // no turns any more
    assert.throws(() => x.miss(a, b), code('not-playing'));
    assert.throws(() => x.g.reveal(a, x.id), code('not-playing'));
    x.hit(b, a);
    assert.deepEqual([sees(b), sees(c), x.view(b).after], [true, false, false], 'the solved row does not give it away');
    assert.equal(x.view(c).guesses.at(-1).word, null);
    assert.equal(JSON.stringify([x.view(b).winners, x.view(b).players.map((p) => p.score)]), before, 'the result stands');
    assert.throws(() => x.miss(b, a), code('not-playing'));
    x.g.reveal(c, x.id);
    assert.deepEqual([sees(c), x.view(c).after], [true, false]);
  }
});

test('asking for the last word does not work while the game runs, nor for strangers or in a race', () => {
  const x = table(2).begin();
  assert.throws(() => x.g.reveal(1, x.id), code('not-playing'));
  assert.throws(() => x.g.reveal(5, x.id), code('not-found'));
  const r = table(2, { mode: 'race' }).begin();
  r.g.guess(1, r.id, { word: WORDS.de[4][0] });
  assert.equal(r.view(2).after, false);
  assert.throws(() => r.g.reveal(2, r.id), code('not-playing'));
});
/** The people in the order of play. */
function order(x) { const ids = x.view(1).players.map((p) => p.id); return ids.map((id) => [1, 2, 3, 4, 5, 6].find((u) => { try { return x.pid(u) === id; } catch { return false; } })); }

test('points: found players go on, the last hidden word brings a point', () => {
  const x = table(3, { mode: 'points' }).begin();
  const [a, b, c] = order(x);
  x.hit(a, b);
  assert.equal(x.turn(), b);
  x.hit(b, a);
  const v = x.view(c);
  assert.equal(v.status, 'done');
  assert.deepEqual(v.winners.sort(), [a, b, c].map(x.pid).sort());
  assert.deepEqual(v.players.map((p) => p.score), [1, 1, 1]);
});

test('race: everybody at any time, letters of the others only at the end', () => {
  const x = table(3, { mode: 'race' }).begin();
  const secret = WORDS.de[4][0];
  x.g.guess(2, x.id, { word: 'XXXX' });
  x.g.guess(2, x.id, { word: 'QQQQ' });
  assert.deepEqual(x.view(1).guesses.map((g) => g.word), [null, null]);
  assert.equal(x.g.list(1).mine[0].yours, false);
  assert.deepEqual(x.view(2).guesses.map((g) => g.word), ['XXXX', 'QQQQ']);
  assert.ok(!JSON.stringify(x.view(1)).includes(secret));
  x.g.guess(3, x.id, { word: secret.toLowerCase() });
  const v = x.view(1);
  assert.deepEqual([v.status, v.word, v.winners[0], v.guesses[0].word], ['done', secret, x.pid(3), 'XXXX']);
  assert.throws(() => x.g.guess(1, x.id, { word: secret }), code('not-playing'));
});

test('nobody gets the secret word of another player', () => {
  const x = table(3);
  x.g.setWord(2, x.id, 'Brot');
  assert.ok(!JSON.stringify([x.view(1), x.g.list(1), x.g.list(5)]).includes('BROT'));
  assert.equal(x.view(1).players.find((p) => p.id === x.pid(2)).ready, true);
  assert.equal(x.view(2).players.find((p) => p.id === x.pid(2)).word, 'BROT');
  x.begin();
  for (const u of [1, 2, 3]) for (const v of [1, 2, 3]) assert.equal(JSON.stringify(x.view(u)).includes(WORD[v - 1]), u === v);
});

test('strangers: 404, and a private game only opens with its code', () => {
  const x = table(1, { open: false });
  assert.throws(() => x.g.view(2, x.id), code('not-found'));
  assert.throws(() => x.g.join(2, { id: x.id }), code('not-found'));
  assert.throws(() => x.g.join(2, { code: 'wrong' }), code('not-found'));
  assert.throws(() => x.g.join(2, { code: null }), code('not-found'));
  assert.equal(x.g.list(2).open.length, 0);
  x.g.join(2, { code: x.view(1).code });
  for (const act of ['start', 'skip', 'leave', 'again']) assert.throws(() => x.g[act](5, x.id), code('not-found'));
  assert.throws(() => x.g.say(5, x.id, 'hi'), code('not-found'));
  assert.throws(() => x.g.guess(5, x.id, { word: 'HAUS' }), code('not-found'));
  assert.equal(x.view(2).players.length, 2);
});

test('lobby: seats, words, start, sending somebody out', () => {
  const x = table(2, { max: 2 });
  assert.throws(() => x.g.join(3, { id: x.id }), code('game-full'));
  assert.throws(() => x.g.start(2, x.id), code('host-only'));
  assert.throws(() => x.g.start(1, x.id), code('words-missing'));
  assert.throws(() => x.g.setWord(1, x.id, 'HAUSE'), code('word-length'));
  assert.throws(() => x.g.setWord(1, x.id, 'HA S'), code('word-letters'));
  assert.throws(() => x.g.remove(2, x.id, x.pid(1)), code('host-only'));
  x.g.remove(1, x.id, x.pid(2));
  assert.throws(() => x.view(2), code('not-found'));
  assert.ok(x.told.at(-1).users.includes(2), 'the one sent out is told');
  x.g.setWord(1, x.id, 'HAUS');
  assert.throws(() => x.g.start(1, x.id), code('too-few'));
  x.g.join(3, { id: x.id });
  x.g.leave(1, x.id);
  assert.equal(x.view(3).host, x.pid(3), 'the host place is passed on');
  x.g.leave(3, x.id);
  assert.equal(x.db.prepare('select count(*) n from games').get().n, 0);
});

test('leaving a running game passes the turn on and can end it', () => {
  const x = table(3).begin();
  const [a, b, c] = order(x);
  x.g.leave(a, x.id);
  assert.equal(x.turn(), b);
  x.g.leave(c, x.id);
  assert.deepEqual([x.view(b).status, x.view(b).winners], ['done', [x.pid(b)]]);
});

test('skipping only after a day, and never oneself', () => {
  const x = table(2).begin();
  const [a, b] = order(x);
  assert.throws(() => x.g.skip(b, x.id), code('too-soon'));
  x.t += SKIP_AFTER_MS;
  assert.equal(x.view(b).canSkip, true);
  assert.throws(() => x.g.skip(a, x.id), code('your-turn'));
  x.g.skip(b, x.id);
  assert.equal(x.turn(), b);
});

test('again: everybody lands in the same new game', () => {
  const x = table(2).begin();
  const [a, b] = order(x);
  assert.throws(() => x.g.again(a, x.id), code('not-done'));
  x.hit(a, b);
  const next = x.g.again(b, x.id).id;
  assert.equal(x.g.again(a, x.id).id, next);
  assert.equal(x.g.view(a, next).players.length, 2);
  assert.equal(x.g.view(a, next).status, 'lobby');
});

test('chat: one line, limited, plain', () => {
  const x = table(2);
  x.g.say(2, x.id, ' <b>hi</b>\nyou ');
  assert.equal(x.view(1).chat[0].text, '<b>hi</b> you');
  for (const bad of ['', '  ', 'x'.repeat(301), null, {}]) assert.throws(() => x.g.say(2, x.id, bad), code('chat'));
});

test('limits, wrong settings, sweeping, leaving everything', () => {
  const x = table(1);
  for (const bad of [{ mode: 'x' }, { length: 2 }, { length: '4' }, { max: 7 }, { open: 1 }, { lang: 'xx' }]) {
    assert.throws(() => x.g.create(1, { mode: 'last', length: 4, max: 2, open: true, lang: 'de', ...bad }), code('settings'));
  }
  for (let i = 1; i < GAMES_MAX; i++) x.g.create(1, { mode: 'last', length: 4, max: 2, open: true, lang: 'de' });
  assert.throws(() => x.g.create(1, { mode: 'last', length: 4, max: 2, open: true, lang: 'de' }), code('too-many-games'));
  x.g.leaveAll(1);
  assert.equal(x.g.list(1).mine.length, 0);
  const y = table(2);
  y.t += LOBBY_MS + 1; y.g.sweep();
  assert.equal(y.db.prepare('select count(*) n from players').get().n, 0);
  const z = table(2).begin();
  z.t += LOBBY_MS + 1; z.g.sweep(); assert.ok(z.view(1));
  z.t += GAME_MS; z.g.sweep(); assert.throws(() => z.view(1), code('not-found'));
});

test('a deleted account leaves its game readable', () => {
  const x = table(2).begin();
  x.g.leaveAll(2);
  x.db.prepare('delete from users where id = 2').run();
  assert.deepEqual(x.view(1).players.map((p) => p.name).sort(), ['P1', null].sort());
});

test('words: enough of every length in every language', () => {
  for (const lang of ['de', 'en', 'es']) for (let n = 3; n <= 8; n++) {
    assert.ok(WORDS[lang][n].length >= 25, `${lang} ${n}`);
    assert.ok(WORDS[lang][n].every((w) => w.length === n));
  }
});

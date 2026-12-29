// Computer players: how they think, when they move, and that they know no more than a person in their seat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.mjs';
import { createGames } from '../server/games.mjs';
import { createBots } from '../server/bots.mjs';
import { think, LEVELS } from '../server/computer.mjs';
import { mark } from '../server/rules.mjs';
import { WORDS } from '../server/words.mjs';
import { startSchwarzweiss } from './helpers.mjs';

/** The same numbers every time. */
const dice = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const code = (c) => (err) => err.message === c;
const finish = (it) => { let s; do s = it.next(); while (!s.done); return s.value; };

/** How many guesses until the word is found. */
function hunt(secret, level, random, mode = 'race') {
  const guesses = [];
  for (let n = 1; n <= 80; n++) {
    const { word } = finish(think({ mode, lang: 'de', length: secret.length, me: 1, players: [{ id: 1 }, { id: 2 }], guesses }, level, random));
    assert.ok(!guesses.some((g) => g.word === word), 'never the same twice');
    guesses.push({ by: 1, target: mode === 'race' ? null : 2, word, ...mark(word, secret) });
    if (word === secret) return n;
  }
  return Infinity;
}

test('every level finds every word, and a higher level is clearly faster', () => {
  const random = dice(7);
  const secrets = ['TURM', 'WAND', 'FISCH', 'KLANG', 'XQZRT', 'KNOTEN', 'ÜBRIG', 'HERZ', 'STURM', 'OHM'];
  const mean = Object.fromEntries(LEVELS.map((l) => { const all = [0, 1, 2].flatMap(() => secrets.map((s) => hunt(s, l, random))); assert.ok(Math.max(...all) < 80, l); return [l, all.reduce((a, b) => a + b) / all.length]; }));
  assert.ok(mean.easy > mean.medium * 1.2 && mean.medium > mean.hard * 1.15, JSON.stringify(mean));
});

test('hard finds everyday words in a few guesses, but in a race it does not use the list the word comes from', () => {
  const random = dice(3);
  const some = WORDS.de[5].filter((_, i) => i % 5 === 0);
  const mean = (mode) => some.map((w) => hunt(w, 'hard', random, mode)).reduce((a, b) => a + b) / some.length;
  assert.ok(mean('last') < 5);
  assert.ok(mean('race') > 5);
});

/** Person 1 (and 2) with computer players; x.run(): they move until nobody of them can. */
function table(settings = {}, levels = ['medium'], people = 1) {
  const db = openDb(':memory:');
  const x = { db, t: 1e12, due: [], views: [] };
  for (let i = 1; i <= 3; i++) db.prepare('insert into users (name, created_at) values (?, 0)').run(`P${i}`);
  const random = dice(5);
  x.g = createGames({ db, now: () => x.t, changed: (_, id) => x.bots.changed(id), random: (n) => Math.floor(random() * n) });
  const botView = x.g.botView;
  x.bots = createBots({ games: { ...x.g, botView: (...a) => { const v = botView(...a); if (v) x.views.push(v); return v; } }, random, later: (fn) => x.due.push(fn) });
  x.id = x.g.create(1, { mode: 'last', length: 4, max: 6, open: true, lang: 'de', ...settings }).id;
  for (let u = 2; u <= people; u++) x.g.join(u, { id: x.id });
  for (const l of levels) x.g.addBot(1, x.id, l);
  x.begin = () => { if (settings.mode !== 'race') for (let u = 1; u <= people; u++) x.g.setWord(u, x.id, ['HAUS', 'BROT'][u - 1]); x.g.start(1, x.id); return x; };
  x.view = (u = 1) => x.g.view(u, x.id);
  x.run = async () => { while (x.due.length) await x.due.shift()(); };
  return x;
}
const wordOf = (x, p) => x.db.prepare('select word from players where id = ?').get(p).word;

test('a game against the computer: it moves after me, never sees my word, and the game comes to its end', async () => {
  const x = table().begin();
  await x.run();
  const bot = x.view().players.find((p) => p.bot);
  assert.deepEqual([bot.name, bot.bot, bot.ready], ['Computer', 'medium', true]);
  assert.ok(WORDS.de[4].includes(wordOf(x, bot.id)));
  assert.equal(bot.word, null);
  for (let i = 0; i < 40 && x.view().status === 'playing'; i++) {
    assert.equal(x.view().turn, x.view().me, 'it is my turn again');
    x.g.guess(1, x.id, { target: bot.id, word: 'XXXX' });
    await x.run();
  }
  assert.deepEqual([x.view().status, x.view().winners], ['done', [bot.id]]);
  for (const { view } of x.views) { assert.equal(view.me, bot.id); assert.ok(!JSON.stringify(view).includes('HAUS')); }
  assert.equal(x.view().after, true, 'I may go on guessing');
});

test('several computers and people: every mode ends, names are numbered, only people count in the statistics', async () => {
  for (const mode of ['last', 'points']) {
    const x = table({ mode }, ['easy', 'hard'], 2).begin();
    assert.deepEqual(x.view().players.filter((p) => p.bot).map((p) => p.name).sort(), ['Computer', 'Computer 2']);
    let mine = 0;
    for (let i = 0; i < 300 && x.view().status === 'playing'; i++) {
      await x.run();
      for (const u of [1, 2]) if (x.view(u).turn === x.view(u).me) { x.g.guess(u, x.id, { target: x.view(u).players.find((p) => p.id !== x.view(u).me && !p.found).id, word: 'XXXX' }); mine++; break; }
    }
    assert.equal(x.view().status, 'done');
    assert.equal(x.db.prepare("select sum(n) n from use_counts where key = 'guesses_made' and day = ''").get().n, mine);
  }
});

test('race: a computer never has more guesses than the busiest person', async () => {
  const x = table({ mode: 'race' }, ['hard', 'easy']).begin();
  await x.run();
  assert.equal(x.view().guesses.length, 0, 'it waits for the first guess');
  const n = (p) => x.view().guesses.filter((g) => g.by === p.id).length;
  for (let i = 1; i <= 60 && x.view().status === 'playing'; i++) {
    x.g.guess(1, x.id, { word: 'XXXX' });
    await x.run();
    for (const p of x.view().players.filter((y) => y.bot)) assert.ok(n(p) <= i);
  }
  assert.equal(x.view().status, 'done');
  const { word } = x.view();
  for (const { view } of x.views) assert.ok(view.guesses.every((g) => g.word === null || g.by === view.me) && !JSON.stringify(view).includes(`"word":"${word}"`));
});

test('only the host seats and sends out computers, while there is room and before the start', () => {
  const x = table({ max: 3 }, [], 2);
  assert.throws(() => x.g.addBot(2, x.id, 'easy'), code('host-only'));
  assert.throws(() => x.g.addBot(3, x.id, 'easy'), code('not-found'));
  for (const bad of ['god', null, undefined]) assert.throws(() => x.g.addBot(1, x.id, bad), code('settings'));
  x.g.addBot(1, x.id, 'easy');
  assert.throws(() => x.g.addBot(1, x.id, 'easy'), code('game-full'));
  x.g.remove(1, x.id, x.view().players.find((p) => p.bot).id);
  assert.equal(x.view().players.length, 2);
  x.begin();
  assert.throws(() => x.g.addBot(1, x.id, 'easy'), code('game-started'));
});

test('computers never stay behind alone: the lobby goes, the next person leads, a running game ends', async () => {
  const lobby = table({}, ['easy'], 2);
  lobby.g.leave(1, lobby.id);
  assert.equal(lobby.view(2).host, lobby.view(2).me);
  lobby.g.leave(2, lobby.id);
  assert.equal(lobby.db.prepare('select count(*) n from games').get().n + lobby.db.prepare('select count(*) n from players').get().n, 0);
  const x = table({}, ['easy', 'hard']).begin();
  x.g.leave(1, x.id);
  assert.equal(x.view().status, 'done');
  await x.run();
  assert.equal(x.due.length, 0);
});

test('another round brings the same computers with new words', () => {
  const x = table({}, ['hard']).begin();
  const bot = x.view().players.find((p) => p.bot).id;
  x.db.prepare('update games set turn = ? where id = ?').run(x.view().me, x.id);
  x.g.guess(1, x.id, { target: bot, word: wordOf(x, bot) });
  assert.deepEqual([x.view().status, x.view().winners], ['done', [x.view().me]]);
  const { id } = x.g.again(1, x.id);
  const next = x.g.view(1, id);
  assert.deepEqual(next.players.map((p) => p.bot), [null, 'hard']);
  assert.equal(next.host, next.me);
});

test('after a restart waiting computers move again; one that fails gives its turn away', async () => {
  const x = table().begin();
  const bot = x.view().players.find((p) => p.bot).id;
  x.db.prepare('update games set turn = ? where id = ?').run(bot, x.id);
  x.due.length = 0;
  const due = [];
  createBots({ games: x.g, later: (fn) => due.push(fn) }).wake();
  assert.equal(due.length, 1);
  await due[0]();
  assert.equal(x.view().guesses.length, 1);
  x.db.prepare('update games set turn = ? where id = ?').run(bot, x.id);
  const error = console.error; console.error = () => {};
  try {
    due.length = 0;
    createBots({ games: { ...x.g, botView: () => { throw new Error('broken'); } }, later: (fn) => due.push(fn) }).wake();
    await due[0]();
  } finally { console.error = error; }
  assert.equal(x.view().turn, x.view().me);
});

test('over HTTP: create with a computer, seat another, and it answers', async (t) => {
  const x = await startSchwarzweiss();
  t.after(() => x.close());
  const { body: { id } } = await x.post('/api/games', { mode: 'points', length: 4, max: 3, open: false, lang: 'es', computer: 'hard' }, { cookie: x.admin });
  assert.equal((await x.post('/api/games', { mode: 'last', length: 4, max: 3, open: true, lang: 'de', computer: 'god' }, { cookie: x.admin })).status, 400);
  assert.equal((await x.post(`/api/games/${id}/computer`, { level: 'easy' }, { cookie: x.admin })).status, 200);
  const list = (await x.call('GET', '/api/games', { cookie: x.admin })).body.mine;
  assert.deepEqual([list.length, list[0].players, list[0].bots], [1, ['Boss', 'Computer', 'Computer 2'], [false, true, true]]);
  await x.post(`/api/games/${id}/word`, { word: 'CASA' }, { cookie: x.admin });
  assert.equal((await x.post(`/api/games/${id}/start`, {}, { cookie: x.admin })).status, 200);
  const view = async () => (await x.call('GET', `/api/games/${id}`, { cookie: x.admin })).body;
  let g = await view();
  if (g.turn === g.me) await x.post(`/api/games/${id}/guess`, { target: g.players.find((p) => p.bot).id, word: 'XXXX' }, { cookie: x.admin });
  for (let i = 0; i < 100 && !(g = await view()).guesses.some((y) => y.by !== g.me); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(g.guesses.some((y) => y.by !== g.me));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb } from '../server/db.mjs';
import { createApp } from '../server/app.mjs';
import { createDemo } from '../server/demo.mjs';
import { createEvents } from '../server/events.mjs';
import { createGames } from '../server/games.mjs';

const ORIGIN = 'http://sw.test';
async function start(t) {
  const db = openDb(':memory:');
  const auth = createDemo(db);
  const events = createEvents({ stillIn: auth.sessionUser, beatMs: 30 });
  const games = createGames({ db, changed: events.changed, lobbyChanged: events.lobbyChanged });
  const server = createServer(createApp({ db, origin: ORIGIN, routes: { ...auth.routes, ...events.routes, ...games.routes }, open: auth.open, sessionUser: auth.sessionUser }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { events.closeAll(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { body, cookie = '', origin = ORIGIN } = {}) => fetch(base + path, { method, headers: { Cookie: cookie, ...(origin && { Origin: origin }) }, body: body && JSON.stringify(body) });
  const signIn = async (name) => (await call('POST', '/api/demo/sign-in', { body: { name } })).headers.get('set-cookie').split(';')[0];
  return { call, signIn };
}

test('closed without a session, also the help texts; writes need the Origin', async (t) => {
  const { call, signIn } = await start(t);
  for (const p of ['/api/games', '/api/games/1', '/api/events', '/help/de.json']) assert.equal((await call('GET', p)).status, 401, p);
  for (const p of ['/', '/app.js', '/i18n/de.json']) assert.equal((await call('GET', p)).status, 200, p);
  const cookie = await signIn('Ada');
  assert.equal((await call('GET', '/help/de.json', { cookie })).status, 200);
  assert.equal((await call('POST', '/api/games', { cookie, body: {}, origin: 'http://evil.test' })).status, 403);
  assert.equal((await call('POST', '/api/demo/sign-in', { body: { name: 'Mallory' } })).status, 400);
});

test('the stream names the changed game and nothing else, and ends with the session', async (t) => {
  const { call, signIn } = await start(t);
  const [ada, bruno] = [await signIn('Ada'), await signIn('Bruno')];
  const stream = await call('GET', '/api/events', { cookie: ada });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  let text = '';
  const reading = (async () => { for await (const c of stream.body) text += Buffer.from(c).toString(); })();
  const { id } = await (await call('POST', '/api/games', { cookie: ada, body: { mode: 'last', length: 4, max: 3, open: true, lang: 'de' } })).json();
  await call('POST', `/api/games/${id}/join`, { cookie: bruno, body: {} });
  assert.equal((await call('POST', `/api/games/${id}/word`, { cookie: bruno, body: { word: 'Brot' } })).status, 200);
  await call('POST', '/api/sign-out', { cookie: ada, body: {} });
  await reading; // the next beat closes it
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  assert.ok(data.length >= 3);
  for (const d of data) assert.ok(d.lobby === true || (d.game === id && Object.keys(d).length === 1), JSON.stringify(d));
});

test('texts: the same keys in all languages, none empty, every key in the code exists', () => {
  const load = (p) => JSON.parse(readFileSync(new URL(`../public/${p}`, import.meta.url)));
  const [de, en, es] = ['de', 'en', 'es'].map((l) => load(`i18n/${l}.json`));
  for (const other of [en, es]) assert.deepEqual(Object.keys(other).sort(), Object.keys(de).sort());
  for (const x of [de, en, es]) for (const [k, v] of Object.entries(x)) assert.ok(v.trim(), k);
  const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const k in de) for (const x of [en, es]) assert.equal(holes(x[k]), holes(de[k]), k);
  const code = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const [, k] of code.matchAll(/\bt\('([^']+)'/g)) assert.ok(k in de, `text ${k}`);
  const server = ['games', 'app', 'demo'].map((f) => readFileSync(new URL(`../server/${f}.mjs`, import.meta.url), 'utf8')).join('');
  for (const [, k] of server.matchAll(/(?:fail|HttpError)\(\d+, '([^']+)'/g)) assert.ok(`err:${k}` in de, `error ${k}`);
  const ids = ['de', 'en', 'es'].map((l) => load(`help/${l}.json`).map((s) => s.id).join());
  assert.equal(new Set(ids).size, 1);
});

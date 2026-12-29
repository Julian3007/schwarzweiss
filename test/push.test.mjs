// Notifications: who gets one, when, and what it says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedEndpoint, createNotifier, pushKeys, MODE, TEXTS } from '../server/push.mjs';
import { startSchwarzweiss, PW, PW2 } from './helpers.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');

// The phone's side of RFC 8291, to check what the server sends.
function decrypt(body, uaPrivate, uaPublic, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const shared = ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const data = body.subarray(21 + idlen);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString();
}

function phone() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  return { ua, auth, sub: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } } };
}

test('only the big push services as endpoints', () => {
  assert.ok(allowedEndpoint('https://fcm.googleapis.com/fcm/send/abc'));
  assert.ok(allowedEndpoint('https://web.push.apple.com/abc'));
  for (const bad of ['http://fcm.googleapis.com/x', 'https://10.0.0.1/x', 'https://nextcloud/x', 'https://fcm.googleapis.com:8443/x', 'https://evil.com/fcm.googleapis.com', 'https://a:b@fcm.googleapis.com/x']) assert.equal(allowedEndpoint(bad), false, bad);
});

/** Ada and Bob in a game of "last" that has begun, Bob with a phone. */
async function game(t, mode = 'last') {
  const x = await startSchwarzweiss();
  t.after(() => x.close());
  const [ada, bob] = [await x.member('ada@example.org', 'Ada'), await x.member('bob@example.org', 'Bob')];
  const ph = phone();
  const post = async (path, body, cookie) => { const r = await x.post(`/api${path}`, body, { cookie }); assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`); return r.body; };
  const read = () => x.pushes.map((p) => JSON.parse(decrypt(p.opts.body, ph.ua.getPrivateKey(), ph.ua.getPublicKey(), ph.auth)));
  const { id } = await post('/games', { mode, length: 4, max: 3, open: true, lang: 'de' }, ada);
  await post(`/games/${id}/join`, {}, bob);
  if (mode !== 'race') { await post(`/games/${id}/word`, { word: 'HAUS' }, ada); await post(`/games/${id}/word`, { word: 'BROT' }, bob); }
  await post('/push', { subscription: ph.sub }, bob);
  const view = async (cookie, look = '') => (await x.call('GET', `/api/games/${id}${look}`, { cookie })).body;
  /** Until it is Bob's turn. */
  const toBob = async () => { const g = await view(bob); if (g.turn !== g.me) await post(`/games/${id}/guess`, { word: 'MOND', target: g.me }, ada); };
  return { x, ada, bob, ph, post, read, id, view, toBob };
}

test('your turn: one message in your language with mode and names, no word in it; nothing for whoever has no phone', async (t) => {
  const { x, ada, bob, post, read, id, toBob } = await game(t);
  await post('/me/lang', { lang: 'es' }, bob);
  await post(`/games/${id}/start`, {}, ada);
  await toBob();
  await x.later();
  assert.deepEqual(read(), [{ title: 'Schwarzweiß', body: 'Te toca: Última palabra con Ada', url: `#/game/${id}`, tag: `game-${id}` }]);
  assert.match(x.pushes[0].opts.headers.Authorization, /^vapid t=.+, k=/);
  await post(`/games/${id}/chat`, { text: 'geheim' }, ada); // something else happens in the same turn
  await x.later();
  assert.equal(x.pushes.length, 1);
});

test('nothing while the game is open in front; a page in the background does not count', async (t) => {
  const { x, ada, bob, post, id, view, toBob } = await game(t);
  await post(`/games/${id}/start`, {}, ada);
  await toBob();
  await view(bob, '?look=1');
  await x.later();
  assert.equal(x.pushes.length, 0);
  x.t += 1000;
  const g = await view(bob);
  await post(`/games/${id}/guess`, { word: 'MOND', target: g.players.find((p) => p.name === 'Ada').id }, bob);
  await post(`/games/${id}/guess`, { word: 'MOND', target: g.me }, ada);
  await view(bob); // hidden
  await x.later();
  assert.equal(x.pushes.length, 1);
});

test('a race that starts, and the end of a game', async (t) => {
  const { ada, post, read, id, view, x } = await game(t, 'race');
  await post(`/games/${id}/start`, {}, ada);
  await x.later();
  const word = x.db.prepare('select word from games where id = ?').get(id).word;
  await post(`/games/${id}/guess`, { word }, ada);
  await x.later();
  assert.deepEqual(read().map((m) => m.body), ['The race is on: Race with Ada', 'The game is over: Race with Ada']);
  assert.equal((await view(ada)).status, 'done');
});

test('signing out, a block, a new password and deleting the account end the notifications', async (t) => {
  const { x, bob, ph, post } = await game(t);
  const n = () => x.db.prepare('select count(*) n from push_subs').get().n;
  assert.equal(n(), 1);
  await post('/logout', {}, bob);
  assert.equal(n(), 0);
  const again = async () => { const { cookie } = await x.signIn('bob@example.org'); await post('/push', { subscription: ph.sub }, cookie); assert.equal(n(), 1); return cookie; };
  await again();
  await x.decide('bob@example.org', 'blocked');
  assert.equal(n(), 0);
  await x.decide('bob@example.org', 'approved');
  await again();
  const other = (await x.signIn('bob@example.org')).cookie;
  await post('/mail/change', { old: PW, password: PW2 }, other);
  assert.equal(n(), 0);
  await post('/push', { subscription: ph.sub }, other);
  await post('/account/delete', {}, other);
  assert.equal(n(), 0);
});

test('a phone belongs to whoever signed in last; one that is gone is removed; bad addresses are refused; three tests an hour', async (t) => {
  const { x, ada, bob, ph, post } = await game(t);
  const on = async (cookie) => (await x.call('GET', '/api/push', { cookie })).body.on;
  await post('/push', { subscription: ph.sub }, ada);
  assert.deepEqual([await on(ada), await on(bob)], [true, false]);
  assert.equal((await post('/push/test', {}, ada)).sent, 1);
  x.pushStatus = 410;
  assert.equal((await post('/push/test', {}, ada)).sent, 0);
  assert.equal(await on(ada), false);
  await post('/push/test', {}, ada);
  assert.equal((await x.post('/api/push/test', {}, { cookie: ada })).status, 429);
  for (const sub of [undefined, { ...ph.sub, endpoint: 'https://192.168.0.1/x' }, { ...ph.sub, keys: { p256dh: 'x', auth: 'y' } }, { ...ph.sub, keys: { ...ph.sub.keys, p256dh: b64u(Buffer.alloc(65, 4)) } }]) assert.equal((await x.post('/api/push', { subscription: sub }, { cookie: ada })).status, 400);
  assert.equal((await x.call('GET', '/api/push')).status, 401);
});

test('the messages use the same names of the modes as the page', () => {
  for (const l of ['de', 'en', 'es']) {
    const page = JSON.parse(readFileSync(new URL(`../public/i18n/${l}.json`, import.meta.url)));
    for (const m of ['last', 'points', 'race']) assert.equal(MODE[l][m], page[`mode:${m}`]);
    assert.equal(TEXTS[l].computer, page.computer);
  }
});

test('a computer player has moved: your turn, with its name in your language', async (t) => {
  const { x, bob, post, read } = await game(t);
  x.db.prepare("update users set lang = 'es' where name = 'Bob'").run();
  const { id } = await post('/games', { mode: 'last', length: 4, max: 2, open: false, lang: 'es', computer: 'easy' }, bob);
  await post(`/games/${id}/word`, { word: 'BROT' }, bob);
  await post(`/games/${id}/start`, {}, bob);
  const mine = async () => { for (let i = 0; i < 200; i++) { const g = (await x.call('GET', `/api/games/${id}`, { cookie: bob })).body; if (g.turn === g.me) return g; await new Promise((r) => setTimeout(r, 10)); } assert.fail('the computer does not move'); };
  const g = await mine();
  await post(`/games/${id}/guess`, { word: 'XQZR', target: g.players.find((p) => p.bot).id }, bob);
  await mine();
  await x.later();
  assert.deepEqual(read().map((m) => m.body), [`${TEXTS.es.turn}: ${MODE.es.last} con Ordenador`]);
});

test('others who keep guessing and chatting do not put the message off', async (t) => {
  const { x, ada, post, read, id } = await game(t, 'race');
  await post(`/games/${id}/start`, {}, ada);
  const [first] = x.pending;
  await post(`/games/${id}/guess`, { word: 'XQZR' }, ada);
  await post(`/games/${id}/chat`, { text: 'hallo' }, ada);
  assert.deepEqual([...x.pending], [first]);
  await x.later();
  assert.equal(read().length, 1);
});

test('after a restart a game that was over before is no news', async (t) => {
  const { x, ada, bob, post, id } = await game(t, 'race');
  await post(`/games/${id}/start`, {}, ada);
  await post(`/games/${id}/guess`, { word: x.db.prepare('select word from games where id = ?').get(id).word }, ada);
  const { user } = (await x.call('GET', '/api/me', { cookie: bob })).body;
  const looks = (wake) => { let n = 0; const fresh = createNotifier({ db: x.db, push: async () => {}, now: () => x.t, occasion: x.games.occasion, later: () => { n++; return () => {}; } }); if (wake) fresh.wake(); fresh.changed([user.id], id); return n; };
  assert.deepEqual([looks(false), looks(true)], [1, 0]);
});

test('at most ten devices of a person, the newest stay', async (t) => {
  const { x, post } = await game(t);
  const subs = [];
  for (let i = 0; i < 11; i++) { x.t += 3600000; const { cookie } = await x.signIn('bob@example.org'); subs.push(phone().sub); await post('/push', { subscription: subs[i] }, cookie); }
  assert.deepEqual(x.db.prepare('select endpoint from push_subs order by created_at').all().map((r) => r.endpoint), subs.slice(1).map((s) => s.endpoint));
});

test('the key file: made once, readable only for the app; a damaged one is replaced and never quoted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-push-')), file = join(dir, 'push.key');
  t.after(() => rmSync(dir, { recursive: true }));
  const said = t.mock.method(console, 'error', () => {});
  const keys = pushKeys(dir);
  assert.deepEqual(pushKeys(dir), keys);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(said.mock.callCount(), 0);
  for (const bad of ['', '{}', JSON.stringify(keys).slice(0, -9), JSON.stringify({ ...keys, publicKey: 'x' })]) {
    writeFileSync(file, bad);
    const fresh = pushKeys(dir);
    assert.notEqual(fresh.privateKey, keys.privateKey);
    assert.deepEqual(pushKeys(dir), fresh);
  }
  assert.equal(said.mock.callCount(), 4);
  assert.ok(said.mock.calls.every((c) => !c.arguments.join(' ').includes(keys.privateKey.slice(0, 8))));
  assert.deepEqual(readdirSync(dir), ['push.key']);
});

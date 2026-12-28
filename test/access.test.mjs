import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { request as rawRequest } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../server/db.mjs';
import { startSession, sweepAccounts, userForNextcloud, newMailUser } from '../server/accounts.mjs';
import { createAccess, createAdminAccounts } from '../server/access.mjs';
import { startSchwarzweiss, ORIGIN, STATS as TOKEN } from './helpers.mjs';

const DAY = 86400000;
let x; let db; let t; let call; let admin;
beforeEach(async () => { x = await startSchwarzweiss(); ({ db, t, call, admin } = x); });
afterEach(() => x.close());
const ask = (cookie, body = { name: 'Ada', message: 'hi' }) => call('POST', '/api/access/request', { cookie, body });
const idOf = (email) => x.row(email).id;

test('new: waits, opens nothing, asks once, is approved and gets a mail', async () => {
  const proven = await x.prove('ada@example.org');
  assert.deepEqual([proven.body, x.mails.length], [{ known: false }, 1]); // the code; nothing to the admin before the request
  const { cookie, body } = await x.post('/api/mail/request', { email: 'ada@example.org', password: 'Kirschbaum im Hof 7', name: 'Ada\r\nBcc: x@y.zz', message: 'see https://evil.example/x' }, { cookie: proven.cookie });
  assert.equal(body.access, 'waiting');
  for (const p of ['/api/secret', '/api/account']) assert.deepEqual([(await call('GET', p, { cookie })).status, (await call('GET', p)).status], [403, 401], p);
  await ask(cookie);
  const notices = x.mails.filter((m) => m.to === 'boss@example.org');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].subject, 'Schwarzweiß: neue Anfrage');
  assert.ok(!/https:\/\/evil|\nBcc|ada@example/.test(notices[0].text));
  const { body: list } = await x.api('/accounts');
  assert.deepEqual(list.accounts.filter((a) => !a.admin).map((a) => [a.email, a.status]), [['ada@example.org', 'waiting']]);
  assert.equal((await x.api(`/accounts/${list.accounts[0].id}`, { action: 'approve', expected_status: 'waiting' }, { Authorization: '', Cookie: cookie })).status, 404);
  assert.equal((await x.decide('ada@example.org', 'approved')).status, 200);
  assert.equal(x.mails.at(-1).to, 'ada@example.org');
  assert.equal((await call('GET', '/api/secret', { cookie })).status, 200);
});

test('blocking ends every session at once, signing in only says so; unblocking needs a new sign-in and sends no mail', async () => {
  const { cookie } = await x.join('ada@example.org');
  assert.equal((await x.decide('ada@example.org', 'blocked')).status, 400); // who waits is refused
  await x.decide('ada@example.org', 'approved');
  assert.equal((await x.decide('ada@example.org', 'refused')).status, 400);
  const sent = x.mails.length;
  await x.decide('ada@example.org', 'blocked');
  assert.equal((await call('GET', '/api/secret', { cookie })).status, 401);
  const again = await x.signIn('ada@example.org');
  assert.deepEqual([again.body, again.cookie], [{ access: 'refused' }, '']);
  await x.decide('ada@example.org', 'approved');
  assert.equal(x.mails.length, sent);
  assert.equal((await call('GET', '/api/secret', { cookie })).status, 401);
  assert.equal((await x.signIn('ada@example.org')).body.access, 'approved');
});

// From the callback itself: the field as the app hands it to admin-api.mjs.
const ownerMails = () => createAdminAccounts({ db, access: x.access, isAdmin: () => false, now: () => x.t })
  .liste().filter((a) => a.name === 'Ada').map((a) => a.owner_mail);

test('owner_mail: sent, gone after the decision; failed when the mail server is down, also when a restart cut it off', async () => {
  await x.join('ada@example.org');
  assert.deepEqual(ownerMails(), ['sent']);
  await x.decide('ada@example.org', 'approved');
  assert.deepEqual(ownerMails(), [undefined]);
  const p = await x.prove('eve@example.org');
  x.broken = true;
  assert.equal((await x.post('/api/mail/code', { email: 'mia@example.org' })).status, 502);
  assert.equal((await x.post('/api/mail/request', { email: 'eve@example.org', name: 'Ada', password: 'Kirschbaum im Hof 7' }, { cookie: p.cookie })).status, 200);
  assert.deepEqual(ownerMails().sort(), ['failed', undefined]);
  db.prepare("update users set notice = null where email = 'eve@example.org'").run();
  assert.ok(!ownerMails().includes('failed')); // still on its way
  x.t += 3 * 60000;
  assert.ok(ownerMails().includes('failed'));
});

test('owner_mail: off without mail to the admin', async () => {
  const access = createAccess({ db, origin: ORIGIN, now: () => x.t, log: () => {} });
  const { id } = newMailUser(db, 'ada@example.org', 'de', x.t);
  await access.request({ id }, { name: 'Ada' });
  assert.deepEqual(ownerMails(), ['off']);
});

test('at most 10 single notices a day, then one summary; at most 50 open requests', async () => {
  const add = (i) => { db.prepare("insert into users (email, name, created_at) values (?, '', ?)").run(`p${i}@example.org`, t); return `schwarzweiss=${startSession(db, idOf(`p${i}@example.org`), t)}`; };
  for (let i = 0; i < 50; i++) assert.equal((await ask(add(i))).status, 200);
  assert.equal(x.mails.length, 10);
  await x.access.sendDaily(); await x.access.sendDaily();
  assert.equal(x.mails.length, 11);
  assert.equal((await ask(add(50))).status, 503);
});

test('sweep: no request goes after a day, unanswered after 30, refused after 90; blocked ones stay', () => {
  const add = db.prepare("insert into users (nc_user, name, created_at, access, requested_at, decided_at) values (?, '', ?, ?, ?, ?)");
  add.run('a', t - 2 * DAY, 'waiting', null, null); add.run('b', t - 40 * DAY, 'waiting', t - 31 * DAY, null);
  add.run('c', t - 99 * DAY, 'refused', t - 99 * DAY, t - 91 * DAY); db.prepare("update users set email = 'c@example.org' where nc_user = 'c'").run(); add.run('d', t - 40 * DAY, 'waiting', t - 29 * DAY, null);
  add.run('blocked', t - 99 * DAY, 'blocked', null, t - 91 * DAY); // through the Nextcloud group: the group would let them in again
  sweepAccounts(db, t);
  assert.deepEqual(db.prepare("select nc_user u from users where nc_user is not null order by u").all().map((r) => r.u), ['blocked', 'd']);
  assert.equal(userForNextcloud(db, { id: 'blocked', name: 'B' }, t).user.access, 'blocked');
});

test('deleting the own account takes sessions and rows along', async () => {
  const { cookie } = await x.join('ada@example.org');
  assert.equal((await call('POST', '/api/account/delete', { cookie, body: {} })).status, 200);
  assert.equal((await call('GET', '/api/me', { cookie })).body.user, null);
  assert.equal(db.prepare("select count(*) n from users where email = 'ada@example.org'").get().n, 0);
});

test('static files: only the listed shell without a session, no path tricks, noindex everywhere', async () => {
  const files = readdirSync(new URL('../public/', import.meta.url), { recursive: true }).filter((f) => /\.\w+$/.test(f));
  for (const f of files) {
    const expected = /^help\/|LICENSE/.test(f) ? 401 : 200;
    assert.equal((await call('GET', `/${f}`)).status, expected, `${f}: list it in OPEN_FILES only if it holds no content`);
  }
  const raw = (path) => new Promise((ok, no) => rawRequest(`${x.base}`, { path }, (r) => { r.resume(); ok(r); }).on('error', no).end());
  for (const p of ['/.%2Fapp.js', '/i18n%2F..%2Fapp.js', '/app.js%2F.', '/..%2Fpackage.json', '//']) assert.ok([400, 404].includes((await raw(p)).statusCode), p);
  for (const p of ['/', '/api/me', '/nope', '/api/health']) assert.equal((await raw(p)).headers['x-robots-tag'], 'noindex, nofollow', p);
});

test('stats: 404 without the right token; the right one always works; only the agreed fields', async () => {
  const get = (headers) => call('GET', '/api/stats', { headers });
  for (let i = 0; i < 15; i++) assert.equal((await get(i ? { Authorization: `Bearer wrong${i}` } : {})).status, 404);
  assert.equal((await get({ Cookie: admin })).status, 404);
  await x.join('ada@example.org');
  await call('GET', '/api/me', { cookie: admin });
  const { status, body, headers } = await get({ Authorization: `Bearer ${TOKEN}` });
  assert.equal(status, 200);
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(body).sort(), ['accounts', 'app', 'commit', 'days', 'people', 'started_at', 'storage_bytes', 'totals', 'version']);
  assert.deepEqual(body.people, [{ name: 'Boss', last_active: '2026-12-10', active_days_30d: 1 }]);
  assert.deepEqual([body.accounts.total, body.accounts.waiting, body.accounts.active_1d], [1, 1, 1]);
});

test('an id is never given out twice: a click meant for a deleted person hits nobody', async () => {
  const ada = await x.join('ada@example.org');
  const id = idOf('ada@example.org');
  const listed = (await x.api('/accounts')).body.accounts.find((a) => a.email === 'ada@example.org').id;
  await call('POST', '/api/account/delete', { cookie: ada.cookie, body: {} });
  const eve = await x.join('eve@example.org');
  assert.notEqual(idOf('eve@example.org'), id);
  assert.equal((await x.api(`/accounts/${listed}`, { action: 'approve', expected_status: 'waiting' })).status, 404);
  assert.equal((await call('GET', '/api/secret', { cookie: eve.cookie })).status, 403);
});

test('refused accounts do not use up the places for new ones', async () => {
  const add = db.prepare("insert into users (email, name, created_at, access, decided_at) values (?, '', ?, 'refused', ?)");
  for (let i = 0; i < 200; i++) add.run(`p${i}@example.org`, t, t);
  assert.equal((await x.join('ada@example.org')).status, 200);
});

test('someone blocked while their request is still arriving gets nothing done', async () => {
  const { cookie } = await x.join('ada@example.org');
  await x.decide('ada@example.org', 'approved');
  const answer = new Promise((ok, no) => {
    const req = rawRequest(`${x.base}/api/slow`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Length': 2 } }, (r) => { r.resume(); ok(r.statusCode); }).on('error', no);
    req.write('{');
    wait(100).then(() => x.decide('ada@example.org', 'blocked')).then(() => req.end('}'), no);
  });
  assert.equal(await answer, 401);
  assert.equal(x.slow, 0);
});

test('stats: under 50 KB also with 200 long names', async () => {
  for (let i = 0; i < 199; i++) db.prepare('update users set access = ?, name = ? where id = ?').run('approved', '名'.repeat(60), newMailUser(db, `p${i}@example.org`, 'de', t).id);
  const { body } = await call('GET', '/api/stats', { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 50000);
  assert.ok(body.people.length > 100);
});

test('the key for the hashes stays the same after a restart, only for the owner, and is not in the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schwarzweiss-'));
  try {
    const open = () => { const d = openDb(join(dir, 'schwarzweiss.db')); const key = d.identityKey.toString('hex'); d.close(); return key; };
    const key = open();
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(open(), key);
    assert.equal(statSync(join(dir, 'identity.key')).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deleting an account: running games go on without the person, chat, name and address are gone, open invitations end', async () => {
  const [ada, bob] = [await x.member('ada@example.org', 'Ada'), await x.member('bob@example.org', 'Bob')];
  const post = async (path, body, cookie) => { const r = await x.post(`/api${path}`, body, { cookie }); assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`); return r.body; };
  const { id } = await post('/games', { mode: 'last', length: 4, max: 3, open: true, lang: 'de' }, ada);
  await post(`/games/${id}/join`, {}, bob);
  await post(`/games/${id}/word`, { word: 'HAUS' }, ada); await post(`/games/${id}/word`, { word: 'BROT' }, bob);
  await post(`/games/${id}/start`, {}, ada);
  await post(`/games/${id}/chat`, { text: 'privat' }, ada);
  await post('/account/delete', {}, ada);
  const { body: game } = await call('GET', `/api/games/${id}`, { cookie: bob });
  assert.equal(game.status, 'done');
  assert.deepEqual([game.chat, game.players.map((p) => p.name).sort()], [[], ['Bob', null]]);
  const left = JSON.stringify(['users', 'players', 'chat', 'invitation', 'sessions', 'devices'].map((n) => db.prepare(`select * from ${n}`).all()));
  assert.doesNotMatch(left, /ada@|privat|"Ada"/);
  const stats = (await call('GET', '/api/stats', { headers: { Authorization: `Bearer ${TOKEN}` } })).body;
  assert.deepEqual(stats.totals, { games_started: 1, games_finished: 1, guesses_made: 0 });
});

test('the event stream needs an approved session and ends when the person is blocked', async () => {
  const waits = await x.join('ada@example.org');
  assert.equal((await call('GET', '/api/events', { cookie: waits.cookie })).status, 403);
  await x.decide('ada@example.org', 'approved');
  const stream = await x.request('GET', '/api/events', { cookie: waits.cookie });
  assert.equal(stream.status, 200);
  await x.decide('ada@example.org', 'blocked');
  const posted = x.post('/api/games', { mode: 'last', length: 4, max: 3, open: true, lang: 'de' }, { cookie: admin }); // tells every stream about the lobby
  let text = '';
  for await (const c of stream.body) text += Buffer.from(c).toString(); // ends by itself
  assert.doesNotMatch(text, /data:/);
  assert.equal((await posted).status, 200);
});

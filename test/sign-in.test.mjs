// Address and password, the code that proves an address.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tokenHash } from '../server/accounts.mjs';
import { bauePasswort } from '../server/passwort.mjs';
import { startSchwarzweiss, codeIn, PW, PW2 } from './helpers.mjs';

let x;
beforeEach(async () => { x = await startSchwarzweiss(); });
afterEach(() => x.close());
const ADA = 'ada@example.org';
const secret = async (cookie) => (await x.call('GET', '/api/secret', { cookie })).status;

test('address and password; wrong, unknown and without a password are the same answer', async () => {
  await x.join(ADA);
  assert.equal(await secret((await x.signIn(ADA)).cookie), 403); // waits
  await x.decide(ADA, 'approved');
  assert.equal(await secret((await x.signIn(' Ada@Example.org ')).cookie), 200);
  assert.ok(!JSON.stringify(x.row(ADA)).includes(PW));
  const wrong = await x.signIn(ADA, PW2);
  const unknown = await x.signIn('nobody@example.org', PW2);
  x.db.prepare('update users set password = null where email = ?').run(ADA);
  const none = await x.signIn(ADA);
  assert.deepEqual([wrong.status, wrong.body, wrong.cookie], [403, { error: 'sign-in-wrong' }, '']);
  assert.deepEqual([unknown.status, unknown.body], [wrong.status, wrong.body]);
  assert.deepEqual([none.status, none.body], [wrong.status, wrong.body]);
  assert.ok(!x.logs.join('\n').match(/ada@|example\.org|Kirsch/i));
});

test('the rules for a password hold on the server', async () => {
  const p = await x.prove(ADA);
  for (const [password, code] of [['short', 'password-short'], ['x1'.repeat(65), 'password-long'], [ADA, 'password-address'], ['my schwarzweiss 1', 'password-name'], ['password1234', 'password-common'], [undefined, 'password-short']]) {
    const r = await x.post('/api/mail/request', { email: ADA, name: 'Ada', password }, p);
    assert.deepEqual([r.status, r.body.error], [400, code]);
  }
  assert.equal(x.row(ADA), undefined);
});

test('codes: bound to browser and address, one use, five tries, ten minutes; the proof lasts 30', async () => {
  const code = async (cookie) => { const r = await x.post('/api/mail/code', { email: ADA }, { cookie }); assert.match(r.headers.getSetCookie()[0], /Max-Age=1800\b/); return { cookie: r.cookie, code: codeIn(x.mails.at(-1)) }; };
  const check = (email, c, cookie) => x.post('/api/mail/check', { email, code: c }, { cookie });
  const a = await code();
  assert.equal((await check(ADA, a.code)).status, 410);
  assert.equal((await check('bob@example.org', a.code, a.cookie)).status, 403);
  assert.equal((await check(ADA, a.code, a.cookie)).status, 200);
  assert.equal((await check(ADA, a.code, a.cookie)).status, 410);
  const ask = (email, cookie) => x.post('/api/mail/request', { email, name: 'A', password: PW }, { cookie });
  assert.equal((await ask('bob@example.org', a.cookie)).status, 410);
  assert.equal((await ask(ADA)).status, 410);
  x.t += 25 * 60000;
  assert.equal((await x.post('/api/mail/request', { email: ADA, name: 'A', password: 'short' }, { cookie: a.cookie })).body.error, 'password-short');
  x.t += 6 * 60000;
  assert.equal((await ask(ADA, a.cookie)).status, 410);
  const b = await code();
  const wrong = b.code === '000000' ? '000001' : '000000';
  for (const status of [403, 403, 403, 403, 410]) assert.equal((await check(ADA, wrong, b.cookie)).status, status);
  assert.equal((await check(ADA, b.code, b.cookie)).status, 410);
  x.t += 86400000;
  const c = await code();
  x.t += 10 * 60000;
  assert.equal((await check(ADA, c.code, c.cookie)).status, 410);
});

test('known and unknown addresses get the same answer and mail; the limits per address and per site', async () => {
  const ask = (email, ip) => x.post('/api/mail/code', { email, lang: 'en' }, { ip });
  const [known, unknown] = [await ask('admin@example.org', '10.0.0.1'), await ask('nobody@example.org', '10.0.0.2')];
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
  assert.equal(x.mails[0].text.replace(/\d{6}/, ''), x.mails[1].text.replace(/\d{6}/, ''));
  await ask('nobody@example.org', '10.0.0.3'); await ask('nobody@example.org', '10.0.0.4');
  assert.equal((await ask('nobody@example.org', '10.0.0.5')).status, 429);
  // One IPv6 connection has many /64: three mails to an address a day for its /48.
  const got = [];
  for (let i = 1; i <= 4; i++) { got.push((await ask(ADA, `2001:db8:1:${i}::1`)).status); x.t += 20 * 60000; }
  assert.deepEqual(got, [200, 200, 200, 429]);
});

test('forgotten: a new password ends every other session; a known address that asks for access gets there too', async () => {
  const { cookie } = await x.join(ADA);
  await x.decide(ADA, 'approved');
  assert.equal((await x.post('/api/mail/password', { email: ADA, password: PW2 })).status, 410);
  const p = await x.prove(ADA);
  assert.deepEqual(p.body, { known: true });
  assert.equal((await x.post('/api/mail/request', { email: ADA, name: 'Eve', password: PW2 }, p)).body.error, 'account-exists');
  const done = await x.post('/api/mail/password', { email: ADA, password: PW2 }, p);
  assert.equal(await secret(done.cookie), 200);
  assert.equal(await secret(cookie), 401);
  assert.equal((await x.signIn(ADA, PW)).status, 403);
  assert.equal((await x.signIn(ADA, PW2)).status, 200);
  assert.equal((await x.post('/api/mail/password', { email: ADA, password: PW }, p)).status, 410); // used
  const q = await x.prove('new@example.org');
  assert.equal((await x.post('/api/mail/password', { email: 'new@example.org', password: PW }, q)).body.error, 'no-account');
});

test('signed in: change with the old password, or with a code while there is none; only this session stays', async () => {
  await x.join(ADA);
  await x.decide(ADA, 'approved');
  const [one, two] = [(await x.signIn(ADA)).cookie, (await x.signIn(ADA)).cookie];
  const change = (body, cookie = one) => x.post('/api/mail/change', body, { cookie });
  assert.equal((await change({ old: PW2, password: PW2 })).body.error, 'password-old');
  assert.equal((await change({ old: PW, password: PW2 })).status, 200);
  assert.deepEqual([await secret(one), await secret(two)], [200, 401]);
  x.db.prepare('update users set password = null where email = ?').run(ADA);
  assert.equal((await change({ password: PW })).status, 410);
  const p = await x.prove(ADA, { cookie: one });
  assert.equal((await change({ password: PW }, p.cookie)).status, 200);
  assert.equal((await x.signIn(ADA, PW)).status, 200);
  const waiting = await x.join('bob@example.org');
  assert.equal((await change({ old: PW, password: PW2 }, waiting.cookie)).status, 403);
});

test('wrong passwords: five per address and network, at most two at once; elsewhere it goes on', async () => {
  await x.join(ADA);
  for (let i = 0; i < 5; i++) assert.equal((await x.signIn(ADA, PW2)).status, 403);
  assert.equal((await x.signIn(ADA)).status, 429);
  assert.equal((await x.signIn(ADA, PW, { ip: '10.8.8.8' })).status, 200);
  const burst = await Promise.all(Array.from({ length: 10 }, () => x.signIn(ADA, PW2, { ip: '10.7.7.7' })));
  assert.ok(burst.filter((r) => r.status === 403).length <= 5);
});

test('a block that comes while a password is hashed holds', async () => {
  await x.join(ADA);
  await x.decide(ADA, 'approved');
  const p = await x.prove(ADA);
  const pending = x.post('/api/mail/password', { email: ADA, password: PW2 }, p);
  x.db.prepare("update users set access = 'blocked' where email = ?").run(ADA);
  assert.deepEqual((await pending).body, { access: 'refused' });
  assert.equal(x.db.prepare('select count(*) n from sessions where user_id = ?').get(x.row(ADA).id).n, 0);
});

test('an admin address from the environment is in at once, without a request or a notice', async () => {
  assert.equal(x.row('admin@example.org').access, 'approved');
  assert.equal(await secret(x.admin), 200);
  assert.ok(!x.logs.includes('access: new request'));
});

/** passwort.mjs with a door: what comes back from the next check waits until open(). */
function withDoor() {
  const real = bauePasswort({ params: { N: 2 ** 10, r: 8, p: 1 } });
  const door = { shut: false };
  const passwords = { ...real, pruefe: async (...a) => {
    const ok = await real.pruefe(...a);
    if (door.shut) { door.shut = false; await new Promise((r) => { door.open = r; door.reached(); }); }
    return ok;
  } };
  const wait = () => new Promise((r) => { door.shut = true; door.reached = r; });
  return { passwords, door, wait };
}

test('a sign-in with the old password that is still being checked opens nothing once there is a new one', async () => {
  const { passwords, door, wait } = withDoor();
  const y = await startSchwarzweiss({ passwords });
  try {
    await y.join(ADA);
    await y.decide(ADA, 'approved');
    const reached = wait();
    const pending = y.signIn(ADA);
    await reached;
    const p = await y.prove(ADA);
    assert.equal((await y.post('/api/mail/password', { email: ADA, password: PW2 }, p)).status, 200);
    door.open();
    const late = await pending;
    assert.deepEqual([late.status, late.body, late.cookie], [403, { error: 'sign-in-wrong' }, '']);
    assert.equal(y.db.prepare('select count(*) n from sessions where user_id = ?').get(y.row(ADA).id).n, 1); // only the new password's
  } finally { await y.close(); }
});

test('an odd language still gets a code, in German', async () => {
  for (const [i, lang] of ['constructor', '__proto__', 'xx', { a: 1 }, ['en'], null].entries()) {
    assert.equal((await x.post('/api/mail/code', { email: `p${i}@example.org`, lang }, { ip: `10.4.0.${i}` })).status, 200, String(lang));
    assert.equal(x.mails.at(-1).subject, 'Schwarzweiß: dein Code');
  }
});

test('deleting the account does not empty the mail limit of the address', async () => {
  for (let i = 0; i < 3; i++) {
    const { cookie } = await x.join(ADA);
    assert.equal((await x.post('/api/account/delete', {}, { cookie })).status, 200);
  }
  assert.equal((await x.post('/api/mail/code', { email: ADA, lang: 'en' }, { ip: '10.5.5.5' })).status, 429);
  assert.ok(!x.db.prepare('select who from mail_counts').all().some((r) => r.who === tokenHash(ADA))); // a plain hash could be guessed
});

const NC = 'https://cloud.example';
const nextcloud = (user) => ({ url: NC, clientId: 'cid', clientSecret: 'secret', group: 'schwarzweiss', fetch: async (url, opts) => (url.includes('/token')
  ? new Response(JSON.stringify({ access_token: 'tok' }), { status: new URLSearchParams(opts.body).get('code') === 'good' ? 200 : 400 })
  : new Response(JSON.stringify({ ocs: { data: { id: user, displayname: user, language: 'de', groups: ['schwarzweiss'] } } }))) });
const back = (y, code, cookie = '') => y.call('GET', `/api/nextcloud/back?code=${code}&state=s`, { cookie: [cookie, 'schwarzweiss_nc=s'].filter(Boolean).join('; ') });

test('while Nextcloud is paused, an admin named by a proven address gets in and can approve people', async () => {
  const y = await startSchwarzweiss({ nextcloud: nextcloud('Julian') });
  try {
    for (let i = 0; i < 3; i++) await back(y, 'bad');
    const paused = await back(y, 'good');
    assert.deepEqual([paused.headers.get('location').split('#')[1], paused.cookie], ['nc=paused', '']);
    const { status, cookie } = await y.signIn('admin@example.org');
    assert.equal(status, 200);
    assert.equal((await y.call('GET', '/api/me', { cookie })).body.user.access, 'approved');
    await y.join(ADA);
    assert.equal((await y.decide(ADA, 'approved')).status, 200);
  } finally { await y.close(); }
});

test('a Nextcloud sign-in in the browser of a waiting mail account signs in the Nextcloud account and leaves the other as it is', async () => {
  const y = await startSchwarzweiss({ nextcloud: nextcloud('ada') });
  try {
    const { cookie } = await y.join(ADA);
    const before = { ...y.row(ADA) };
    const nc = await back(y, 'good', cookie);
    const who = (await y.call('GET', '/api/me', { cookie: nc.cookie })).body.user;
    assert.equal(who.access, 'approved');
    assert.notEqual(who.id, before.id);
    assert.deepEqual({ ...y.row(ADA) }, before);
    assert.equal(before.access, 'waiting');
    assert.equal((await y.call('GET', '/api/secret', { cookie })).status, 403);
  } finally { await y.close(); }
});

test('signing out while a new password is being hashed: the change does not go through', async () => {
  const real = bauePasswort({ params: { N: 2 ** 10, r: 8, p: 1 } });
  let during = null;
  const y = await startSchwarzweiss({ passwords: { ...real, hashe: async (...a) => { const h = await real.hashe(...a); await during?.(); return h; } } });
  try {
    const cookie = await y.member(ADA, 'Ada');
    during = async () => { during = null; await y.post('/api/logout', {}, { cookie }); };
    assert.equal((await y.post('/api/mail/change', { old: PW, password: PW2 }, { cookie })).status, 401);
    assert.equal((await y.signIn(ADA, PW)).status, 200);
  } finally { await y.close(); }
});

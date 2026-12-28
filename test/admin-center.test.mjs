// The admin center (himbeersche/docs/agents/admin-api.md): accounts and personal invitations.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { invitationMail } from '../server/mail-texts.mjs';
import { startSchwarzweiss, ORIGIN, PW, PW2, STATS, ADMIN } from './helpers.mjs';

const DAY = 86400000;
const ADA = 'ada@example.org';
let x;
beforeEach(async () => { x = await startSchwarzweiss(); });
afterEach(() => x.close());
const list = async () => (await x.api('/accounts')).body;
const find = async (email) => (await list()).accounts.find((a) => a.email === email);
const act = async (email, action, more = {}) => { const a = await find(email); return x.api(`/accounts/${a.id}`, { action, expected_status: a.status, ...more }); };
const invite = (body) => x.api('/invitations', body);
const tokenIn = (text) => text.match(/#invitation=([\w-]+)/)[1];
const accept = (token, body = {}, o = {}) => x.post('/api/mail/invitation/accept', { token, name: 'Ada', password: PW, ...body }, o);

test('404 without the token, with a wrong one or the stats token; a session opens nothing; the token opens nothing else', async () => {
  for (const Authorization of ['', 'Bearer wrong', `Bearer ${STATS}`]) {
    for (const [path, body] of [['/accounts'], ['/accounts/abc', {}], ['/invitations', {}], ['/nope']]) assert.deepEqual([(await x.api(path, body, { Authorization })).status], [404]);
  }
  assert.equal((await x.call('GET', '/api/admin-api/accounts', { cookie: x.admin })).status, 404);
  assert.equal((await x.call('GET', '/api/secret', { headers: { Authorization: `Bearer ${ADMIN}` } })).status, 401);
  assert.equal((await x.api('/accounts')).headers.get('cache-control'), 'no-store');
  for (const adminToken of ['', 'short', STATS]) {
    const off = await startSchwarzweiss({ adminToken });
    try { assert.equal((await off.api('/accounts')).status, 404); } finally { await off.close(); }
  }
});

test('the list has the agreed form, who waits comes first, ids say nothing', async () => {
  await x.join(ADA, { message: 'Hi, I am Ada' });
  const body = await list();
  assert.deepEqual([body.version, body.app, body.rights.map((r) => [r.key, r.type])], [1, 'schwarzweiss', []]);
  const { id, ...ada } = body.accounts[0];
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.deepEqual(ada, { name: 'Ada', email: ADA, sign_in: ['password'], status: 'waiting', admin: false, message: 'Hi, I am Ada', requested_at: '2026-12-10T09:00:00Z', last_active: null, rights: {}, owner_mail: 'sent' });
  assert.equal(body.accounts.find((a) => a.admin).email, 'admin@example.org');
  assert.deepEqual(body.invitations, []);
});

test('approve, block, unblock, refuse, delete: all of them', async () => {
  const { cookie } = await x.join(ADA);
  const r = await act(ADA, 'approve');
  assert.deepEqual([r.status, r.body.mail], [200, 'sent']);
  assert.equal(x.mails.at(-1).to, ADA);
  assert.equal((await x.call('GET', '/api/secret', { cookie })).status, 200);
  assert.equal((await act(ADA, 'refuse')).body.error, 'not-from-status');
  assert.equal((await act(ADA, 'block')).status, 200);
  assert.equal((await x.call('GET', '/api/secret', { cookie })).status, 401);
  assert.equal((await act(ADA, 'unblock')).body.account.status, 'approved');
  const { id } = await find(ADA);
  assert.equal((await act(ADA, 'delete')).body.id, id);
  assert.equal(x.row(ADA), undefined);
  assert.equal((await x.api(`/accounts/${id}`, { action: 'block', expected_status: 'approved' })).status, 404);
  await x.join('bob@example.org');
  assert.equal((await act('bob@example.org', 'refuse')).body.account.status, 'refused');
  assert.deepEqual(x.db.prepare('select aktion a from admin_api_log order by id').all().map((l) => l.a), ['approve', 'block', 'unblock', 'delete', 'refuse']);
});

test('409 for an old status, 403 for an admin, 400 for unknown things, 413 for a big body', async () => {
  await x.join(ADA);
  const { id } = await find(ADA);
  const post = (body, to = id) => x.api(`/accounts/${to}`, body);
  assert.equal((await post({ action: 'block', expected_status: 'approved' })).status, 409);
  assert.deepEqual((await post({ action: 'delete', expected_status: 'approved' }, (await find('admin@example.org')).id)).body, { error: 'admin' });
  for (const [body, error] of [[{ action: 'make_admin', expected_status: 'waiting' }, 'action'], [{ action: 'approve', expected_status: 'waiting', x: 1 }, 'unknown-field'], [{ action: 'approve', expected_status: 'waiting', rights: { root: true } }, 'unknown-right'], [[], 'json'], [null, 'json']]) {
    assert.deepEqual([(await post(body)).body.error], [error]);
  }
  const big = await post({ action: 'approve', expected_status: 'waiting', x: 'y'.repeat(9000) });
  assert.deepEqual([big.status, big.body], [413, { error: 'too-large' }]);
  assert.equal(x.row(ADA).access, 'waiting');
});

test('an invitation by mail: seeing changes nothing, accepting works once, in at once', async () => {
  const r = await invite({ email: ' Ada@Example.org ', name: 'Ada' });
  assert.deepEqual([r.status, r.body.mail, r.body.url], [200, 'sent', undefined]);
  const token = tokenIn(x.mails.at(-1).text);
  for (let i = 0; i < 3; i++) assert.deepEqual((await x.post('/api/mail/invitation/see', { token })).body, { email: ADA, name: 'Ada' });
  assert.equal((await accept(token, {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await accept(token, { password: 'short' })).status, 400);
  assert.equal((await list()).invitations[0].state, 'open');
  const done = await accept(token, { email: 'eve@example.org' }); // the address of the invitation counts
  assert.equal(done.body.access, 'approved');
  assert.equal((await x.call('GET', '/api/secret', { cookie: done.cookie })).status, 200);
  assert.equal(x.row('eve@example.org'), undefined);
  const [inv] = (await list()).invitations;
  assert.deepEqual([inv.state, inv.result, inv.account], ['accepted', 'new', (await find(ADA)).id]);
  assert.deepEqual([(await accept(token)).body, (await x.post('/api/mail/invitation/see', { token })).status], [{ error: 'invitation-gone' }, 410]);
  assert.ok(!x.logs.join('\n').includes(token));
});

test('without an address: the link is in the one answer; a code proves the address first', async () => {
  const { body } = await invite({ rights: {} });
  assert.ok(body.url.startsWith(`${ORIGIN}/#invitation=`));
  const token = tokenIn(body.url);
  assert.equal((await accept(token, { email: ADA })).status, 410); // not proven
  const p = await x.prove(ADA, { path: '/api/mail/invitation/check', extra: { token } });
  assert.equal(p.status, 200);
  assert.equal((await accept(token, { email: 'eve@example.org' }, p)).status, 410);
  assert.equal((await accept(token, { email: ADA }, p)).body.access, 'approved');
  assert.ok(!JSON.stringify(await list()).includes(token));
});

test('known addresses: 409 for approved, blocked and admin; a waiting one is approved and keeps its password', async () => {
  await x.join(ADA);
  await invite({ email: ADA });
  const r = await accept(tokenIn(x.mails.at(-1).text), { name: 'Eve', password: PW2 });
  assert.deepEqual([r.body, r.cookie], [{ signIn: true }, '']);
  assert.deepEqual([x.row(ADA).access, x.row(ADA).name], ['approved', 'Ada']);
  assert.equal((await x.signIn(ADA)).status, 200);
  assert.equal((await invite({ email: ADA })).body.error, 'already-approved');
  await act(ADA, 'block');
  assert.equal((await invite({ email: ADA })).body.error, 'blocked');
  assert.equal((await invite({ email: 'admin@example.org' })).body.error, 'admin');
});

test('expired, revoked, replaced and resent links; blocking someone ends their invitation', async () => {
  const send = async (email) => { const r = await invite({ email }); return { id: r.body.id, token: tokenIn(x.mails.at(-1).text) }; };
  const see = async (token) => (await x.post('/api/mail/invitation/see', { token })).status;
  const a = await send(ADA);
  const b = await send(ADA);
  assert.deepEqual([await see(a.token), await see(b.token)], [410, 200]);
  await x.api(`/invitations/${b.id}`, { action: 'resend' });
  const c = tokenIn(x.mails.at(-1).text);
  assert.deepEqual([await see(b.token), await see(c)], [410, 200]);
  await x.api(`/invitations/${b.id}`, { action: 'revoke' });
  assert.deepEqual([await see(c), (await x.api(`/invitations/${b.id}`, { action: 'resend' })).status], [410, 409]);
  const d = await send(ADA);
  x.t += 7 * DAY;
  assert.equal(await see(d.token), 410);
  await x.join('bob@example.org');
  const e = await send('bob@example.org');
  await act('bob@example.org', 'refuse');
  assert.equal(await see(e.token), 410);
  assert.equal((await invite({ email: ADA, rights: { ai: true } })).status, 400);
});

test('the invitation mail: three languages, the name on one line and defused, never in the subject', () => {
  const { subject, text } = invitationMail('https://i.example/#invitation=abc', 'Eve\r\nBcc: https://evil.example');
  assert.ok(!subject.includes('Eve') && !/https:\/\/evil|\nBcc/.test(text));
  for (const word of ['Annehmen', 'Accept', 'Aceptar']) assert.ok(text.includes(word));
});

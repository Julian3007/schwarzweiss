import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth-routes.mjs';
import { findSession, startSession, sweepAccounts, SESSION_IDLE_MS, SESSION_MAX_MS } from '../server/accounts.mjs';
import { createDemo } from '../server/demo.mjs';
import { startApp, ORIGIN } from './helpers.mjs';

const NC = 'https://cloud.example';
let ncUser = { id: 'giuliano', displayname: 'Julian', language: 'en', groups: ['admin', 'schwarzweiss'] };
const fakeFetch = async (url, opts = {}) => {
  if (url === `${NC}/index.php/apps/oauth2/api/v1/token`) {
    const p = new URLSearchParams(opts.body);
    const ok = p.get('code') === 'good-code' && p.get('client_secret') === 'secret' && p.get('redirect_uri') === `${ORIGIN}/api/nextcloud/back`;
    return new Response(JSON.stringify(ok ? { access_token: 'tok' } : {}), { status: ok ? 200 : 400 });
  }
  if (url === `${NC}/ocs/v2.php/cloud/user?format=json` && opts.headers.Authorization === 'Bearer tok') {
    return new Response(JSON.stringify({ ocs: { data: ncUser } }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};

let db;
let app;
before(async () => {
  db = openDb(':memory:');
  const auth = createAuth({ db, origin: ORIGIN, nextcloud: { url: NC, clientId: 'cid', clientSecret: 'secret', group: 'schwarzweiss', fetch: fakeFetch }, limit: { perAddress: 12 } });
  app = await startApp(createApp({ db, origin: ORIGIN, routes: auth.routes, open: auth.open, sessionUser: auth.sessionUser }));
});
after(() => app.close());

const cookies = (res) => (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]);
async function signIn(code = 'good-code') {
  const start = await app.request('GET', '/api/nextcloud/start');
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get('location'));
  assert.equal(to.origin + to.pathname, `${NC}/index.php/apps/oauth2/authorize`);
  const state = to.searchParams.get('state');
  const stateCookie = cookies(start).find((c) => c.startsWith('schwarzweiss_nc='));
  const back = await app.request('GET', `/api/nextcloud/back?code=${code}&state=${state}`, { cookie: stateCookie });
  return { back, session: cookies(back).find((c) => c.startsWith('schwarzweiss=') && c !== 'schwarzweiss=') };
}

test('a member of the group schwarzweiss signs in; the same person comes back', async () => {
  const first = await signIn();
  assert.equal(first.back.headers.get('location'), `${ORIGIN}/`);
  assert.match(first.back.headers.getSetCookie().join('\n'), /schwarzweiss=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
  const me = await (await app.request('GET', '/api/me', { cookie: first.session })).json().then((r) => r.user);
  assert.deepEqual([me.name, me.lang], ['Julian', 'en']);
  const again = await signIn();
  assert.equal((await (await app.request('GET', '/api/me', { cookie: again.session })).json()).user.id, me.id);
});

test('someone outside the group, a wrong state or a bad code gets no session', async () => {
  ncUser = { ...ncUser, groups: ['admin'] };
  const outside = await signIn();
  assert.equal(outside.back.headers.get('location'), `${ORIGIN}/#nc=group`);
  assert.equal(outside.session, undefined);
  ncUser = { ...ncUser, groups: ['schwarzweiss'] };
  const bad = await signIn('bad-code');
  assert.equal(bad.back.headers.get('location'), `${ORIGIN}/#nc=error`);
  const forged = await app.request('GET', '/api/nextcloud/back?code=good-code&state=x', { cookie: 'schwarzweiss_nc=y' });
  assert.equal(forged.headers.get('location'), `${ORIGIN}/#nc=error`);
});

test('the language is set on the server, only to a known one, and only with the right Origin', async () => {
  const { session } = await signIn();
  assert.equal((await app.request('POST', '/api/me/lang', { cookie: session, body: { lang: 'es' } })).status, 200);
  assert.equal((await (await app.request('GET', '/api/me', { cookie: session })).json()).user.lang, 'es');
  assert.equal((await app.request('POST', '/api/me/lang', { cookie: session, body: { lang: 'fr' } })).status, 400);
  assert.equal((await app.request('POST', '/api/me/lang', { cookie: session, body: { lang: 'de' }, origin: 'http://evil.test' })).status, 403);
});

test('signing out ends the session on the server', async () => {
  const { session } = await signIn();
  await app.request('POST', '/api/logout', { cookie: session });
  assert.equal((await (await app.request('GET', '/api/me', { cookie: session })).json()).user, null);
});

test('too many round trips from one address are refused', async () => {
  let last;
  for (let i = 0; i < 15; i++) last = await app.request('GET', '/api/nextcloud/start');
  assert.equal(last.status, 429);
});

test('sessions expire on the server: 30 days idle, 180 days at most', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const userId = db.prepare('select id from users').get().id;
  const idle = startSession(db, userId, t0);
  assert.ok(findSession(db, idle, t0 + SESSION_IDLE_MS - 1000));
  assert.equal(findSession(db, idle, t0 + 2 * SESSION_IDLE_MS + 1000), null);
  let t = t0;
  const busy = startSession(db, userId, t0);
  while (t < t0 + SESSION_MAX_MS - 86400000) { t += 10 * 86400000; assert.ok(findSession(db, busy, t)); }
  assert.equal(findSession(db, busy, t0 + SESSION_MAX_MS + 1000), null);
  startSession(db, userId, t0);
  sweepAccounts(db, t0 + SESSION_MAX_MS + 1000);
  assert.equal(db.prepare('select count(*) n from sessions where created_at = ?').get(t0).n, 0);
});

test('sign-in failures are logged with a short reason and never a value', async () => {
  const d = openDb(':memory:');
  const auth = createAuth({ db: d, origin: ORIGIN, nextcloud: { url: NC, clientId: 'cid', clientSecret: 'secret', group: 'schwarzweiss', fetch: fakeFetch } });
  const own = await startApp(createApp({ db: d, origin: ORIGIN, routes: auth.routes, open: auth.open, sessionUser: auth.sessionUser }));
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const start = await own.request('GET', '/api/nextcloud/start');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const stateCookie = cookies(start).find((c) => c.startsWith('schwarzweiss_nc='));
    await own.request('GET', `/api/nextcloud/back?code=bad-code&state=${state}`, { cookie: stateCookie });
    await own.request('GET', '/api/nextcloud/back?code=secret-code-123&state=x', { cookie: 'schwarzweiss_nc=y' });
    await own.request('GET', '/api/nextcloud/back?code=secret-code-123&state=x');
    await own.request('GET', '/api/nextcloud/back?error=access_denied&state=x');
    const again = await own.request('GET', '/api/nextcloud/start');
    const s2 = new URL(again.headers.get('location')).searchParams.get('state');
    await own.request('GET', `/api/nextcloud/back?code=good-code&state=${s2}`, { cookie: cookies(again).find((c) => c.startsWith('schwarzweiss_nc=')) });
  } finally { console.log = orig; await own.close(); }
  const log = lines.filter((l) => l.startsWith('nextcloud sign-in')).join('\n');
  assert.match(log, /token 400 no-token/);
  assert.match(log, /state mismatch/);
  assert.match(log, /no state cookie/);
  assert.match(log, /no code \(access_denied\)/);
  assert.match(log, /ok \(new person\)/);
  assert.doesNotMatch(log, /secret|good-code|bad-code|tok\b/);
});

test('the group is matched without regard to case', async () => {
  const { createNextcloud } = await import('../server/nextcloud.mjs');
  const make = (groups) => createNextcloud({ url: NC, clientId: 'cid', clientSecret: 'secret', redirectUrl: `${ORIGIN}/api/nextcloud/back`, group: 'schwarzweiss',
    fetch: async (url, opts) => url.endsWith('/token') ? new Response(JSON.stringify({ access_token: 'tok' })) : new Response(JSON.stringify({ ocs: { data: { id: 'g', displayname: 'G', groups } } })) });
  assert.equal((await make(['SchwarzWeiss']).user('c')).id, 'g');
  await assert.rejects(make(['schwarzweisss', 'admin']).user('c'), { message: 'group' });
});

test('after three refused codes in 30 minutes the whole app sends no more to Nextcloud; good codes do not count', async () => {
  let t = 1e12;
  let sent = 0;
  const own = openDb(':memory:');
  const auth = createAuth({ db: own, origin: ORIGIN, now: () => t, nextcloud: { url: NC, clientId: 'cid', clientSecret: 'secret', fetch: (url, opts) => { if (url.includes('/token')) sent++; return fakeFetch(url, opts); } } });
  const other = await startApp(createApp({ db: own, origin: ORIGIN, trustedProxies: ['127.0.0.1'], routes: auth.routes, open: auth.open, sessionUser: auth.sessionUser }));
  let visitor = 0;
  const back = async (code) => (await other.request('GET', `/api/nextcloud/back?code=${code}&state=s`, { cookie: 'schwarzweiss_nc=s', headers: { 'X-Real-IP': `10.0.0.${++visitor}` } })).headers.get('location');
  const start = async () => (await other.request('GET', '/api/nextcloud/start')).headers.get('location');
  try {
    for (let i = 0; i < 5; i++) assert.equal(await back('good-code'), `${ORIGIN}/`);
    ncUser = { ...ncUser, groups: [] };
    for (let i = 0; i < 4; i++) assert.equal(await back('good-code'), `${ORIGIN}/#nc=group`); // Nextcloud took the code
    ncUser = { ...ncUser, groups: ['schwarzweiss'] };
    sent = 0;
    const many = await Promise.all(Array.from({ length: 8 }, () => back('bad-code')));
    assert.deepEqual([sent, many.filter((l) => l.endsWith('#nc=error')).length, many.filter((l) => l.endsWith('#nc=paused')).length], [3, 3, 5]);
    assert.deepEqual([await back('good-code'), await start(), sent], [`${ORIGIN}/#nc=paused`, `${ORIGIN}/#nc=paused`, 3]);
    t += 30 * 60000;
    assert.ok((await start()).startsWith(NC));
    assert.equal(await back('good-code'), `${ORIGIN}/`);
  } finally { await other.close(); }
});

test('the demo sign-in and its mailbox exist only when asked for and only on localhost', () => {
  const d = openDb(':memory:');
  const demo = createDemo({ db: d });
  for (const auth of [createAuth({ db: d, origin: 'http://localhost:18300' }), createAuth({ db: d, origin: 'https://schwarzweiss.fokus-pokus.com', demo })]) {
    assert.deepEqual([...Object.keys(auth.routes), ...auth.open].filter((k) => k.includes('demo')), []);
    assert.equal(auth.routes['GET /api/me']({ user: null }).ways.demo, null);
  }
  assert.equal(createAuth({ db: d, origin: 'http://localhost:18300', demo }).open.filter((k) => k.includes('demo')).length, 3);
});

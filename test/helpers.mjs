// The whole app on a random port, wired as in index.mjs, with a clock (x.t), a fake mail server (x.mails, x.broken) and an admin (x.admin: cookie).
import { createServer } from 'node:http';
import { openDb } from '../server/db.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth-routes.mjs';
import { createAccess, createAdminAccounts, createStateOf } from '../server/access.mjs';
import { createIsAdmin } from '../server/accounts.mjs';
import { createMailSignIn } from '../server/mail-signin.mjs';
import { statsRoute } from '../server/stats.mjs';
import { bauePasswort } from '../server/passwort.mjs';
import { baueAdminApi } from '../server/admin-api.mjs';
import { baueEinladungen } from '../server/einladung.mjs';
import { invitationMail } from '../server/mail-texts.mjs';
import { checkAddress } from '../server/mailer.mjs';
import { networkOf } from '../server/proxy.mjs';
import { createEvents } from '../server/events.mjs';
import { createGames } from '../server/games.mjs';
import { createBots } from '../server/bots.mjs';
import { createNotifier, createPusher, generateVapidKeys, pushRoutes } from '../server/push.mjs';

export const ORIGIN = 'http://sw.test';

export async function startApp(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (method, path, { body, cookie = '', origin = ORIGIN, headers = {} } = {}) => fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { server, base, request, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

export const PW = 'Kirschbaum im Hof 7';
export const PW2 = 'Apfelbaum am Bach 9';
export const STATS = 's'.repeat(40);
export const ADMIN = 'a'.repeat(40);
export const codeIn = (m) => m.text.match(/^\d{6}$/m)[0];

export async function startSchwarzweiss({ db = openDb(':memory:'), t = Date.UTC(2026, 11, 10, 9), adminToken = ADMIN, trustedProxies = ['127.0.0.1'], nextcloud = null, passwords = bauePasswort({ params: { N: 2 ** 10, r: 8, p: 1 } }) } = {}) {
  const x = { db, t, mails: [], broken: false, slow: 0, logs: [] };
  const now = () => x.t;
  const log = (line) => x.logs.push(line);
  const admins = ['admin@example.org', 'Julian'];
  const send = async (m) => { if (x.broken) throw Object.assign(new Error('x'), { step: 'connect', code: 0 }); x.mails.push(m); };
  const events = createEvents({ stillIn: (req) => x.auth.stillIn(req), beatMs: 30 });
  const vapid = generateVapidKeys();
  x.pushes = []; // { url, opts }: what would go to the push services; x.pushStatus: what they answer
  x.pending = new Set(); // what the notifier wants to look at later; x.later(): that moment has come
  x.later = async () => { const all = [...x.pending]; x.pending.clear(); for (const fn of all) await fn(); };
  const push = createPusher({ db, keys: vapid, subject: ORIGIN, now, fetch: async (url, opts) => { x.pushes.push({ url, opts }); return new Response(null, { status: x.pushStatus || 201 }); } });
  const notifier = createNotifier({ db, push, now, later: (fn) => { x.pending.add(fn); return () => x.pending.delete(fn); }, occasion: (u, g) => x.games.occasion(u, g) });
  x.games = createGames({ db, now, lobbyChanged: events.lobbyChanged, looked: notifier.looked, changed: (u, g) => { events.changed(u, g); x.bots.changed(g); notifier.changed(u, g); } });
  x.bots = createBots({ games: x.games, later: (fn) => { setImmediate(fn); } });
  x.access = createAccess({ db, origin: ORIGIN, send, notifyTo: 'boss@example.org', leaveGames: x.games.leaveAll, now, log });
  x.invitations = baueEinladungen({ db, link: (token) => `${ORIGIN}/#invitation=${token}`, adresse: checkAddress, stand: createStateOf(db, admins), sende: ({ an, url, name }) => send({ to: an, ...invitationMail(url, name) }), jetzt: now, log });
  const mail = createMailSignIn({ db, origin: ORIGIN, send, admins, invitations: x.invitations, passwords, now, log });
  x.auth = createAuth({ db, origin: ORIGIN, nextcloud, mail, access: x.access, admins, now });
  const adminApi = baueAdminApi({ db, token: adminToken, statsToken: STATS, app: 'schwarzweiss', rights: [], netz: networkOf, jetzt: now, einladungen: x.invitations,
    konten: createAdminAccounts({ db, access: x.access, isAdmin: createIsAdmin(db, admins), leaveGames: x.games.leaveAll, now }) });
  const app = await startApp(createApp({ db, origin: ORIGIN, trustedProxies, now, adminApi, waiting: x.auth.waiting, sessionUser: x.auth.sessionUser, open: [...x.auth.open, 'GET /api/stats'],
    routes: { ...x.auth.routes, ...events.routes, ...x.games.routes, ...pushRoutes({ db, publicKey: vapid.publicKey, push, sessionHash: x.auth.sessionHash }), 'GET /api/secret': () => ({ secret: 1 }), 'POST /api/slow': () => { x.slow++; }, 'GET /api/stats': statsRoute({ db, token: STATS, now }) } }));
  x.base = app.base;
  x.request = app.request;
  x.close = () => { events.closeAll(); return app.close(); };
  const jar = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
  x.call = async (method, path, { cookie, body, ip, headers, origin } = {}) => {
    const res = await app.request(method, path, { cookie, body, origin, headers: { ...(ip && { 'X-Real-IP': ip }), ...headers } });
    return { status: res.status, cookie: jar(res), body: await res.json().catch(() => null), headers: res.headers };
  };
  x.post = (path, body, o = {}) => x.call('POST', path, { ...o, body });
  x.api = (path, body, headers = {}) => x.call(body === undefined ? 'GET' : 'POST', `/api/admin-api${path}`, { body, origin: '', headers: { Authorization: `Bearer ${adminToken}`, ...headers } });
  let nets = 0;
  /** A browser that has proven the address; every call from a network of its own unless told otherwise. */
  x.prove = async (email, { cookie, ip = `10.1.${nets >> 8}.${nets++ & 255}`, path = '/api/mail/check', extra = {} } = {}) => {
    const asked = await x.post('/api/mail/code', { email, lang: 'en' }, { ip, cookie });
    if (asked.status !== 200) return asked;
    const all = [cookie, asked.cookie].filter(Boolean).join('; ');
    return { ...await x.post(path, { ...extra, email, code: codeIn(x.mails.filter((m) => m.to === email).at(-1)) }, { ip, cookie: all }), cookie: all, ip };
  };
  /** Code, name, password, message: a new account with a request (an admin address: approved). */
  x.join = async (email, more = {}) => {
    const p = await x.prove(email);
    return p.status === 200 ? x.post('/api/mail/request', { email, name: 'Ada', message: 'hi', password: PW, lang: 'en', ...more }, { cookie: p.cookie, ip: p.ip }) : p;
  };
  /** The same, already approved: the cookie. */
  x.member = async (email, name) => { const { cookie } = await x.join(email, { name }); await x.decide(email, 'approved'); return cookie; };
  x.signIn = (email, password = PW, o = {}) => x.post('/api/mail/sign-in', { email, password }, { ip: '10.9.9.9', ...o });
  x.row = (email) => db.prepare('select * from users where email = ?').get(email);
  /** What the admin center does: approve (or unblock), refuse, block. */
  x.decide = async (email, access, more = {}) => {
    const a = (await x.api('/accounts')).body.accounts.find((y) => y.email === email);
    const action = { approved: a.status === 'blocked' ? 'unblock' : 'approve', refused: 'refuse', blocked: 'block' }[access];
    return x.api(`/accounts/${a.id}`, { action, expected_status: a.status, ...more });
  };
  x.admin = (await x.join('admin@example.org', { name: 'Boss' })).cookie;
  x.mails.length = 0;
  return x;
}

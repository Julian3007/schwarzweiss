// The server: settings from the environment (.env.example names them all), then the app from app.mjs.
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';
import { createApp } from './app.mjs';
import { dailyBackup } from './backup.mjs';
import { berlin } from './time.mjs';
import { createAuth } from './auth-routes.mjs';
import { createIsAdmin, sweepAccounts } from './accounts.mjs';
import { createAccess, createAdminAccounts, createStateOf } from './access.mjs';
import { baueAdminApi, TOKEN_MIN as ADMIN_TOKEN_MIN } from './admin-api.mjs';
import { baueEinladungen } from './einladung.mjs';
import { invitationMail } from './mail-texts.mjs';
import { networkOf } from './proxy.mjs';
import { createMailSignIn } from './mail-signin.mjs';
import { checkAddress, mailSettings, sendMail } from './mailer.mjs';
import { statsRoute, TOKEN_MIN } from './stats.mjs';
import { createDemo } from './demo.mjs';
import { createEvents } from './events.mjs';
import { createGames } from './games.mjs';
import { createBots } from './bots.mjs';
import { createNotifier, createPusher, pushKeys, pushRoutes } from './push.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const env = process.env;
const PORT = Number(env.PORT || 18300);
const HOST = env.HOST || '127.0.0.1';
const ORIGIN = (env.SCHWARZWEISS_ORIGIN || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DATA_DIR = env.DATA_DIR || join(ROOT, 'data');
const list = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
const TRUSTED = list(env.TRUSTED_PROXIES);
const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(ORIGIN);
const demoOn = env.SCHWARZWEISS_DEMO === '1' && env.NODE_ENV !== 'production' && local && ['127.0.0.1', 'localhost'].includes(HOST);

const db = openDb(join(DATA_DIR, 'schwarzweiss.db'));
let auth;
const events = createEvents({ stillIn: (req) => auth.stillIn(req) });
// Notifications: the push services see this app's address and an encrypted message.
const vapid = pushKeys(DATA_DIR);
const push = createPusher({ db, keys: vapid, subject: local ? 'https://schwarzweiss.fokus-pokus.com' : ORIGIN });
const notifier = createNotifier({ db, push, occasion: (user, game) => games.occasion(user, game) });
const games = createGames({ db, lobbyChanged: events.lobbyChanged, looked: notifier.looked, changed: (users, game) => { events.changed(users, game); bots.changed(game); notifier.changed(users, game); } });
const bots = createBots({ games });

// Mail (SMTP_*, MAIL_FROM); without it only Nextcloud leads in. The demo keeps its mails to itself.
const demo = demoOn ? createDemo({ db }) : null;
const smtp = demo ? null : mailSettings(env, (why) => console.log(`mail off: ${why}`));
const send = demo ? demo.send : smtp && ((mail) => sendMail(smtp, mail));
const notifyTo = demo ? 'admin@example.org' : checkAddress(env.REGISTRATION_NOTIFY_TO) || '';
if (!notifyTo) console.log('REGISTRATION_NOTIFY_TO is not set or not an address: requests only show in the admin center');
const admins = list(env.SCHWARZWEISS_ADMINS);
const access = createAccess({ db, origin: ORIGIN, send, notifyTo, leaveGames: games.leaveAll });
if (demo) demo.decide = access.decide;
// Personal invitations from the admin center: only with mail, because accepting one means address and password. The token stands behind the #.
const invitations = send && baueEinladungen({
  db, link: (token) => `${ORIGIN}/#invitation=${token}`, adresse: checkAddress, stand: createStateOf(db, admins),
  sende: ({ an, url, name }) => send({ to: an, ...invitationMail(url, name) }).catch((err) => { throw Object.assign(err, { stufe: err?.step }); }),
});
const mail = send && createMailSignIn({ db, origin: ORIGIN, send, admins, invitations });
mail?.ready().catch(() => {});
// Nextcloud: OAuth 2.0 client, redirect URL <SCHWARZWEISS_ORIGIN>/api/nextcloud/back; only members of NEXTCLOUD_GROUP.
const nextcloud = env.NEXTCLOUD_URL ? { url: env.NEXTCLOUD_URL, clientId: env.NEXTCLOUD_CLIENT_ID, clientSecret: env.NEXTCLOUD_CLIENT_SECRET, group: env.NEXTCLOUD_GROUP || 'schwarzweiss' } : null;
auth = createAuth({ db, origin: ORIGIN, nextcloud, mail, access, demo, admins });

// Usage dashboard and admin center: each only with its own token of at least 32 characters, else 404. Tokens are never printed.
const statsToken = env.STATS_TOKEN || '';
if (statsToken && statsToken.length < TOKEN_MIN) console.log(`STATS_TOKEN is shorter than ${TOKEN_MIN} characters: /api/stats stays off`);
const stats = statsRoute({ db, token: statsToken, commit: /^[0-9a-f]{7,40}$/.test(env.APP_COMMIT || '') ? env.APP_COMMIT : null });
const adminToken = env.ADMIN_API_TOKEN || '';
if (adminToken && (adminToken.length < ADMIN_TOKEN_MIN || adminToken === statsToken)) console.log(`ADMIN_API_TOKEN is shorter than ${ADMIN_TOKEN_MIN} characters or the same as STATS_TOKEN: the admin center stays off`);
const adminApi = baueAdminApi({
  db, token: adminToken, statsToken, app: 'schwarzweiss', rights: [], netz: networkOf, einladungen: invitations,
  konten: createAdminAccounts({ db, access, isAdmin: createIsAdmin(db, admins), leaveGames: games.leaveAll }),
});
if (!TRUSTED.length && !local) console.log('TRUSTED_PROXIES is empty: behind a proxy, all visitors share the same limits');

// Each on its own: a full disk stops the backup, not the app and not the cleaning up.
const jobs = { backup: () => dailyBackup(db, join(DATA_DIR, 'backups'), berlin(Date.now()).day), accounts: () => sweepAccounts(db), games: () => games.sweep(), 'computer players': () => bots.wake(), invitations: () => invitations?.raeume(), 'admin log': () => adminApi.raeume() };
const hourly = () => { for (const [name, job] of Object.entries(jobs)) try { job(); } catch (err) { console.error(`hourly: ${name} failed: ${err.message}`); } };
notifier.wake();
hourly();
setInterval(hourly, 3600000).unref();
setInterval(() => access.sendDaily().catch((err) => console.error('access: summary failed:', err.message)), 3600000).unref();

const server = createServer(createApp({
  db, origin: ORIGIN, trustedProxies: TRUSTED, adminApi, sessionUser: auth.sessionUser, waiting: auth.waiting, open: [...auth.open, 'GET /api/stats'],
  routes: { ...auth.routes, ...events.routes, ...games.routes, ...pushRoutes({ db, publicKey: vapid.publicKey, push, sessionHash: auth.sessionHash }), 'GET /api/stats': stats },
}));
server.listen(PORT, HOST, () => console.log(`schwarzweiss on ${HOST}:${PORT} for ${ORIGIN}${demo ? ' (demo)' : ''}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { events.closeAll(); server.close(() => { db.close(); process.exit(0); }); server.closeIdleConnections(); });

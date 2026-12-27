// The server: settings from the environment, then the app from app.mjs.
//   PORT (18300), HOST (127.0.0.1), DATA_DIR (./data), SCHWARZWEISS_ORIGIN (http://localhost:PORT): the public address, checked on every write,
//   TRUSTED_PROXIES: addresses or IPv4 ranges whose X-Real-IP / X-Forwarded-For count.
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';
import { createApp } from './app.mjs';
import { createDemo } from './demo.mjs';
import { createEvents } from './events.mjs';
import { createGames } from './games.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 18300);
const HOST = process.env.HOST || '127.0.0.1';
const ORIGIN = (process.env.SCHWARZWEISS_ORIGIN || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(ORIGIN) && ['127.0.0.1', 'localhost'].includes(HOST);
const demo = process.env.SCHWARZWEISS_DEMO === '1' && process.env.NODE_ENV !== 'production' && local;
// Until the shared sign-in is built (.scratch/v1/spec.md, package 2) there is only the demo.
if (!demo) { console.error('Only the local demo exists so far: npm run demo'); process.exit(1); }

const db = openDb(join(DATA_DIR, 'schwarzweiss.db'));
const auth = createDemo(db);
const events = createEvents({ stillIn: auth.sessionUser });
const games = createGames({ db, changed: events.changed, lobbyChanged: events.lobbyChanged });
games.sweep();
setInterval(games.sweep, 3600000).unref();

const server = createServer(createApp({
  db, origin: ORIGIN, trustedProxies: (process.env.TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean),
  routes: { ...auth.routes, ...events.routes, ...games.routes }, open: auth.open, sessionUser: auth.sessionUser,
}));
server.listen(PORT, HOST, () => console.log(`schwarzweiss on ${HOST}:${PORT} for ${ORIGIN}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { events.closeAll(); server.close(() => { db.close(); process.exit(0); }); server.closeIdleConnections(); });

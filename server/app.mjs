// From Informer (server/app.mjs), with other names.
// The HTTP layer: static files, the JSON API, cookies, and the checks that apply to every
// request (Himbeersche rules of 2026-11-09): Origin on writes, proxy headers only from the
// proxy, strict CSP, error answers as codes. createApp() takes its dependencies so tests can run it.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { HttpError } from './errors.mjs';
import { clientAddress } from './proxy.mjs';

export { HttpError };

const PUBLIC = join(dirname(dirname(fileURLToPath(import.meta.url))), 'public');
// What anyone may load: the app's own code, styles and interface texts. Every other file in public/ needs an approved
// session, so a new file with content is closed until someone lists it here.
const OPEN_FILES = new Set(['index.html', 'app.js', 'access.js', 'i18n.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-512.png', 'push.js', 'sw.js', 'fonts/dm-sans.woff2', 'fonts/dm-sans-ext.woff2',
  'i18n/de.json', 'i18n/en.json', 'i18n/es.json']);
const MAX_BODY = 64 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.woff2': 'font/woff2',
};
export const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
};

export function send(req, res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = { ...SECURITY, 'Content-Type': type, ...headers };
  if (!/^(image|font)\//.test(type) && buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    buf = gzipSync(buf);
    h['Content-Encoding'] = 'gzip';
    h.Vary = 'Accept-Encoding';
  }
  res.writeHead(status, h);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      // The rest is read and thrown away, so that the answer arrives; the connection closes with it.
      if (size > max) { chunks.length = 0; reject(new HttpError(413, 'too-large', { Connection: 'close' })); } else chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      let x;
      try { x = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* refused below */ }
      // Always an object, so that no route has to look before it reads a field.
      if (x && typeof x === 'object' && !Array.isArray(x)) resolve(x); else reject(new HttpError(400, 'bad-json'));
    });
    req.on('error', reject);
  });
}

/** A route that wrote its own answer (redirects). */
export const REPLIED = Symbol('replied');

/**
 * Build the request handler.
 * - db: the open database; origin: the public address, checked on every write
 * - trustedProxies: addresses or IPv4 ranges whose proxy headers count
 * - routes: extra routes { 'METHOD /api/path/:id': (ctx) => result }, added by the other modules
 * - adminApi: from baueAdminApi() (admin-api.mjs): /api/admin-api/*, only with ADMIN_API_TOKEN; without it those paths are 404
 * - now: the clock (tests inject one)
 * A route gets ctx = { req, res, body, id, user, now, address }: user is the signed-in person or null,
 * address the caller's address (proxy headers only from a trusted proxy).
 * Every /api/* route needs an approved person unless it is listed in `open`, or in `waiting` (any signed-in person).
 */
export function createApp({ db, origin, trustedProxies = [], routes = {}, open = [], waiting = [], sessionUser = () => null, adminApi = null, now = Date.now }) {
  const all = { 'GET /api/health': () => ({ ok: true }), ...routes };
  const openRoutes = new Set(['GET /api/health', ...open]);
  const waitingRoutes = new Set(waiting);
  const needApproved = (user) => {
    if (!user) throw new HttpError(401, 'sign-in');
    if (user.access !== 'approved') throw new HttpError(403, 'waiting');
  };

  // Routes with one numeric id, e.g. GET /api/games/:id
  const patterns = Object.keys(all).filter((k) => k.includes(':id')).map((k) => {
    const [method, path] = k.split(' ');
    return { key: k, method, re: new RegExp('^' + path.replace(':id', '(\\d{1,12})') + '$') };
  });
  const findRoute = (method, path) => {
    const key = `${method} ${path}`;
    if (all[key]) return { key, id: null };
    for (const p of patterns) {
      const m = p.method === method && path.match(p.re);
      if (m) return { key: p.key, id: Number(m[1]) };
    }
    return null;
  };

  function serveStatic(req, res, path) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'method' });
    let rel;
    try { rel = path === '/' ? 'index.html' : decodeURIComponent(path).replace(/^\/+/, ''); } catch { rel = ''; }
    const file = normalize(join(PUBLIC, rel));
    if (!rel || !file.startsWith(PUBLIC + sep) || relative(PUBLIC, file).split(sep).join('/') !== rel || !existsSync(file) || !statSync(file).isFile()) return send(req, res, 404, 'not found', 'text/plain');
    // Decided on the file that is really sent: a path that isn't written like it (%2F with dots, //, /. at the end) doesn't exist.
    if (!OPEN_FILES.has(rel)) needApproved(sessionUser(req));
    const type = TYPES[extname(file)] || 'application/octet-stream';
    // App files change with every deploy: always ask the server (the service worker keeps an offline copy).
    send(req, res, 200, readFileSync(file), type, { 'Cache-Control': 'no-cache' });
  }

  return async function handle(req, res) {
    try {
      let path;
      try { path = new URL(req.url, 'http://x').pathname; } catch { throw new HttpError(400, 'not-found'); }
      if (!path.startsWith('/api/')) return serveStatic(req, res, path);
      // The admin center (himbeersche/docs/agents/admin-api.md) comes before session and Origin: its token opens these paths and nothing else.
      const admin = adminApi && await adminApi.behandle({
        methode: req.method, pfad: path, kopf: req.headers.authorization, adresse: clientAddress(req, trustedProxies),
        lies: async (max) => {
          try { return await readJson(req, max); } catch (err) { throw err.status === 400 ? new HttpError(400, 'json') : err; }
        },
      });
      if (admin) return send(req, res, admin.status, admin.json, undefined, { 'Cache-Control': 'no-store', ...(admin.status === 413 && { Connection: 'close' }) });
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const route = findRoute(method, path);
      if (!route) throw new HttpError(404, 'not-found');
      // Writes only from Schwarzweiß's own pages: a form or script on another site can't act for a signed-in person.
      if (method !== 'GET' && req.headers.origin !== origin) throw new HttpError(403, 'origin');
      const check = () => {
        const who = sessionUser(req);
        if (!openRoutes.has(route.key) && !(who && waitingRoutes.has(route.key))) needApproved(who);
        return who;
      };
      let user = check();
      let body = null;
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        body = await readJson(req);
        user = check(); // again: a body can take minutes, and the person may have been refused meanwhile
      }
      const out = await all[route.key]({ req, res, body, id: route.id, user, now: now(), address: clientAddress(req, trustedProxies) });
      if (out !== REPLIED) send(req, res, 200, out ?? { ok: true }, undefined, { 'Cache-Control': 'no-store' });
    } catch (err) {
      if (err instanceof HttpError) {
        return send(req, res, err.status, { error: err.message }, undefined, { 'Cache-Control': 'no-store', ...(err.headers || {}) });
      }
      console.error(err);
      send(req, res, 500, { error: 'server' });
    }
  };
}

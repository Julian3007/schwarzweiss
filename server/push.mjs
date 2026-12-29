// Web Push without a package (from Zahlma and Informer): payload encryption (RFC 8291, aes128gcm) and VAPID sign-in to the
// push service (RFC 8292, ES256), both with node:crypto. Phones hand us an endpoint URL; we only
// accept the big push services, so the server can't be made to call addresses in the home network.
import { HttpError } from './errors.mjs';
import { createECDH, createCipheriv, hkdfSync, randomBytes, createPrivateKey, sign, generateKeyPairSync } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_IDLE_MS, SESSION_MAX_MS } from './accounts.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export function allowedEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

export function generateVapidKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = publicKey.export({ format: 'jwk' });
  return {
    publicKey: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')])),
    privateKey: jwk.d,
  };
}

// One record, as every browser expects: salt | rs | idlen | server key | ciphertext+tag.
export function encrypt(payload, p256dh, auth) {
  const uaPublic = Buffer.from(p256dh, 'base64url');
  const authSecret = Buffer.from(auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

export function vapidHeader(endpoint, keys, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const part = (o) => b64u(JSON.stringify(o));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const key = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
  const sig = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** The key pair that signs in to the push services: made once, in a file of its own. Lost: everybody switches notifications on again. */
export function pushKeys(dir) {
  const file = join(dir, 'push.key');
  let text = null;
  try { text = readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (text !== null) {
    const keys = validKeys(text);
    if (keys) return keys;
    console.error('push: push.key is damaged, making a new one; devices switch notifications on again');
  }
  const keys = generateVapidKeys();
  // Whole or not at all: a half-written file must not stay behind.
  writeFileSync(`${file}.new`, JSON.stringify(keys), { mode: 0o600 });
  renameSync(`${file}.new`, file);
  return keys;
}
/** The pair from the file, or null if it is damaged. Says nothing about why: the error could quote the key. */
function validKeys(text) {
  try {
    const { publicKey, privateKey } = JSON.parse(text);
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    return b64u(ecdh.getPublicKey()) === publicKey ? { publicKey, privateKey } : null;
  } catch { return null; }
}
const onCurve = (p256dh) => { try { const e = createECDH('prime256v1'); e.generateKeys(); e.computeSecret(Buffer.from(p256dh, 'base64url')); return true; } catch { return false; } };
const PHONES_MAX = 10;

/** A subscription belongs to the session that made it and goes with it: signing out, a block, a new password, 30 days away. */
export function saveSubscription(db, sessionHash, sub, now = Date.now()) {
  const [endpoint, p256dh, auth] = [sub?.endpoint, sub?.keys?.p256dh, sub?.keys?.auth].map((x) => (typeof x === 'string' ? x : ''));
  if (!allowedEndpoint(endpoint) || endpoint.length > 1000) throw new HttpError(400, 'push');
  if (Buffer.from(p256dh, 'base64url').length !== 65 || p256dh.length > 100 || Buffer.from(auth, 'base64url').length !== 16 || auth.length > 30 || !onCurve(p256dh)) throw new HttpError(400, 'push');
  // One per session, and one session per phone.
  db.prepare('delete from push_subs where session = ? or endpoint = ?').run(sessionHash, endpoint);
  db.prepare('insert into push_subs (session, endpoint, p256dh, auth, created_at) values (?, ?, ?, ?, ?)').run(sessionHash, endpoint, p256dh, auth, now);
  // The newest ones of a person stay.
  db.prepare(`delete from push_subs where session in (select p.session from push_subs p join sessions s on s.token_hash = p.session
    where s.user_id = (select user_id from sessions where token_hash = ?) order by p.created_at desc, p.rowid desc limit -1 offset ${PHONES_MAX})`).run(sessionHash);
}
const phonesOf = (db, userId, now) => db.prepare(`select p.* from push_subs p join sessions s on s.token_hash = p.session join users u on u.id = s.user_id
  where s.user_id = ? and u.access = 'approved' and s.last_seen > ? and s.created_at > ?`).all(userId, now - SESSION_IDLE_MS, now - SESSION_MAX_MS);

// What a message says: the kind of game and who plays, never a word, a guess or a chat message. It is encrypted for the phone.
export const MODE = { de: { last: 'Letztes Wort', points: 'Punktejagd', race: 'Wettrennen' }, en: { last: 'Last word', points: 'Points', race: 'Race' }, es: { last: 'Última palabra', points: 'Puntos', race: 'Carrera' } };
export const TEXTS = {
  de: { turn: 'Du bist dran', ready: 'Alle sind bereit, du kannst starten', race: 'Das Rennen läuft', over: 'Das Spiel ist zu Ende', test: 'Test: Benachrichtigungen kommen an.', with: 'mit', computer: 'Computer' },
  en: { turn: "It's your turn", ready: 'Everybody is ready, you can start', race: 'The race is on', over: 'The game is over', test: 'Test: notifications arrive.', with: 'with', computer: 'Computer' },
  es: { turn: 'Te toca', ready: 'Todos están listos, puedes empezar', race: 'La carrera ha empezado', over: 'La partida ha terminado', test: 'Prueba: las notificaciones llegan.', with: 'con', computer: 'Ordenador' },
};

/** Sends one message to every phone of a person. Subscriptions that are gone are removed. Returns how many took it. */
export function createPusher({ db, keys, subject, fetch: post = fetch, now = Date.now }) {
  return async function push(userId, message) {
    const sent = await Promise.all(phonesOf(db, userId, now()).map(async (s) => {
      try {
        const res = await post(s.endpoint, {
          method: 'POST', redirect: 'error',
          headers: { Authorization: vapidHeader(s.endpoint, keys, subject, now()), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' },
          body: encrypt(JSON.stringify({ title: 'Schwarzweiß', ...message }), s.p256dh, s.auth),
          signal: AbortSignal.timeout(10000),
        });
        await res.body?.cancel(); // nobody reads it; this frees the connection
        if (res.status === 404 || res.status === 410) db.prepare('delete from push_subs where endpoint = ?').run(s.endpoint);
        else if (!res.ok) console.log(`push: refused with ${res.status}`);
        return res.ok;
      } catch (err) { console.log(`push: not sent (${err.name})`); return false; }
    }));
    return sent.filter(Boolean).length;
  };
}

/**
 * Tells people that a game waits for them, unless they see it themselves: after a change it waits a moment, and says nothing if the
 * person has looked at the game since (looked()) or it no longer waits. Every occasion is told once, and its moment starts when it
 * arises: guesses and chat of the others don't put it off.
 * occasion(userId, gameId): from games.mjs, { kind, key, mode, names: [{ name, bot }] } or null.
 * later(fn): runs it after that moment, returns how to call it off.
 */
export function createNotifier({ db, push, occasion, later = (fn) => { const timer = setTimeout(fn, 20000); timer.unref(); return () => clearTimeout(timer); }, now = Date.now }) {
  const told = new Map(); // "user game" → the occasion this person knows about
  const waiting = new Map(); // "user game" → { key, stop }: the pending look
  const know = (id, key) => { told.delete(id); told.set(id, key); if (told.size > 5000) told.delete(told.keys().next().value); };
  async function tell(userId, gameId) {
    const id = `${userId} ${gameId}`;
    const o = occasion(userId, gameId);
    if (!o || told.get(id) === o.key) return;
    know(id, o.key);
    const lang = db.prepare('select lang from users where id = ?').get(userId)?.lang;
    const l = TEXTS[lang] ? lang : 'de';
    await push(userId, { body: `${TEXTS[l][o.kind]}: ${MODE[l][o.mode]}${o.names.length ? ` ${TEXTS[l].with} ${o.names.map((n) => (n.bot ? n.name.replace('Computer', TEXTS[l].computer) : n.name)).join(', ')}` : ''}`, url: `#/game/${gameId}`, tag: `game-${gameId}` });
  }
  return {
    changed(userIds, gameId) {
      for (const userId of userIds) {
        const id = `${userId} ${gameId}`;
        if (!phonesOf(db, userId, now()).length) continue;
        const key = occasion(userId, gameId)?.key;
        if (key && waiting.get(id)?.key === key) continue;
        waiting.get(id)?.stop();
        waiting.delete(id);
        if (!key || told.get(id) === key) continue;
        waiting.set(id, { key, stop: later(() => { waiting.delete(id); return tell(userId, gameId).catch((err) => console.error(`push: not told (${err.name})`)); }) });
      }
    },
    /** After a restart: games that were over before are no news. */
    wake() {
      for (const r of db.prepare("select distinct p.user_id, p.game_id from push_subs b join sessions s on s.token_hash = b.session join players p on p.user_id = s.user_id join games g on g.id = p.game_id where g.status = 'done'").all()) know(`${r.user_id} ${r.game_id}`, 'over');
    },
    looked(userId, gameId) { const o = occasion(userId, gameId); if (o) know(`${userId} ${gameId}`, o.key); },
  };
}

/** sessionHash(req): the hash of the own session, from auth-routes.mjs. */
export function pushRoutes({ db, publicKey, push, sessionHash }) {
  const tests = new Map(); // user → times of test messages in the last hour
  return {
    'GET /api/push': ({ req }) => ({ key: publicKey, on: !!db.prepare('select 1 from push_subs where session = ?').get(sessionHash(req)) }),
    'POST /api/push': ({ req, body, now }) => saveSubscription(db, sessionHash(req), body.subscription, now),
    'POST /api/push/off': ({ req }) => { db.prepare('delete from push_subs where session = ?').run(sessionHash(req)); },
    'POST /api/push/test': async ({ user, now }) => {
      const recent = (tests.get(user.id) || []).filter((t) => now - t < 3600000);
      if (recent.length >= 3) throw new HttpError(429, 'push-tests');
      tests.set(user.id, [...recent, now]);
      return { sent: await push(user.id, { body: TEXTS[TEXTS[user.lang] ? user.lang : 'de'].test, url: '#/account', tag: 'test' }) };
    },
  };
}

// People and sessions (from Informer, without its KI budget and old guest links). A session is a random token in a cookie; only its
// sha256 is stored. Access: waiting, approved, refused or blocked; app.mjs lets only approved people at anything but the waiting page.
// Sessions end on the server after 30 days idle and 180 days at most, and on sign-out.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { berlin } from './time.mjs';
import { checkAddress } from './mailer.mjs';
import { vergissAdresse } from './einladung.mjs';

export const SESSION_IDLE_MS = 30 * 86400000;
export const SESSION_MAX_MS = 180 * 86400000;
const TOUCH_MS = 3600000; // last_seen is written at most once an hour
export const LANGS = ['de', 'en', 'es'];
/** Open requests at most; without a request an account goes after a day, unanswered after 30 days, refused after 90. */
export const REQUESTS_MAX = 50;
const DAY = 86400000;
/** How long a proven code is enough for name and password, from the moment it was sent. */
export const PROVEN_MS = 30 * 60000;

export const tokenHash = (token) => createHash('sha256').update(String(token)).digest('hex');

/** Text from outside on one line: no control or format characters; null when it is too long. */
export const oneLine = (x, max) => {
  const s = typeof x === 'string' ? x.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
  return [...s].length > max ? null : s;
};

export const publicUser = (row) => row && { id: row.id, name: row.name, lang: row.lang, access: row.access, ...(row.access === 'waiting' && { requested: row.requested_at !== null }) };
export const openRequests = (db) => db.prepare("select count(*) n from users where access = 'waiting' and requested_at is not null").get().n;

export function startSession(db, userId, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('insert into sessions (token_hash, user_id, created_at, last_seen) values (?, ?, ?, ?)').run(tokenHash(token), userId, now, now);
  return token;
}
const live = (s, now) => s && now - s.last_seen <= SESSION_IDLE_MS && now - s.created_at <= SESSION_MAX_MS;

/** The person behind a session token, or null when there is none or it has expired. */
export function findSession(db, token, now = Date.now()) {
  const user = peekSession(db, token, now);
  if (user) db.prepare('update sessions set last_seen = ? where token_hash = ? and last_seen < ?').run(now, tokenHash(token), now - TOUCH_MS);
  return user;
}
/** The same without a trace: an open page alone keeps no session alive. */
export function peekSession(db, token, now = Date.now()) {
  const s = token && db.prepare('select * from sessions where token_hash = ?').get(tokenHash(token));
  return live(s, now) ? publicUser(rowOf(db, s.user_id)) : null;
}

export function endSession(db, token) {
  if (token) db.prepare('delete from sessions where token_hash = ?').run(tokenHash(token));
}

export function sweepAccounts(db, now = Date.now()) {
  db.prepare('delete from sessions where last_seen < ? or created_at < ?').run(now - SESSION_IDLE_MS, now - SESSION_MAX_MS);
  // None of these was ever in a game: waiting people get in nowhere, and only waiting ones are refused.
  db.prepare("delete from users where access = 'waiting' and requested_at is null and created_at < ?").run(now - DAY);
  db.prepare("delete from users where access = 'waiting' and requested_at < ?").run(now - 30 * DAY);
  // Blocked accounts stay until an admin deletes them: a Nextcloud group is an approval in advance, so without the row the person would be in again.
  db.prepare("delete from users where access = 'refused' and decided_at < ?").run(now - 90 * DAY);
  db.prepare('delete from mail_codes where at < ?').run(now - PROVEN_MS);
  db.prepare('delete from mail_counts where at < ?').run(now - DAY);
  db.prepare('delete from devices where last_seen < ?').run(now - SESSION_MAX_MS);
  const oldest = berlin(now - 89 * DAY).day;
  db.prepare('delete from active_days where day < ?').run(oldest);
  db.prepare("delete from use_counts where day != '' and day < ?").run(oldest);
}

/** Ends everything that reaches this person: sessions, remembered browsers. */
export function endAllSessions(db, userId) {
  for (const table of ['sessions', 'devices']) db.prepare(`delete from ${table} where user_id = ?`).run(userId);
}

/** An address as a keyed hash. */
export const identityHash = (db, kind, id) => createHmac('sha256', db.identityKey).update(`${kind}\n${id}`).digest('hex');

/** The account goes, with its chat messages. leaveGames(userId) comes first, so that nobody waits for this person; the others keep their
 *  games with the guesses, without the name. What stays besides: the mails sent to the address in the last day (a hash, for the limits) and the backups (in the app 14 days, before a deploy 30, off site a little over six months). */
export function deleteUser(db, userId, leaveGames, now = Date.now()) {
  leaveGames(userId);
  const email = rowOf(db, userId)?.email;
  if (email) vergissAdresse(db, email, now); // open invitations end, none keeps the address
  db.prepare('delete from chat where player in (select id from players where user_id = ?)').run(userId);
  db.prepare('delete from users where id = ?').run(userId);
}

export const approve = (db, userId, now = Date.now()) => db.prepare("update users set access = 'approved', decided_at = ? where id = ? and access != 'approved'").run(now, userId).changes > 0;

/** An approved person did something today: one row per person and day, the date only. */
export const markActive = (db, userId, now = Date.now()) => db.prepare('insert or ignore into active_days values (?, ?)').run(userId, berlin(now).day);

// People with an e-mail address, which they have just proven with a code (mail-signin.mjs). Never joined with a Nextcloud
// account. The name stays empty until the request.
export const userForMail = (db, email) => publicUser(rowForMail(db, email));
export function newMailUser(db, email, lang, now = Date.now(), { name = '', password = null, approved = false } = {}) {
  db.prepare('insert into users (email, name, lang, created_at, password, access, decided_at) values (?, ?, ?, ?, ?, ?, ?)')
    .run(email, name, LANGS.includes(lang) ? lang : 'de', now, password, approved ? 'approved' : 'waiting', approved ? now : null);
  return userForMail(db, email);
}

/** For signing in: the row behind an address (password: the stored hash or null), or undefined. */
export const rowForMail = (db, email) => db.prepare('select * from users where email = ?').get(email);
export const rowOf = (db, userId) => db.prepare('select * from users where id = ?').get(userId);
/** A new password ends every session and known browser, except the session with the hash `keep` (changed while signed in). */
export function setPassword(db, userId, hash, keep = '') {
  db.prepare('update users set password = ? where id = ?').run(hash, userId);
  db.prepare('delete from sessions where user_id = ? and token_hash != ?').run(userId, keep);
  if (!keep) db.prepare('delete from devices where user_id = ?').run(userId);
}

/** Admin? An entry with @ only matches an address proven with a code, any other only a Nextcloud id; never a name. */
export function createIsAdmin(db, admins = []) {
  const mails = new Set(admins.map(checkAddress).filter(Boolean));
  const ids = new Set(admins.filter((a) => !a.includes('@')).map((id) => id.toLowerCase()));
  return (userId) => {
    const row = rowOf(db, userId);
    return !!row && (row.email ? mails.has(row.email) : !!row.nc_user && ids.has(row.nc_user.toLowerCase()));
  };
}

/** The id outside, for the admin center: random and never given out twice. Made when it is first needed. */
export function apiId(db, userId) {
  const row = rowOf(db, userId);
  if (!row || row.api_id) return row?.api_id ?? null;
  const taken = db.prepare('select 1 from users where api_id = ?1 union all select 1 from api_id_gone where api_id = ?1');
  let id; do id = randomBytes(12).toString('hex'); while (taken.get(id));
  db.prepare('update users set api_id = ? where id = ?').run(id, userId);
  return id;
}

// Known browsers: the token only proves that someone was signed in here with this address before. It signs nobody in.
export function rememberDevice(db, userId, old = '', now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  if (old) db.prepare('delete from devices where token_hash = ?').run(tokenHash(old));
  db.prepare('insert into devices values (?, ?, ?)').run(tokenHash(token), userId, now);
  db.prepare('delete from devices where user_id = ? and token_hash not in (select token_hash from devices where user_id = ? order by last_seen desc, rowid desc limit 10)').run(userId, userId);
  return token;
}
export const knowsDevice = (db, token, email, now = Date.now()) => !!token
  && !!db.prepare('select 1 from devices d join users u on u.id = d.user_id where d.token_hash = ? and u.email = ? and d.last_seen > ?').get(tokenHash(token), email, now - SESSION_MAX_MS);

/** The person for a Nextcloud user: the linked one, or a new one. Linked by Nextcloud id, never by name or email.
 *  Only members of the group get here, and an admin chose them: that is the approval. Whoever was refused or blocked stays so. */
export function userForNextcloud(db, nc, now = Date.now()) {
  const get = () => db.prepare('select * from users where nc_user = ?').get(nc.id);
  const linked = get();
  if (linked?.access === 'waiting') approve(db, linked.id, now);
  if (!linked) {
    db.prepare("insert into users (nc_user, name, lang, created_at, access, decided_at) values (?, ?, ?, ?, 'approved', ?)")
      .run(nc.id, oneLine(nc.name, 60) || nc.id.slice(0, 60), LANGS.includes(nc.lang) ? nc.lang : 'de', now, now);
  }
  return { user: publicUser(get()), isNew: !linked };
}

export function setLang(db, userId, lang) {
  if (!LANGS.includes(lang)) return false;
  db.prepare('update users set lang = ? where id = ?').run(lang, userId);
  return true;
}

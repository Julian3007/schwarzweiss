// SQLite through node:sqlite. Numbered migrations: never edit one that has been deployed, add a new one.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ADMIN_API_SQL } from './admin-api.mjs';
import { EINLADUNG_SQL } from './einladung.mjs';

const MIGRATIONS = [`
  create table users (id integer primary key autoincrement, name text not null, lang text not null default 'de', created_at integer not null);
  create table sessions (token_hash text primary key, user_id integer not null references users(id) on delete cascade, created_at integer not null, last_seen integer not null);
  create table games (
    id integer primary key autoincrement, code text not null unique, mode text not null, length integer not null, max_players integer not null,
    open integer not null, lang text not null, status text not null default 'lobby', host integer, turn integer, turn_since integer,
    word text, winners text not null default '[]', next_id integer, created_at integer not null, updated_at integer not null);
  create index games_status on games(status, open);
  -- user_id becomes null when an account is deleted: the others can still finish and read their game.
  create table players (
    id integer primary key autoincrement, game_id integer not null references games(id) on delete cascade,
    user_id integer references users(id) on delete set null, seat integer not null, word text,
    found integer not null default 0, gone integer not null default 0, score integer not null default 0, unique (game_id, user_id));
  create index players_user on players(user_id);
  create table guesses (
    id integer primary key autoincrement, game_id integer not null references games(id) on delete cascade,
    by_player integer not null, target integer, word text not null, black integer not null, white integer not null, at integer not null);
  create index guesses_game on guesses(game_id);
  create table chat (
    id integer primary key autoincrement, game_id integer not null references games(id) on delete cascade,
    player integer not null, text text not null, at integer not null);
  create index chat_game on chat(game_id);
`, `
  -- After the end: this player found the last word too, or asked to see it.
  alter table players add column knows integer not null default 0;
`, `
  -- The shared sign-in (himbeersche/docs/agents/sign-in.md). Who is here already came from the local demo.
  alter table users add column access text not null default 'waiting' check (access in ('waiting', 'approved', 'refused', 'blocked'));
  alter table users add column nc_user text;           -- the Nextcloud user id, or demo:<name>
  alter table users add column email text;             -- proven with a code
  alter table users add column password text;          -- scrypt with salt and parameters (passwort.mjs)
  alter table users add column message text not null default '';
  alter table users add column requested_at integer;   -- null: proved an address, asked nothing yet
  alter table users add column decided_at integer;
  alter table users add column notice text;            -- the mail to the admin: ok, failed, daily, off
  alter table users add column api_id text;            -- the id outside (admin center): random, never the row's
  update users set access = 'approved', nc_user = 'demo:' || name;
  create unique index users_nc on users(nc_user);
  create unique index users_email on users(email);
  create unique index users_api_id on users(api_id);
  create index users_access on users(access);
  create index sessions_user on sessions(user_id);
  create table api_id_gone (api_id text primary key);  -- ids of deleted accounts, so that none comes back
  create trigger users_api_id_gone after delete on users when old.api_id is not null begin insert or ignore into api_id_gone values (old.api_id); end;
  create table mail_codes (
    browser text primary key,       -- sha256 of the token in the browser's cookie
    seal text not null,             -- hmac(token, address + code): the database alone can't be searched for the code
    at integer not null, tries integer not null default 0,
    proven integer);                -- the code was right (time); seal is then hmac(token, 'proven' + address)
  create table mail_counts (id integer primary key, kind text not null, who text not null, at integer not null); -- who: keyed hash of the address or ''
  create index mail_counts_kind on mail_counts(kind, who, at);
  create table devices (token_hash text primary key, user_id integer not null references users(id) on delete cascade, last_seen integer not null);
  create index devices_user on devices(user_id);
  create table active_days (user_id integer not null references users(id) on delete cascade, day text not null, primary key (user_id, day));
  create index active_days_day on active_days(day);
  create table use_counts (day text not null, key text not null, n integer not null, primary key (day, key)); -- day '': since the start
  ${ADMIN_API_SQL}
  ${EINLADUNG_SQL}
`, `
  -- A computer player: its level (computer.mjs). user_id is null, as for a deleted account.
  alter table players add column bot text check (bot in ('easy', 'medium', 'hard'));
`, `
  -- Notifications: one phone per session, gone with it.
  create table push_subs (session text primary key references sessions(token_hash) on delete cascade, endpoint text not null unique, p256dh text not null, auth text not null, created_at integer not null);
`];

/** The key for hashes of addresses: in a file of its own beside the database, so that a copy of the database can't be searched for them. */
function identityKey(file) {
  if (file === ':memory:') return randomBytes(32);
  const path = join(dirname(file), 'identity.key');
  try {
    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'hex');
    if (key.length === 32) return key;
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const key = randomBytes(32);
  writeFileSync(path, key.toString('hex'), { mode: 0o600 });
  return key;
}

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.identityKey = identityKey(file);
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;');
  for (let v = db.prepare('pragma user_version').get().user_version; v < MIGRATIONS.length; v++) {
    db.exec(`begin; ${MIGRATIONS[v]}; pragma user_version = ${v + 1}; commit;`);
  }
  return db;
}

/** All or nothing. Everything inside is synchronous, so no other request gets in between. */
export function transaction(db, fn) {
  db.exec('begin immediate');
  try { const out = fn(); db.exec('commit'); return out; } catch (err) { db.exec('rollback'); throw err; }
}

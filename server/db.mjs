// SQLite through node:sqlite. Numbered migrations: never edit one that has been deployed, add a new one.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
`];

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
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

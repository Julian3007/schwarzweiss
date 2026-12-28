// GET /api/stats for the usage dashboard (himbeersche/docs/agents/app-stats.md). Only with STATS_TOKEN, else 404.
// Sums for the whole app; people only under `people`, and there only name, last day and number of days.
// Never ids, IPs, titles or texts. The token is never logged.
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { createLoginLimit } from './login-limit.mjs';
import { networkOf } from './proxy.mjs';
import { berlin } from './time.mjs';

export const TOKEN_MIN = 32;
const DAYS = 90;
const PEOPLE_MAX = 200;
const BYTES_MAX = 50000;
const DAY = 86400000;
const hash = (x) => createHash('sha256').update(String(x)).digest();
// What shows use. Counted when it happens (use_counts: a day in Berlin, '' for all time), because games are deleted later.
export const EVENTS = ['games_started', 'games_finished', 'guesses_made'];
export function countUse(db, key, now) {
  for (const day of ['', berlin(now).day]) db.prepare('insert into use_counts (day, key, n) values (?, ?, 1) on conflict (day, key) do update set n = n + 1').run(day, key);
}

/** token: STATS_TOKEN (shorter than 32 characters counts as none). commit: what runs, or null. */
export function statsRoute({ db, token = '', commit = null, startedAt = Date.now(), now = Date.now }) {
  const want = token.length >= TOKEN_MIN && hash(token);
  // Only wrong tries count, per network and without a total: strangers can never lock the right token out.
  const wrong = createLoginLimit({ perAddress: 10, total: Infinity, now });
  let cache = null;

  function allowed(header, address) {
    if (!want) return false;
    const network = networkOf(address);
    const given = String(header || '').match(/^Bearer (\S{1,512})$/)?.[1];
    if (given && timingSafeEqual(hash(given), want)) return true;
    if (!wrong.blocked({ address: network })) wrong.fail({ address: network });
    return false;
  }

  function compute() {
    const t = now();
    const daysAgo = (n) => berlin(t - n * DAY).day;
    const list = Array.from({ length: DAYS }, (_, i) => daysAgo(DAYS - 1 - i));
    // Before the first recorded day the app knows nothing: those days are left out instead of shown as 0.
    const first = db.prepare('select min(day) d from active_days').get().d;
    const activeOn = Object.fromEntries(db.prepare('select day, count(*) n from active_days group by day').all().map((r) => [r.day, r.n]));
    const perDay = {};
    const totals = {};
    for (const key of EVENTS) totals[key] = 0;
    for (const r of db.prepare('select * from use_counts').all()) if (r.day) (perDay[r.day] ||= {})[r.key] = r.n; else totals[r.key] = r.n;
    const active = (n) => (first ? db.prepare('select count(distinct user_id) n from active_days where day >= ?').get(daysAgo(n - 1)).n : null);
    const accounts = db.prepare(`select count(*) filter (where access = 'approved') total, count(*) filter (where access = 'waiting' and requested_at is not null) waiting,
      count(*) filter (where access = 'approved' and created_at >= ?) recent from users`).get(t - 30 * DAY);
    const known30 = !!first && first <= daysAgo(29);
    const people = db.prepare(`select l.id, l.name, l.email, a.last, a.days
      from users l left join (select user_id, max(day) last, count(*) filter (where day >= ?) days from active_days group by user_id) a on a.user_id = l.id
      where l.access = 'approved' order by a.last is null, a.last desc, l.name limit ?`).all(daysAgo(29), PEOPLE_MAX).map((r) => ({
      name: (r.name.trim() || r.email || '').slice(0, 60) || null,
      last_active: r.last ?? null,
      active_days_30d: r.days || (known30 ? 0 : null),
    }));
    const body = {
      version: 1, app: 'schwarzweiss', commit, started_at: new Date(startedAt).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      accounts: { total: accounts.total, waiting: accounts.waiting, new_30d: accounts.recent, active_1d: active(1), active_7d: active(7), active_30d: active(30) },
      days: first ? list.filter((d) => d >= first).map((date) => ({ date, active: activeOn[date] || 0, events: Object.fromEntries(EVENTS.map((k) => [k, perDay[date]?.[k] || 0])) })) : [],
      totals,
      people,
      storage_bytes: db.prepare('select page_count * page_size s from pragma_page_count(), pragma_page_size()').get().s,
    };
    // Long names can be too much: then the people who were away longest are left out.
    while (people.length && Buffer.byteLength(JSON.stringify(body)) >= BYTES_MAX) people.pop();
    return body;
  }

  return ({ req, address }) => {
    if (req.method !== 'GET' || !allowed(req.headers.authorization, address)) throw new HttpError(404, 'not-found');
    // Kept for a minute; an account that is deleted, refused, approved or renamed changes the key.
    const key = db.prepare("select group_concat(id || ':' || name) k from (select id, name from users where access = 'approved' order by id)").get().k;
    if (!cache || cache.key !== key || now() - cache.at >= 60000) cache = { key, at: now(), body: compute() };
    return cache.body;
  };
}

// Closed to the outside: an admin approves every new person (himbeersche/docs/agents/sign-in.md). Whoever proved an address
// sends a name and a short message once; then exactly one mail goes to REGISTRATION_NOTIFY_TO. Refusing (who waits) and blocking (who
// is approved) end all sessions. An admin decides in the admin center (admin-api.mjs, over createAdminAccounts()). At most 10 single mails in 24 hours, the rest in one daily summary. If sending
// fails, the request stands and the admin center learns it (owner_mail). The Nextcloud group and a personal invitation are an approval in advance.
import { HttpError } from './errors.mjs';
import { apiId, createIsAdmin, deleteUser, endAllSessions, oneLine, openRequests, rowForMail, REQUESTS_MAX } from './accounts.mjs';
import { nimmZurueck } from './einladung.mjs';
import { checkAddress } from './mailer.mjs';
import { noticeMail, dailyMail, approvedMail } from './mail-texts.mjs';

export const NOTICES_PER_DAY = 10;
const DAY = 86400000;

/** send({ to, subject, text }) or null (no SMTP). notifyTo: REGISTRATION_NOTIFY_TO or ''. leaveGames(userId): before an account is deleted. */
export function createAccess({ db, origin, send = null, notifyTo = '', leaveGames = () => {}, now = Date.now, log = console.log }) {
  const mailOn = !!(send && notifyTo);
  const row = (id) => db.prepare('select * from users where id = ?').get(id);
  const setNotice = (id, state) => db.prepare('update users set notice = ? where id = ?').run(state, id);
  const noticesToday = (kind) => db.prepare('select count(*) n from mail_counts where kind = ? and at > ?').get(kind, now() - DAY).n;
  const countNotice = (kind) => db.prepare("insert into mail_counts (kind, who, at) values (?, '', ?)").run(kind, now());
  const why = (err) => `${err?.step || 'unknown'}${err?.code ? ` ${err.code}` : ''}`;

  async function notify(id) {
    if (!mailOn) return setNotice(id, 'off');
    if (noticesToday('notice') >= NOTICES_PER_DAY) return setNotice(id, 'daily');
    countNotice('notice');
    try { await send({ to: notifyTo, ...noticeMail(row(id), openRequests(db)) }); setNotice(id, 'ok'); } catch (err) {
      setNotice(id, 'failed');
      log(`access: notice not sent (${why(err)})`);
    }
  }

  async function request(user, body) {
    const name = oneLine(body?.name, 60);
    const message = oneLine(body?.message, 500);
    if (!name) throw new HttpError(400, 'missing');
    if (message === null) throw new HttpError(400, 'too-long');
    if (openRequests(db) >= REQUESTS_MAX) throw new HttpError(503, 'requests-full');
    // Only the first request counts, also when two arrive at once.
    const { changes } = db.prepare("update users set name = ?, message = ?, requested_at = ? where id = ? and access = 'waiting' and requested_at is null").run(name, message, now(), user.id);
    if (!changes) return;
    log('access: new request');
    await notify(user.id);
  }

  /** approved from waiting, refused or blocked (that is unblocking: no mail); refused from waiting; blocked from approved.
   *  Everything is changed before the first await; admin-api.mjs relies on it. */
  async function decide(id, access) {
    if (!['approved', 'refused', 'blocked'].includes(access)) throw new HttpError(400, 'missing');
    const r = row(id);
    if (!r) throw new HttpError(404, 'not-found');
    if (r.access === access) return {};
    if ((access === 'refused' && r.access !== 'waiting') || (access === 'blocked' && r.access !== 'approved')) throw new HttpError(400, 'not-from-status');
    db.prepare('update users set access = ?, decided_at = ? where id = ?').run(access, now(), id);
    log(`access: ${r.access === 'blocked' ? 'unblocked' : access}`);
    if (access !== 'approved') { endAllSessions(db, id); nimmZurueck(db, r.email, now()); return {}; }
    if (r.access === 'blocked') { endAllSessions(db, id); return {}; } // no session from before wakes up again
    if (!r.email || !send) return { mail: 'off' };
    try { await send({ to: r.email, ...approvedMail(origin, r.lang) }); return { mail: 'sent' }; } catch (err) {
      log(`access: approval mail not sent (${why(err)})`);
      return { mail: 'failed' };
    }
  }

  return {
    request,
    decide,
    routes: {
      'POST /api/access/request': ({ user, body }) => request(user, body),
      'POST /api/account/delete': ({ user }) => { deleteUser(db, user.id, leaveGames, now()); log('access: account deleted'); },
    },
    /** Hourly: what came after the 10 single mails, in one summary, at most one in 24 hours. */
    async sendDaily() {
      if (!mailOn || noticesToday('notice-daily')) return;
      const rows = db.prepare("select * from users where notice = 'daily' and access = 'waiting'").all();
      if (!rows.length) return;
      countNotice('notice-daily');
      let state = 'ok';
      try { await send({ to: notifyTo, ...dailyMail(rows, openRequests(db)) }); } catch (err) { state = 'failed'; log(`access: summary not sent (${why(err)})`); }
      for (const r of rows) setNotice(r.id, state);
    },
  };
}

/** What became of the mail about a request, in the words of admin-api.md. None yet after two minutes: cut off by a restart. 'daily'
 *  waits for the summary: nothing to say. */
const ownerMail = (r, now) => ({ ok: 'sent', failed: 'failed', off: 'off' })[r.notice ?? (r.requested_at < now - 120000 ? 'failed' : '')];

/** The accounts for admin-api.mjs, over the functions above. Outside only api_id, never the row's id. Listed is everyone
 *  except who waits without a request. */
export function createAdminAccounts({ db, access, isAdmin, leaveGames = () => {}, now = Date.now }) {
  const SQL = `select l.*, (select max(day) from active_days a where a.user_id = l.id) last from users l where not (l.access = 'waiting' and l.requested_at is null)`;
  const show = (r) => ({
    id: apiId(db, r.id), name: r.name, email: r.email, sign_in: r.email ? ['password'] : ['nextcloud'],
    status: r.access, admin: isAdmin(r.id), message: r.message, requested_at: r.requested_at, last_active: r.last ?? null,
    ...(r.access === 'waiting' && ownerMail(r, now()) && { owner_mail: ownerMail(r, now()) }),
  });
  const find = (id) => db.prepare(`${SQL} and l.api_id = ?`).get(id);
  const idOf = (id) => { const r = find(id); if (!r) throw new HttpError(404, 'not-found'); return r.id; };
  return {
    liste: () => db.prepare(`${SQL} order by l.requested_at desc, l.id`).all().map(show),
    hole: (id) => { const r = find(id); return r ? show(r) : null; },
    approve: (id) => access.decide(idOf(id), 'approved'),
    refuse: (id) => access.decide(idOf(id), 'refused'),
    block: (id) => access.decide(idOf(id), 'blocked'),
    unblock: (id) => access.decide(idOf(id), 'approved'),
    setRights: () => {},
    remove: (id) => deleteUser(db, idOf(id), leaveGames, now()),
  };
}

/** For einladung.mjs: what an address is now. 'admin' also for one from SCHWARZWEISS_ADMINS without an account: an invitation never makes an admin. */
export function createStateOf(db, admins = []) {
  const mails = new Set(admins.map(checkAddress).filter(Boolean));
  const isAdmin = createIsAdmin(db, admins);
  return (email) => { const r = rowForMail(db, email); return mails.has(email) || (r && isAdmin(r.id)) ? 'admin' : r?.access ?? null; };
}

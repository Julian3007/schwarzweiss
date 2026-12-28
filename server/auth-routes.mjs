// The routes for signing in and out, and the session lookup app.mjs uses on every request.
import { randomBytes } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { SECURITY, REPLIED } from './app.mjs';
import { startSession, findSession, peekSession, endSession, userForNextcloud, setLang, approve, markActive, rowOf, tokenHash, createIsAdmin, PROVEN_MS, SESSION_MAX_MS } from './accounts.mjs';
import { createNextcloud, NextcloudError } from './nextcloud.mjs';
import { createLoginLimit } from './login-limit.mjs';
import { networkOf } from './proxy.mjs';
import { berlin } from './time.mjs';

/** Codes Nextcloud may refuse for the whole app. It blocks an address after more than 10 in 30 minutes, and all apps on the Pi probably
 *  count as one address there (himbeersche/docs/agents/sign-in.md): so a stranger can't block the Nextcloud sign-in of every app. */
export const NC_FAILED_MAX = 3;
const NC_WINDOW_MS = 30 * 60000;
const COOKIE = 'schwarzweiss';
const NC_STATE = 'schwarzweiss_nc';
const CODE = 'schwarzweiss_code';
const DEVICE = 'schwarzweiss_device';
const cookieValue = (req, name) => (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`))?.[1] || '';

/**
 * nextcloud: { url, clientId, clientSecret, group, fetch? } or null (sign-in off).
 * demo: from createDemo(), or null: a sign-in without password for the local demo; only on http://localhost or 127.0.0.1.
 * mail: from createMailSignIn(), or null (no SMTP: no e-mail sign-in). access: from createAccess(), or null (tests).
 * admins: Nextcloud ids (any case) or proven e-mail addresses who are approved at once.
 * Returns { routes, open, waiting, sessionUser } for createApp(), stillIn(req) for the event stream and sessionHash(req) for push.mjs.
 */
export function createAuth({ db, origin, nextcloud = null, mail = null, access = null, demo = null, admins = [], limit = {}, now = Date.now }) {
  const demoOn = !!demo && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const secure = origin.startsWith('https:') ? '; Secure' : '';
  const sessionCookie = (token) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_MS / 1000}${secure}`;
  const nc = nextcloud?.url && nextcloud.clientId && nextcloud.clientSecret
    ? createNextcloud({ ...nextcloud, redirectUrl: `${origin}/api/nextcloud/back` }) : null;
  // Every round trip counts (starts are cheap to send, so they are limited too); a success clears the address.
  const limiter = createLoginLimit({ perAddress: 20, total: 200, ...limit, now });
  const byNetwork = (f) => ({ address }) => f({ address: networkOf(address) });
  const tries = { blocked: byNetwork(limiter.blocked), fail: byNetwork(limiter.fail), succeed: byNetwork(limiter.succeed), retryAfterSeconds: limiter.retryAfterSeconds };
  const isAdmin = createIsAdmin(db, admins);
  let ncFailed = []; // when a code was sent that Nextcloud refused, or that is still on its way
  const ncPaused = () => { ncFailed = ncFailed.filter((x) => now() - x.at < NC_WINDOW_MS); return ncFailed.length >= NC_FAILED_MAX; };
  const guard = (address) => {
    if (tries.blocked({ address })) throw new HttpError(429, 'too-many', { 'Retry-After': String(tries.retryAfterSeconds) });
  };

  const mailCookie = (name, value, seconds) => `${name}=${value}; Path=/api/mail; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`;
  const noSession = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
  const needMail = () => { if (!mail) throw new HttpError(404, 'not-found'); };
  const activeOn = new Map(); // person → the day already written to active_days

  /** In: the old session of this browser ends, a new one starts. The access is read now, so a block that came while a password was hashed holds.
   *  checked: the password hash this sign-in rests on; if there is a new one meanwhile, the old password opens nothing. */
  const enter = (req, res, id, at, checked = null) => {
    if (checked !== null && rowOf(db, id)?.password !== checked) throw new HttpError(403, 'sign-in-wrong');
    endSession(db, cookieValue(req, COOKIE));
    const access = rowOf(db, id)?.access;
    if (access !== 'approved' && access !== 'waiting') { // no session, only the answer
      res.setHeader('Set-Cookie', [noSession, mailCookie(CODE, '', 0)]);
      return { access: 'refused' };
    }
    res.setHeader('Set-Cookie', [sessionCookie(startSession(db, id, at)), mailCookie(CODE, '', 0),
      mailCookie(DEVICE, mail.rememberDevice(id, cookieValue(req, DEVICE)), SESSION_MAX_MS / 1000)]);
    return { access };
  };
  /** The own session's hash: it stays when the password changes. */
  const keep = (req) => tokenHash(cookieValue(req, COOKIE));

  const routes = {
    // Address and password.
    'POST /api/mail/sign-in': async ({ req, res, body, address, now: at }) => {
      needMail();
      const { id, checked } = await mail.signIn({ email: body?.email, password: body?.password, address, device: cookieValue(req, DEVICE) });
      return enter(req, res, id, at, checked);
    },
    // Prove an address: ask for a code, enter it. The answer to the first is the same whether or not the address is known.
    // The cookie lasts as long as the proof; the code in it ends after 10 minutes on the server.
    'POST /api/mail/code': async ({ req, res, body, address }) => {
      needMail();
      const token = await mail.request({ email: body?.email, lang: body?.lang, address, browser: cookieValue(req, CODE), device: cookieValue(req, DEVICE) });
      res.setHeader('Set-Cookie', mailCookie(CODE, token, PROVEN_MS / 1000));
    },
    'POST /api/mail/check': ({ req, body, address }) => {
      needMail();
      return mail.prove({ email: body?.email, code: body?.code, address, browser: cookieValue(req, CODE) });
    },
    // After the code: a request (name, password, message), or a new password if there is an account.
    'POST /api/mail/request': async ({ req, res, body, address, now: at }) => {
      needMail();
      const user = await mail.register({ email: body?.email, name: body?.name, message: body?.message, password: body?.password, lang: body?.lang, address, browser: cookieValue(req, CODE) });
      const out = enter(req, res, user.id, at);
      if (user.access !== 'approved') await access.request(user, body); // approved: an admin from the environment
      return out;
    },
    'POST /api/mail/password': async ({ req, res, body, address, now: at }) => {
      needMail();
      const { id, checked } = await mail.newPassword({ email: body?.email, password: body?.password, address, browser: cookieValue(req, CODE) });
      return enter(req, res, id, at, checked);
    },
    // Signed in: change the password.
    'POST /api/mail/change': async ({ req, res, user, body, address }) => {
      needMail();
      await mail.change({ userId: user.id, old: body?.old, password: body?.password, address, browser: cookieValue(req, CODE), keep: keep(req) });
      res.setHeader('Set-Cookie', mailCookie(CODE, '', 0));
    },
    // A personal invitation from the admin center (einladung.mjs). The token stands behind the # of the link and comes here in the body.
    // Seeing changes nothing; only "accept" uses the link up. Without an address in it, a code proves one first.
    'POST /api/mail/invitation/see': ({ body }) => { needMail(); return mail.seeInvitation(body?.token); },
    'POST /api/mail/invitation/check': ({ req, body, address }) => {
      needMail();
      mail.prove({ email: body?.email, code: body?.code, address, browser: cookieValue(req, CODE), invitation: String(body?.token ?? '') });
      // whether there is an account shows only after accepting
    },
    'POST /api/mail/invitation/accept': async ({ req, res, body, address, now: at }) => {
      needMail();
      const { id, isNew } = await mail.acceptInvitation({ token: body?.token, email: body?.email, name: body?.name, password: body?.password, lang: body?.lang, address, browser: cookieValue(req, CODE) });
      if (isNew) return enter(req, res, id, at);
      res.setHeader('Set-Cookie', mailCookie(CODE, '', 0));
      return { signIn: true };
    },
    'GET /api/account': ({ user }) => {
      const row = rowOf(db, user.id);
      return { email: row.email, password: !!row.password, mail: !!mail };
    },
    // Who I am, and as long as I am not in: which ways in there are.
    'GET /api/me': ({ user }) => ({ user, ...(user?.access !== 'approved' && { ways: { mail: !!mail, nextcloud: !!nc, demo: demoOn ? demo.names : null } }) }),
    'POST /api/me/lang': ({ user, body }) => {
      if (!setLang(db, user.id, String(body?.lang || ''))) throw new HttpError(400, 'lang');
    },
    'POST /api/logout': ({ req, res }) => {
      endSession(db, cookieValue(req, COOKIE));
      res.setHeader('Set-Cookie', noSession);
    },
    // OAuth round trip: Schwarzweiß → Nextcloud → back here. A one-time state in a cookie ties the two ends together.
    'GET /api/nextcloud/start': ({ res, address }) => {
      if (!nc) throw new HttpError(404, 'not-found');
      if (ncPaused()) {
        res.writeHead(302, { ...SECURITY, Location: `${origin}/#nc=paused`, 'Cache-Control': 'no-store' });
        res.end();
        return REPLIED;
      }
      guard(address);
      tries.fail({ address });
      const state = randomBytes(18).toString('base64url');
      res.writeHead(302, { ...SECURITY, Location: nc.authorizeUrl(state), 'Set-Cookie': `${NC_STATE}=${state}; Path=/api/nextcloud; HttpOnly; SameSite=Lax; Max-Age=600${secure}`, 'Cache-Control': 'no-store' });
      res.end();
      return REPLIED;
    },
    'GET /api/nextcloud/back': async ({ req, res, address, now: at }) => {
      if (!nc) throw new HttpError(404, 'not-found');
      const done = (where, session) => {
        const cookies = [`${NC_STATE}=; Path=/api/nextcloud; HttpOnly; SameSite=Lax; Max-Age=0${secure}`, ...(session ? [sessionCookie(session)] : [])];
        res.writeHead(302, { ...SECURITY, Location: `${origin}/${where}`, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' });
        res.end();
        return REPLIED;
      };
      if (tries.blocked({ address })) { console.log('nextcloud sign-in: too many tries'); return done('#nc=too-many'); }
      const q = new URL(req.url, 'http://x').searchParams;
      const expected = cookieValue(req, NC_STATE);
      if (!q.get('code') || !expected || q.get('state') !== expected) {
        tries.fail({ address });
        console.log(`nextcloud sign-in: ${!q.get('code') ? `no code${q.get('error') ? ` (${String(q.get('error')).replace(/[^\w-]/g, '').slice(0, 40)})` : ''}` : !expected ? 'no state cookie' : 'state mismatch'}`);
        return done('#nc=error');
      }
      if (ncPaused()) { console.log('nextcloud sign-in: paused after refused codes'); return done('#nc=paused'); }
      // Counted before it is sent, so that many at once don't get past the limit; taken back when Nextcloud took the code.
      const attempt = { at: now() };
      ncFailed.push(attempt);
      const took = () => { ncFailed = ncFailed.filter((x) => x !== attempt); };
      let ncUser;
      try { ncUser = await nc.user(q.get('code')); took(); } catch (err) {
        if (err.codeOk) took();
        tries.fail({ address });
        console.log(`nextcloud sign-in: ${err instanceof NextcloudError ? err.reason : `network (${err.name})`}`);
        return done(err instanceof NextcloudError && err.message === 'group' ? '#nc=group' : '#nc=error');
      }
      tries.succeed({ address });
      const { user, isNew } = userForNextcloud(db, ncUser, at);
      if (user.access !== 'approved') { console.log('nextcloud sign-in: refused'); return done('#nc=refused'); }
      console.log(`nextcloud sign-in: ok${isNew ? ' (new person)' : ''}`);
      return done('', startSession(db, user.id, at));
    },
  };
  return {
    isAdmin,
    routes: { ...routes, ...access?.routes, ...(demoOn && demo.routes({ start: (res, id) => res.setHeader('Set-Cookie', sessionCookie(startSession(db, id, now()))) })) },
    open: ['GET /api/me', 'GET /api/nextcloud/start', 'GET /api/nextcloud/back', 'POST /api/logout', ...(demoOn ? demo.open : []), 'POST /api/mail/sign-in', 'POST /api/mail/code', 'POST /api/mail/check',
      'POST /api/mail/request', 'POST /api/mail/password', 'POST /api/mail/invitation/see', 'POST /api/mail/invitation/check', 'POST /api/mail/invitation/accept'],
    waiting: ['POST /api/me/lang', 'POST /api/access/request', 'POST /api/account/delete'],
    sessionUser: (req) => {
      const user = findSession(db, cookieValue(req, COOKIE), now());
      if (!user) return null;
      // Admins from the environment are approved: their id or address is proven.
      if (user.access !== 'approved' && isAdmin(user.id) && approve(db, user.id, now())) { user.access = 'approved'; delete user.requested; }
      const { day } = berlin(now());
      if (user.access === 'approved' && activeOn.get(user.id) !== day) { markActive(db, user.id, now()); activeOn.set(user.id, day); }
      return user;
    },
    sessionHash: keep,
    /** For the event stream: still an approved session? Leaves no trace, so an open page is no activity. */
    stillIn: (req) => { const user = peekSession(db, cookieValue(req, COOKIE), now()); return user?.access === 'approved' ? user : null; },
  };
}

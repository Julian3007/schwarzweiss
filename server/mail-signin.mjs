// Sign-in with address and password (passwort.mjs). The code by mail only proves an address (from Fördertopf): for a request, a forgotten
// password, an invitation without an address. request() sends the code, prove() takes it; then the
// browser sends name and password (register()) or a new password (newPassword()). Which one, the server says only after the code.
// - Signing in: the same answer after a similar time for an unknown address, a wrong password and an account without one. Wrong ones count
//   per address and network, per network and in total, never per address alone, and before the hash. A full total only slows down.
// - The code belongs to the browser: a random token is only in its cookie, the database has the token's sha256 and
//   hmac(token, address + code). A copy of the database can't be searched for the code and shows no address.
// - Only someone with the code learns whether there is an account: answer, mail and path are the same otherwise.
// - Limits count mails sent, never refused requests, so they run out by themselves. So that a stranger can't lock anybody out,
//   one site gets at most a third of an address's mails per day, and a browser that was signed in with the address before has
//   its own limit. A new request only ends the old code of the same browser.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { tokenHash, identityHash, userForMail, newMailUser, rowForMail, rowOf, apiId, setPassword, rememberDevice, knowsDevice, openRequests, oneLine, PROVEN_MS, REQUESTS_MAX } from './accounts.mjs';
import { bauePasswort, baueBremse, regelFehler } from './passwort.mjs';
import { createLoginLimit } from './login-limit.mjs';
import { checkAddress } from './mailer.mjs';
import { codeMail } from './mail-texts.mjs';
import { networkOf, siteOf } from './proxy.mjs';

export const CODE_MS = 10 * 60000;
export const TRIES = 5;
const QUARTER = 15 * 60000;
const HOUR = 3600000;
const DAY = 86400000;
export const LIMITS = {
  perAddress: 3, perAddressDay: 10, // mails to one address: in 15 minutes, in a day
  perIp: 10, perSiteAndAddressDay: 3, // mails one network asks for in an hour, and one site (IPv6 /48) to the same address in a day
  perHour: 60, // mails in all; known browsers have their own pot of the same size
  accountsPerIp: 5, accountsPerSiteDay: 5, accountsPerDay: 50, accountsMax: 200, // new accounts per network and hour, per site and day, per day, and accounts at all (without refused ones)
};
const sealOf = (token, address, code) => createHmac('sha256', token).update(`code\n${address}\n${code}`).digest();
const provenSeal = (token, address) => createHmac('sha256', token).update(`proven\n${address}`).digest();
const same = (hex, seal) => { const x = Buffer.from(hex, 'hex'); return x.length === seal.length && timingSafeEqual(x, seal); };
export const APP_NAMES = ['schwarzweiss', 'schwarzweiß'];
const RULES = { 'passwort-kurz': 'password-short', 'passwort-lang': 'password-long', 'passwort-adresse': 'password-address', 'passwort-name': 'password-name', 'passwort-haeufig': 'password-common' };
const HASHES = { net: 2, site: 4, all: 10 }; // new passwords being hashed at the same time; anything else (cookie, invitation, account): 1
export const NAME_MAX = 60;
export const MESSAGE_MAX = 500;

/** send({ to, subject, text }). admins: SCHWARZWEISS_ADMINS; their addresses don't count against the limits for new accounts and are approved.
 *  passwords: from bauePasswort() (tests: small parameters); brake: from baueBremse(); invitations: from baueEinladungen(), or null. */
export function createMailSignIn({ db, origin, send, admins = [], limits = {}, now = Date.now, log = console.log, passwords = bauePasswort(), brake = baueBremse({ jetzt: now, log }), invitations = null }) {
  const L = { ...LIMITS, ...limits };
  const adminMails = new Set(admins.map(checkAddress).filter(Boolean));
  const limiter = (perAddress, windowMs) => createLoginLimit({ perAddress, total: Infinity, windowMs, now });
  // What concerns an IP stays in memory and never reaches the database.
  const ips = limiter(L.perIp, HOUR);
  const pairs = limiter(L.perSiteAndAddressDay, DAY);
  const accountIps = limiter(L.accountsPerIp, HOUR);
  const accountSites = limiter(L.accountsPerSiteDay, DAY);
  const count = (kind, who, ms) => db.prepare('select count(*) n from mail_counts where kind = ? and who = ? and at > ?').get(kind, who, now() - ms).n;
  const add = (kind, who) => Number(db.prepare('insert into mail_counts (kind, who, at) values (?, ?, ?)').run(kind, who, now()).lastInsertRowid);
  const drop = (browser) => { if (browser) db.prepare('delete from mail_codes where browser = ?').run(tokenHash(browser)); };
  const addressOf = (x) => { const a = checkAddress(x); if (!a) throw new HttpError(400, 'mail-address'); return a; };
  const wait = (ms) => ({ 'Retry-After': String(ms / 1000) });

  const checkRoom = () => { if (db.prepare("select count(*) n from users where email is not null and access != 'refused'").get().n >= L.accountsMax) throw new HttpError(503, 'requests-full'); };
  function checkNewAccount(network) {
    checkRoom();
    if (openRequests(db) >= REQUESTS_MAX) throw new HttpError(503, 'requests-full');
    if (accountSites.blocked({ address: siteOf(network) })) throw new HttpError(429, 'mail-too-many', wait(DAY));
    if (accountIps.blocked({ address: network }) || count('account', '', DAY) >= L.accountsPerDay) throw new HttpError(429, 'mail-too-many', wait(HOUR));
  }

  /** Has this browser just proven the address with a code? */
  const proven = (browser, address) => {
    const row = browser && db.prepare('select * from mail_codes where browser = ? and proven is not null and at > ?').get(tokenHash(browser), now() - PROVEN_MS);
    return !!row && same(row.seal, provenSeal(browser, address));
  };
  const needProof = (browser, address) => { if (!proven(browser, address)) throw new HttpError(410, 'code-expired'); };
  const checkRule = (pw, address) => { const why = regelFehler(pw, { adresse: address, namen: APP_NAMES }); if (why) throw new HttpError(400, RULES[why]); };
  const busy = (err) => { throw err?.code === 'passwort-beschaeftigt' ? new HttpError(503, 'password-busy') : err; };
  const tooMany = (ms) => new HttpError(429, 'too-many', wait(ms));

  // New passwords go first in the queue of hashes, so few run at once: one per cookie, invitation or account, 2 per network, 4 per
  // site, 10 in all. More are refused at once.
  const hashing = new Map();
  async function hash(pw, network, ...keys) {
    const all = [...keys.filter(Boolean), `net:${network}`, `site:${siteOf(network)}`, 'all:'];
    if (all.some((k) => (hashing.get(k) || 0) >= (HASHES[k.split(':')[0]] || 1))) throw tooMany(60000);
    for (const k of all) hashing.set(k, (hashing.get(k) || 0) + 1);
    try { return await passwords.hashe(pw); } catch (err) { return busy(err); } finally {
      for (const k of all) { const n = hashing.get(k) - 1; if (n) hashing.set(k, n); else hashing.delete(k); }
    }
  }
  /** One password check inside the limits of baueBremse(). check(first) gives true or false. */
  async function braked(address, network, known, check) {
    const turn = brake.beginne(address, network, { bekannt: known });
    if (!turn) throw tooMany(brake.sekunden * 1000);
    let ok = null;
    try {
      if (turn.warte) await new Promise((r) => setTimeout(r, turn.warte));
      ok = await check(turn.vorrang);
      return ok;
    } catch (err) { return busy(err); } finally { turn.ende(ok); }
  }
  const openInvitation = (token) => { const inv = invitations?.sieh(token); if (!inv) throw new HttpError(410, 'invitation-gone'); return inv; };
  const nameOf = (x) => { const name = oneLine(x, NAME_MAX); if (!name) throw new HttpError(400, 'missing'); return name; };

  return {
    /** Sends a code and returns the token for the cookie. device: token of a browser that was signed in before. */
    async request({ email, lang, address, browser = '', device = '' }) {
      const to = addressOf(email);
      const network = networkOf(address);
      const who = identityHash(db, 'mail', to);
      const known = knowsDevice(db, device, to, now());
      const [kind, pot] = known ? ['mail-known', 'all-known'] : ['mail', 'all'];
      const pair = { address: `${siteOf(network)} ${who}` };
      if (count(kind, who, DAY) >= L.perAddressDay || (!known && pairs.blocked(pair))) throw new HttpError(429, 'mail-too-many', wait(DAY));
      if ((!known && ips.blocked({ address: network })) || count(kind, who, QUARTER) >= L.perAddress || count(pot, '', HOUR) >= L.perHour) throw new HttpError(429, 'mail-too-many', wait(HOUR));
      if (!known) { ips.fail({ address: network }); pairs.fail(pair); }
      const counted = add(kind, who);
      add(pot, '');
      const token = randomBytes(32).toString('base64url');
      const code = String(randomInt(0, 1e6)).padStart(6, '0');
      drop(browser);
      db.prepare('insert into mail_codes (browser, seal, at) values (?, ?, ?)').run(tokenHash(token), sealOf(token, to, code).toString('hex'), now());
      try { await send({ to, ...codeMail(code, origin, lang) }); } catch (err) {
        drop(token);
        if (!err?.sent) db.prepare('delete from mail_counts where id = ?').run(counted); // nothing arrived: doesn't count for the address
        log(`mail sign-in: not sent (${err?.step || 'unknown'}${err?.code ? ` ${err.code}` : ''})`);
        throw new HttpError(502, 'mail-send');
      }
      log('mail sign-in: code sent');
      return token;
    },
    /** Takes the code. Returns { known }: whether the address has an account. invitation: the token of one without an address.
     */
    prove({ email, code, browser, address, invitation = null }) {
      const to = addressOf(email);
      const digits = typeof code === 'string' ? code.replace(/[\s-]/g, '') : '';
      if (!/^\d{6}$/.test(digits)) throw new HttpError(400, 'code-form');
      if (invitation !== null && openInvitation(invitation).email) throw new HttpError(410, 'invitation-gone'); // before the code, so it isn't used up for nothing
      const row = browser && db.prepare('select * from mail_codes where browser = ? and proven is null and at > ?').get(tokenHash(browser), now() - CODE_MS);
      if (!row) throw new HttpError(410, 'code-expired');
      // Count first, then compare: requests at the same time get five tries together, too.
      if (!db.prepare('update mail_codes set tries = tries + 1 where browser = ? and tries < ? and proven is null').run(row.browser, TRIES).changes) throw new HttpError(410, 'code-expired');
      if (!same(row.seal, sealOf(browser, to, digits))) {
        if (row.tries + 1 < TRIES) throw new HttpError(403, 'code-wrong');
        drop(browser);
        throw new HttpError(410, 'code-expired');
      }
      const known = !!rowForMail(db, to);
      // Before the form: whoever can't get in doesn't type for nothing.
      if (!known) { if (invitation !== null) checkRoom(); else if (!adminMails.has(to)) checkNewAccount(networkOf(address)); }
      db.prepare('update mail_codes set proven = ?, seal = ? where browser = ?').run(now(), provenSeal(browser, to).toString('hex'), row.browser);
      log('mail sign-in: code ok');
      return { known };
    },
    /** A new account after the proven code: { id, access }. It waits; the request itself is access.request(). Admins are approved. */
    async register({ email, browser, address, lang, name, message = '', password }) {
      const to = addressOf(email);
      needProof(browser, to);
      const who = nameOf(name);
      if (oneLine(message, MESSAGE_MAX) === null) throw new HttpError(400, 'too-long');
      const check = () => {
        if (rowForMail(db, to)) throw new HttpError(409, 'account-exists');
        if (!adminMails.has(to)) checkNewAccount(network);
      };
      const network = networkOf(address);
      check();
      checkRule(password, to);
      const hashed = await hash(password, network, `code:${browser}`);
      needProof(browser, to); // again: hashing takes a moment
      check();
      drop(browser);
      add('account', '');
      accountIps.fail({ address: network });
      accountSites.fail({ address: siteOf(network) });
      log('mail sign-in: new account');
      return newMailUser(db, to, lang, now(), { password: hashed, ...(adminMails.has(to) && { approved: true, name: who }) });
    },
    /** Forgotten, or none yet: a new password after the proven code. Every session of the account ends. */
    async newPassword({ email, browser, address, password }) {
      const to = addressOf(email);
      needProof(browser, to);
      if (!rowForMail(db, to)) throw new HttpError(409, 'no-account');
      checkRule(password, to);
      const hashed = await hash(password, networkOf(address), `code:${browser}`);
      needProof(browser, to);
      const user = userForMail(db, to);
      if (!user) throw new HttpError(409, 'no-account');
      drop(browser);
      setPassword(db, user.id, hashed);
      log('mail sign-in: new password');
      return { id: user.id, checked: hashed };
    },
    /** Address and password. Wrong, unknown and without a password are the same answer. checked: the hash it was compared with; whoever
     *  makes the session compares it with the stored one again. */
    async signIn({ email, password, address, device = '' }) {
      const to = addressOf(email);
      if (typeof password !== 'string' || !password || password.length > 1024) throw new HttpError(400, 'missing');
      const known = knowsDevice(db, device, to, now()) && rowForMail(db, to)?.access === 'approved';
      let row;
      const ok = await braked(to, networkOf(address), known, async (first) => {
        row = rowForMail(db, to);
        return passwords.pruefe(password, row?.password ?? null, { vorrang: first });
      });
      if (!ok) { log('mail sign-in: wrong password'); throw new HttpError(403, 'sign-in-wrong'); }
      return { id: row.id, checked: row.password };
    },
    /** Signed in: a new password with the old one, or, without one yet, with a proven code. keep: hash of the own session, which stays. */
    async change({ userId, old, password, browser, address, keep }) {
      const row = rowOf(db, userId);
      if (!row?.email) throw new HttpError(400, 'no-address');
      const network = networkOf(address);
      checkRule(password, row.email); // first, so that an unfit new password isn't counted as a wrong try
      if (row.password) {
        if (!await braked(row.email, network, true, (first) => passwords.pruefe(typeof old === 'string' ? old : '', row.password, { vorrang: first }))) throw new HttpError(403, 'password-old');
      } else needProof(browser, row.email);
      const hashed = await hash(password, network, `account:${userId}`);
      // Changed meanwhile (forgotten password in another browser): that one counts.
      if ((rowOf(db, userId)?.password ?? null) !== row.password) throw new HttpError(403, 'password-old');
      // Signed out or blocked meanwhile: then this browser changes nothing any more.
      if (!db.prepare('select 1 from sessions where token_hash = ? and user_id = ?').get(keep, userId)) throw new HttpError(401, 'sign-in');
      if (!row.password) { needProof(browser, row.email); drop(browser); }
      setPassword(db, userId, hashed, keep);
      log('mail sign-in: password changed');
    },
    /** Opening an invitation: { email (null: the person proves one), name }. Changes nothing, since mail scanners open links. */
    seeInvitation: (token) => openInvitation(token),
    /** The button "Accept". A new account is approved with the invitation's rights: { id, isNew: true }. If the address has an account, a
     *  waiting or refused one is approved, anything else stays as it is, and the person only sees the sign-in page (isNew: false).
     *  approved: the id that is approved now and wasn't, or null. */
    async acceptInvitation({ token, email, browser, address, lang, name, password }) {
      const inv = openInvitation(token);
      const to = inv.email || addressOf(email);
      if (!inv.email) needProof(browser, to);
      const who = nameOf(name);
      checkRule(password, to);
      const there = !!rowForMail(db, to); // then its password stays, so nothing is hashed
      if (!there) checkRoom();
      const hashed = there ? null : await hash(password, networkOf(address), `invitation:${tokenHash(token)}`, browser && `code:${browser}`);
      if (!inv.email) needProof(browser, to);
      let approved = null;
      let result;
      try {
        ({ result } = invitations.nimm(token, to, (state) => {
          const row = rowForMail(db, to);
          if (state === null) {
            if (!hashed) throw new HttpError(410, 'invitation-gone'); // deleted a moment ago
            checkRoom();
            add('account', '');
            approved = newMailUser(db, to, lang, now(), { password: hashed, name: who, approved: true }).id;
          } else if (state === 'waiting' || state === 'refused') {
            approved = row.id;
            db.prepare("update users set access = 'approved', decided_at = ?, name = case when name = '' then ? else name end where id = ?").run(now(), who, row.id);
          } else return row ? apiId(db, row.id) : null;
          return apiId(db, approved);
        }));
      } catch (err) { if (err?.message === 'invitation-gone') throw new HttpError(410, 'invitation-gone'); throw err; }
      if (!inv.email) drop(browser);
      return { id: approved, approved, isNew: result === 'new' };
    },
    /** Makes the dummy hash at the start, so that the first sign-in isn't different. */
    ready: () => passwords.bereit(),
    rememberDevice: (userId, old) => rememberDevice(db, userId, old, now()),
  };
}

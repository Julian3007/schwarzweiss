// Personal invitations from the admin center (himbeersche/docs/agents/admin-api.md, "Invitations"), the same in every Node app.
// Standard library only. Copy this file unchanged; admin-api.mjs routes POST /invitations and /invitations/<id> here and puts liste()
// into GET /accounts. The host app provides:
//   - db: node:sqlite with EINLADUNG_SQL in a migration; raeume() hourly (ended entries go after 30 days);
//   - link(token) → the address of the link: its own public https origin, the token behind '#' (no log sees it), at most 500 characters;
//   - adresse(x) → the normalised e-mail address, or null when it is none;
//   - stand(email) → what the address is now: 'approved' | 'blocked' | 'admin' | 'waiting' | 'refused' | null (no account).
//     'admin' also for an admin address that has no account yet. An invitation never makes an admin;
//   - sende({ an, url, name }) (async, throws when the mail did not go) or null (no mail server: every mail is 'failed');
//   - on refusing, blocking and deleting an account: nimmZurueck(db, email) (also exported alone, for the host's own People page).
// For the person with the link, the host calls sieh(token) (changes nothing: mail scanners open links) and, after a POST with its
// Origin check, nimm(token, email, tu): the one step that uses the link up. tu(stand, rights) runs inside the same transaction, must
// not wait (no await) and returns the opaque account id or null. What it must do (admin-api.md):
//   stand null → a new approved account with the rights; 'waiting' | 'refused' → approved with the rights (name and password stay);
//   anything else → nothing at all. nimm() returns { result: 'new' | 'approved' | 'unchanged', account }.
// A mailed link proves its address: the host takes the address from sieh(), never from the form. A link without one needs an
// address the person proved with a code first; the link is used up only after that.
// Never log the token, the link or an address; this file logs only words.
import { createHash, randomBytes } from 'node:crypto';

export const EINLADUNG_SQL = `create table invitation (id integer primary key, api_id text not null unique, hash text not null unique, email text,
     name text not null default '', rights text not null default '{}', created integer not null, expires integer not null,
     mail text not null, state text not null default 'open', result text, account text, ended integer);
   create index invitation_email on invitation(email, state);
   create table invitation_mail (id integer primary key, time integer not null);`;
export const LEBEN_MS = 7 * 864e5, BEHALTEN_MS = 30 * 864e5, OFFEN_MAX = 20, MAILS_JE_TAG = 20, URL_MAX = 500, NAME_MAX = 60;
const TAG = 864e5;
const NICHT = { approved: 'already-approved', blocked: 'blocked', admin: 'admin' };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** Only a hash of the token is stored. The token has 256 random bits, so a plain sha256 is enough (like the sessions). */
export const streueToken = (token) => createHash('sha256').update(`invitation\n${token}`).digest('hex');
const tokenForm = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(t);

export class EinladungFehler extends Error { constructor(status, code) { super(code); this.status = status; } }
const nein = (status, code) => new EinladungFehler(status, code);

/** Open invitations of this address end (refused, blocked, deleted). Returns how many. */
export const nimmZurueck = (db, email, jetzt = Date.now()) => (email
  ? Number(db.prepare("update invitation set state = 'revoked', ended = ? where email = ? and state = 'open' and expires > ?").run(jetzt, email, jetzt).changes) : 0);

/** An account was deleted: its open invitations end, and no entry keeps its address or name (like Harmonizah L5). */
export const vergissAdresse = (db, email, jetzt = Date.now()) => {
  if (!email) return 0;
  const n = nimmZurueck(db, email, jetzt);
  db.prepare("update invitation set email = null, name = '' where email = ?").run(email);
  return n;
};

export function baueEinladungen({ db, link, adresse, stand, sende = null, jetzt = Date.now, log = console.log }) {
  const offen = (sql = '', ...x) => db.prepare(`select count(*) n from invitation where state = 'open' and expires > ? ${sql}`).get(jetzt(), ...x).n;
  const mailsHeute = () => db.prepare('select count(*) n from invitation_mail where time > ?').get(jetzt() - TAG).n;
  const zeile = (id) => (typeof id === 'string' && db.prepare('select * from invitation where api_id = ?').get(id)) || null;
  const zustand = (z) => (z.state === 'open' && z.expires <= jetzt() ? 'expired' : z.state);
  const neueId = () => { let a; do a = randomBytes(12).toString('hex'); while (db.prepare('select 1 from invitation where api_id = ?').get(a)); return a; };
  const neuesToken = () => { const t = randomBytes(32).toString('base64url'), url = link(t); if (typeof url !== 'string' || url.length > URL_MAX || !url.startsWith('http')) throw new Error('einladung: link() passt nicht'); return { t, url }; };
  const einmal = (tu) => { db.exec('begin immediate'); try { const x = tu(); db.exec('commit'); return x; } catch (e) { db.exec('rollback'); throw e; } };
  const pruefeName = (x) => {
    if (x === undefined || x === null) return '';
    if (typeof x !== 'string') throw nein(400, 'name');
    const n = x.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
    if ([...n].length > NAME_MAX) throw nein(400, 'name');
    return n;
  };
  const darf = (email) => { const s = stand(email); if (NICHT[s]) throw nein(409, NICHT[s]); };
  const mailGrenze = () => { if (mailsHeute() >= MAILS_JE_TAG) throw nein(429, 'mail-limit'); };
  /** Sends the mail for this link; the word is stored only for this token (a newer link has a mail of its own). 'failed' until it went. */
  async function schicke(hash, an, url, name) {
    let wort = 'failed';
    if (sende) try { await sende({ an, url, name }); wort = 'sent'; log('einladung: verschickt'); } catch (e) { log(`einladung: Versand fehlgeschlagen (${e?.stufe || 'unbekannt'}${e?.code ? ` ${e.code}` : ''})`); }
    else log('einladung: kein Mailserver');
    db.prepare('update invitation set mail = ? where hash = ?').run(wort, hash);
    return wort;
  }

  return {
    /** POST /invitations: { email?, name?, rights } (rights already checked by admin-api.mjs). */
    async lade({ email, name, rights = {} }) {
      const an = email === undefined ? null : typeof email === 'string' ? adresse(email) : null;
      if (email !== undefined && !an) throw nein(400, 'email');
      const n = pruefeName(name), { t, url } = neuesToken(), hash = streueToken(t), id = neueId(), beginn = jetzt(), ende = beginn + LEBEN_MS;
      einmal(() => {
        if (an) darf(an);
        // The one this replaces does not count: replacing at 20 open is no new one. Nothing changes before both limits are checked.
        if (offen(an ? 'and (email is null or email != ?)' : '', ...(an ? [an] : [])) >= OFFEN_MAX) throw nein(429, 'too-many-open');
        if (an) { mailGrenze(); nimmZurueck(db, an, beginn); db.prepare('insert into invitation_mail (time) values (?)').run(beginn); }
        db.prepare('insert into invitation (api_id, hash, email, name, rights, created, expires, mail) values (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, hash, an, n, JSON.stringify(rights), beginn, ende, an ? 'failed' : 'none');
      });
      log('einladung: neu');
      const antwort = { id, expires_at: iso(ende) };
      return an ? { ...antwort, mail: await schicke(hash, an, url, n) } : { ...antwort, url };
    },
    /** POST /invitations/<id>: 'revoke' or 'resend' (a new link, a new week; the old link ends in the same step). */
    async aendere(id, action) {
      const z = zeile(id);
      if (!z) throw nein(404, 'not-found');
      if (action === 'resend' && !z.email) throw nein(400, 'no-address');
      if (zustand(z) !== 'open') throw nein(409, 'not-open');
      if (action === 'revoke') {
        if (!db.prepare("update invitation set state = 'revoked', ended = ? where id = ? and state = 'open' and expires > ?").run(jetzt(), z.id, jetzt()).changes) throw nein(409, 'not-open');
        log('einladung: zurückgenommen');
        return { ok: true, id };
      }
      const { t, url } = neuesToken(), hash = streueToken(t), ende = jetzt() + LEBEN_MS;
      einmal(() => {
        darf(z.email); mailGrenze();
        if (!db.prepare("update invitation set hash = ?, expires = ?, mail = 'failed' where id = ? and state = 'open' and expires > ?").run(hash, ende, z.id, jetzt()).changes) throw nein(409, 'not-open');
        db.prepare('insert into invitation_mail (time) values (?)').run(jetzt());
      });
      return { ok: true, id, expires_at: iso(ende), mail: await schicke(hash, z.email, url, z.name) };
    },
    /** For GET /accounts: every entry, newest first, never the link. */
    liste() {
      this.raeume();
      return db.prepare('select * from invitation order by created desc, id desc limit 500').all().map((z) => ({
        id: z.api_id, email: z.email, name: z.name || null, rights: JSON.parse(z.rights), created_at: iso(z.created), expires_at: iso(z.expires),
        mail: z.mail, state: zustand(z), result: z.result ?? null, account: z.account ?? null,
      }));
    },
    /** Opening the link: { email (null without one), name } while it is open, else null. Changes nothing. */
    sieh(token) {
      if (!tokenForm(token)) return null;
      const z = db.prepare("select email, name from invitation where hash = ? and state = 'open' and expires > ?").get(streueToken(token), jetzt());
      return z ? { email: z.email, name: z.name } : null;
    },
    /** Uses the link up for this (proven) address. Throws 410 'invitation-gone' when it is used, revoked, expired or for another address. */
    nimm(token, email, tu) {
      if (!tokenForm(token) || !email) throw nein(410, 'invitation-gone');
      const x = einmal(() => {
        const z = db.prepare("select * from invitation where hash = ? and state = 'open' and expires > ?").get(streueToken(token), jetzt());
        if (!z || (z.email && z.email !== email)) throw nein(410, 'invitation-gone');
        const s = stand(email), rights = JSON.parse(z.rights);
        const result = s === null ? 'new' : s === 'waiting' || s === 'refused' ? 'approved' : 'unchanged';
        const account = tu(s, rights) ?? null;
        if (!db.prepare("update invitation set state = 'accepted', result = ?, account = ?, ended = ? where id = ? and state = 'open'").run(result, account, jetzt(), z.id).changes) throw nein(410, 'invitation-gone');
        return { result, account };
      });
      log(`einladung: angenommen (${x.result})`);
      return x;
    },
    /** Hourly: ended entries (used, revoked, expired) go 30 days after their end; the mail count keeps one day. */
    raeume() {
      db.prepare("delete from invitation where (state != 'open' and ended < ?1) or (state = 'open' and expires < ?1)").run(jetzt() - BEHALTEN_MS);
      db.prepare('delete from invitation_mail where time < ?').run(jetzt() - TAG);
    },
  };
}

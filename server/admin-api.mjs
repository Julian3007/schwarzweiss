// The accounts interface for the admin center, the same in every Node app (himbeersche/docs/agents/admin-api.md). Standard library only.
// Copy this file unchanged. The host app provides:
//   - ADMIN_API_TOKEN and STATS_TOKEN (the token must have 32+ characters and differ from STATS_TOKEN, else the routes are off: 404);
//   - konten: callbacks that run the SAME code as its People page had (same mails, sessions ended, data deleted); the app has no other way to approve:
//       liste() → [{ id, name, email, sign_in, status, admin, message, requested_at (ms or null), last_active (string or null), rights,
//         owner_mail (optional, waiting ones only: 'sent' | 'failed' | 'off', whether the mail about the request went out),
//         note (optional, any status: one line written by the app itself that the admin needs for the decision, never what a person typed
//         unless quoted; sent apart from message, cut to one line of 300 characters here; not a string: left out) }]
//         (id opaque, never the raw row id; status: waiting | approved | refused | blocked; at most what it wants listed),
//       hole(id) → one of those or null, and approve(id, rights) (may resolve to { mail: 'sent' | 'failed' | 'off' }), refuse(id), block(id), unblock(id), remove(id), setRights(id, rights)
//         (each may be async; rights only with the keys of `rights`). The check of the status and the change run without a pause between,
//         so the callback must change the status before its first await;
//   - rights: [{ key, label, type: 'bool' | 'number', in?, max? }] (empty list if the app has none; max: the app's upper limit of a number, beyond it 400 rights;
//     only key, label, type and in go out), app: its name;
//   - db: node:sqlite with the table ADMIN_API_SQL (put it in a migration) for the action list, raeume() hourly to keep 90 days;
//   - netz(ip): the network of a client address (IPv6 as /64), for the limit on wrong tokens;
//   - lies(max): reads the JSON body, throws { status: 413 } over max (8 KB here) and { status: 400 } for broken JSON;
//   - einladungen: from baueEinladungen() in einladung.mjs, or null (then /invitations is 404 and the list has no `invitations`);
//   - weitere: more routes behind the same token gate (e.g. baueFeedback().admin from feedback.mjs), each
//       async ({ methode, pfad, query, lies, merke }) → null (not mine) or { status, json }; lies() reads the body (8 KB), query: URLSearchParams,
//       merke(action, id) writes the action list; errors with { status (< 500), message: code } become { error: code } like here.
// Errors are { error: code } on these routes (admin-api.md), whatever the host uses elsewhere.
// The host calls behandle() before its session gate and before its host and Origin checks, like /api/stats, writes the answer
// with Cache-Control: no-store, and never logs token, addresses or bodies.
import { createHash, timingSafeEqual } from 'node:crypto';

export const ADMIN_API_SQL = `create table admin_api_log (id integer primary key, zeit integer not null, aktion text not null, konto text not null, wer text not null);
   create index admin_api_log_zeit on admin_api_log(zeit);`;
export const TOKEN_MIN = 32, HOECHSTENS = 500, LOG_TAGE = 90, FALSCH_JE_NETZ = 10, FENSTER_MS = 15 * 60e3, BODY_MAX = 8 * 1024;
const STATUS = ['waiting', 'approved', 'refused', 'blocked'];
/** Which status an action needs (admin-api.md). A waiting account is refused, not blocked; unblock leads back to approved (the host does that);
 *  rights are set only on approved accounts; delete works on any account that is not an admin. */
const VON = { approve: ['waiting', 'refused'], refuse: ['waiting'], block: ['approved'], unblock: ['blocked'], set_rights: ['approved'], delete: STATUS };
/** note: control and format characters (newlines, U+2028/2029, bidi controls) become a space, then one line, trimmed, at most 300 characters. */
const oneLine = (x) => Array.from(x.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()).slice(0, 300).join('').trim();
const hash = (x) => createHash('sha256').update(String(x)).digest();
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'));

export class AdminApiFehler extends Error { constructor(status, code) { super(code); this.status = status; } }

/** Gibt { an, behandle({ methode, pfad, kopf, adresse, lies }), raeume() }. lies(max): the JSON body (an object), throws when too big or broken. */
export function baueAdminApi({ db, token = '', statsToken = '', app, rights = [], konten, einladungen = null, weitere = [], netz = (x) => x, jetzt = Date.now }) {
  const an = typeof token === 'string' && token.length >= TOKEN_MIN && token !== statsToken, soll = an && hash(token);
  const falsch = new Map(); // network → times of wrong tokens, in memory
  // Rechte-Schlüssel wie in admin-api.md: Kleinbuchstaben, Ziffern, Unterstrich, höchstens 40 Zeichen, vorne ein Buchstabe.
  for (const r of rights) if (!/^[a-z][a-z0-9_]{0,39}$/.test(r.key) || !['bool', 'number'].includes(r.type) || (r.max !== undefined && !(r.type === 'number' && typeof r.max === 'number' && Number.isFinite(r.max) && r.max >= 0))) throw new Error(`admin-api: Recht ${JSON.stringify(r.key)} passt nicht`);
  const typen = Object.fromEntries(rights.map((r) => [r.key, r.type]));
  const nachAussen = rights.map(({ key, label, type, in: drin }) => ({ key, label, type, ...(drin !== undefined && { in: drin }) }));
  const grenzen = Object.fromEntries(rights.filter((r) => r.type === 'number').map((r) => [r.key, r.max ?? Infinity]));

  /** true only with the right token, which always passes (like stats.mjs: a stranger in the same network cannot lock the dashboard out).
   *  Only wrong tokens count, per network; one that guessed wrong 10 times in 15 minutes is no longer counted further (bounded memory). */
  function darf(kopf, adresse) {
    if (!an) return false;
    const m = typeof kopf === 'string' && kopf.match(/^Bearer (\S{1,512})$/);
    if (m && timingSafeEqual(hash(m[1]), soll)) return true;
    const wo = netz(adresse), seit = jetzt() - FENSTER_MS, mal = (falsch.get(wo) || []).filter((t) => t > seit);
    if (mal.length >= FALSCH_JE_NETZ) { falsch.set(wo, mal); return false; }
    falsch.set(wo, [...mal, jetzt()]);
    if (falsch.size > 10000) falsch.delete(falsch.keys().next().value); // bounded memory
    return false;
  }
  const pruefeRechte = (x) => {
    if (x === undefined) return {};
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AdminApiFehler(400, 'rights');
    for (const [k, v] of Object.entries(x)) {
      if (!typen[k]) throw new AdminApiFehler(400, 'unknown-right');
      if (typen[k] === 'bool' ? typeof v !== 'boolean' : !(typeof v === 'number' && Number.isFinite(v))) throw new AdminApiFehler(400, 'right-type');
      if (typen[k] === 'number' && (v < 0 || v > grenzen[k])) throw new AdminApiFehler(400, 'rights'); // 0 or more, at most the app's own limit (max)
    }
    return x;
  };
  const merke = (aktion, id) => db.prepare("insert into admin_api_log (zeit, aktion, konto, wer) values (?, ?, ?, 'admin center')").run(jetzt(), aktion, id);
  const zeige = (k) => ({
    id: k.id, name: k.name ?? '', email: k.email ?? null, sign_in: k.sign_in ?? [], status: k.status, admin: !!k.admin,
    message: k.message ?? '', requested_at: iso(k.requested_at), last_active: k.last_active ?? null, rights: k.rights ?? {},
    ...(k.status === 'waiting' && ['sent', 'failed', 'off'].includes(k.owner_mail) ? { owner_mail: k.owner_mail } : {}),
    ...(typeof k.note === 'string' && oneLine(k.note) ? { note: oneLine(k.note) } : {}),
  });

  async function aktion(id, x) {
    for (const k of Object.keys(x)) if (!['action', 'expected_status', 'rights'].includes(k)) throw new AdminApiFehler(400, 'unknown-field');
    const { action, expected_status: erwartet } = x;
    if (!Object.hasOwn(VON, action)) throw new AdminApiFehler(400, 'action');
    if (!STATUS.includes(erwartet)) throw new AdminApiFehler(400, 'expected_status');
    if (x.rights !== undefined && !['approve', 'set_rights'].includes(action)) throw new AdminApiFehler(400, 'rights-not-here');
    const r = pruefeRechte(x.rights);
    // From here to the callback nothing waits: nobody can change the account in between.
    const k = konten.hole(id);
    if (!k) throw new AdminApiFehler(404, 'not-found');
    if (k.admin) throw new AdminApiFehler(403, 'admin');
    if (k.status !== erwartet) throw new AdminApiFehler(409, 'status');
    if (!VON[action].includes(k.status)) throw new AdminApiFehler(400, 'not-from-status');
    const tu = { approve: () => konten.approve(id, r), refuse: () => konten.refuse(id), block: () => konten.block(id), unblock: () => konten.unblock(id), set_rights: () => konten.setRights(id, r), delete: () => konten.remove(id) }[action];
    const erg = await tu(); // the callback changes the status before its first await
    merke(action, id); // only what succeeded
    const neu = action === 'delete' ? null : konten.hole(id);
    // approve: the host may say whether the mail "you are in" went out (sent | failed | off); anything else is left out.
    const mail = action === 'approve' && ['sent', 'failed', 'off'].includes(erg?.mail) ? { mail: erg.mail } : {};
    return { ok: true, id: neu ? zeige(neu).id : id, ...(neu && { account: zeige(neu) }), ...mail }; // id: die ab jetzt gültige (hier unverändert)
  }

  /** POST /invitations and /invitations/<id> (admin-api.md, "Invitations"). Fields checked here, the rest in einladung.mjs. */
  async function einladung(id, x) {
    if (id === null) {
      for (const k of Object.keys(x)) if (!['email', 'name', 'rights'].includes(k)) throw new AdminApiFehler(400, 'unknown-field');
      const r = pruefeRechte(x.rights), a = await einladungen.lade({ email: x.email, name: x.name, rights: r });
      merke('invite', a.id);
      return a;
    }
    for (const k of Object.keys(x)) if (k !== 'action') throw new AdminApiFehler(400, 'unknown-field');
    if (!['revoke', 'resend'].includes(x.action)) throw new AdminApiFehler(400, 'action');
    const a = await einladungen.aendere(id, x.action);
    merke(`invitation-${x.action}`, id);
    return a;
  }

  return {
    an,
    /** null: not a route of this interface. Otherwise { status, json }; every wrong case is 404, so nobody learns that it exists. */
    async behandle({ methode, pfad, kopf, adresse, lies, query = new URLSearchParams() }) {
      if (pfad !== '/api/admin-api/accounts' && !pfad.startsWith('/api/admin-api/')) return null;
      if (!darf(kopf, adresse)) return { status: 404, json: { error: 'not-found' } };
      try {
        for (const w of weitere) { const x = await w({ methode, pfad, query, lies: () => lies(BODY_MAX), merke }); if (x) return x; }
        if (methode === 'GET' && pfad === '/api/admin-api/accounts') {
          const alle = konten.liste(), sortiert = [...alle.filter((k) => k.status === 'waiting'), ...alle.filter((k) => k.status !== 'waiting')];
          return { status: 200, json: { version: 1, app, rights: nachAussen, accounts: sortiert.slice(0, HOECHSTENS).map(zeige), ...(alle.length > HOECHSTENS && { truncated: true }), ...(einladungen && { invitations: einladungen.liste() }) } };
        }
        const e = einladungen && methode === 'POST' && pfad.match(/^\/api\/admin-api\/invitations(?:\/([A-Za-z0-9_-]{1,64}))?$/);
        if (e) return { status: 200, json: await einladung(e[1] ?? null, await lies(BODY_MAX)) };
        const m = pfad.match(/^\/api\/admin-api\/accounts\/([A-Za-z0-9_-]{1,64})$/);
        if (m && methode === 'POST') return { status: 200, json: await aktion(m[1], await lies(BODY_MAX)) };
        return { status: 404, json: { error: 'not-found' } };
      } catch (e) {
        if (e instanceof AdminApiFehler) return { status: e.status, json: { error: e.message } };
        // the host's own errors (body too big: 413, broken JSON: 400; an account gone meanwhile: 404)
        if (e?.status && e.status < 500) return { status: e.status, json: { error: e.status === 404 ? 'not-found' : e.message } };
        throw e;
      }
    },
    /** Hourly: the action list keeps 90 days. */
    raeume: () => db.prepare('delete from admin_api_log where zeit < ?').run(jetzt() - LOG_TAGE * 864e5),
  };
}

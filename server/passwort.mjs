// Passwords for e-mail accounts, the same in every Node app (himbeersche/docs/agents/sign-in.md, "Rules"). Standard library only.
// Copy this file unchanged. The host app provides:
//   - where the hash is stored (one text column per account, null = no password yet) and the account's address;
//   - its own name(s) for the rule list (bauePasswort({ namen: ['myapp'] })), the network of a client IP (IPv6 as /64) for the limits,
//     and whether the browser signed in with this address before (a device cookie; it skips the slowdown of a full total).
// What is here: scrypt hash with its own salt and the parameters beside it (N=2^15, r=8, p=3, about 32 MB), at most 2 hashes at a time
// (a queue, so a small server does not run out of memory), a dummy hash for unknown accounts so answer and time are the same,
// the rules (10 to 128 characters, not the address, not the app's name, not a common password) and the limits for wrong passwords
// (per address and IP together, per IP, at most 2 checks at a time per IP, counted before the hash; a full total only slows down;
// never per address alone, so strangers cannot lock anybody out). All in memory.
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

export const MIN = 10, MAX = 128;
export const PARAMS = { N: 2 ** 15, r: 8, p: 3 };
const LAENGE = 32, SALZ = 16;

/** The most common passwords of 10 or more characters (shorter ones fail the length rule anyway). Compared in lower case. */
export const HAEUFIG = new Set([
  '1234567890', '0123456789', '0987654321', '12345678910', '123456789a', 'a123456789', '1234567890a', '12345678900', '1111111111', '0000000000',
  '1q2w3e4r5t', '1q2w3e4r5t6y', '1qaz2wsx3edc', 'qwertyuiop', 'qwertzuiop', 'qwerty1234', 'qwertz1234', 'qwerty12345', 'qwertz12345', 'qwerty123456',
  'asdfghjkl1', 'asdfghjkl;', 'yxcvbnm123', 'zxcvbnm123', 'password12', 'password123', 'password1234', 'password12345', 'passwort12', 'passwort123',
  'passwort1234', 'passwort12345', 'iloveyou12', 'iloveyou123', 'ichliebedich', 'ichliebedich1', 'hallo12345', 'hallohallo', 'hallo123456', 'schatz1234',
  'fussball123', 'fussball1234', 'football123', 'baseball123', 'letmein123', 'welcome123', 'welcome1234', 'willkommen', 'willkommen1', 'willkommen123',
  'administrator', 'admin12345', 'admin123456', 'changeme123', 'trustno1234', 'sunshine123', 'princess123', 'dragon12345', 'monkey12345', 'superman123',
  'abcdefghij', 'abcdefghijk', 'abcd123456', 'abc1234567', 'aaaaaaaaaa', 'qwertyqwerty', 'passwortpasswort', 'passwordpassword', 'geheim1234', 'geheim12345',
  'sommer2025', 'sommer2026', 'sommer2027', 'winter2025', 'winter2026', 'winter2027', 'summer2025', 'summer2026', 'summer2027', 'deutschland',
  'deutschland1', 'starwars123', 'pokemon1234', 'computer123', 'internet123', 'michael123', 'jennifer123', 'master12345', 'killer12345', 'freedom123',
  'whatever123', 'qazwsxedc123', 'mustang123', 'shadow12345', 'charlie123', 'loveyou123', 'test123456', 'testtest12', '1234qwer', '12345qwert',
]);

/** Why a new password is not taken, or null. adresse: the account's address; namen: the app's names (in any case). */
export function regelFehler(pw, { adresse = '', namen = [] } = {}) {
  if (typeof pw !== 'string') return 'passwort-kurz';
  const n = [...pw].length;
  if (n < MIN) return 'passwort-kurz';
  if (n > MAX) return 'passwort-lang';
  const k = pw.trim().toLowerCase(), a = String(adresse).trim().toLowerCase();
  if (a && (k === a || k === a.split('@')[0])) return 'passwort-adresse';
  if (namen.some((x) => x && k.includes(String(x).toLowerCase()))) return 'passwort-name';
  if (HAEUFIG.has(k) || new Set(k).size === 1) return 'passwort-haeufig';
  return null;
}

/** bauePasswort({ params?, gleichzeitig?, warteschlange?, frei? }): params only smaller in tests; stored hashes keep their own.
 *  Two queues: `vorrang` (a browser that signed in with this address before, a session, a new password after a proven code) goes first
 *  and may use all `warteschlange` places; everything else only `frei` of them, so strangers cannot fill the queue for known people. */
export function bauePasswort({ params = PARAMS, gleichzeitig = 2, warteschlange = 50, frei = 30 } = {}) {
  let laeuft = 0;
  const vorne = [], hinten = [];
  const weiter = () => { if (laeuft < gleichzeitig && (vorne.length || hinten.length)) { laeuft++; (vorne.length ? vorne : hinten).shift()(); } };
  /** scrypt, höchstens `gleichzeitig` zugleich. Eine volle Warteschlange wirft { code: 'passwort-beschaeftigt' }. */
  const rechne = (pw, salz, { N, r, p }, vorrang = false) => {
    const voll = vorrang ? vorne.length + hinten.length >= warteschlange : hinten.length >= Math.min(frei, warteschlange);
    if (voll) return Promise.reject(Object.assign(new Error('passwort-beschaeftigt'), { code: 'passwort-beschaeftigt' }));
    return new Promise((ok, nein) => {
      (vorrang ? vorne : hinten).push(() => scrypt(String(pw).normalize('NFC'), salz, LAENGE, { N, r, p, maxmem: 128 * N * r * 2 + 1024 * 1024 }, (e, x) => { laeuft--; weiter(); if (e) nein(e); else ok(x); }));
      weiter();
    });
  };
  const kodiere = ({ N, r, p }, salz, h) => `scrypt$${N}$${r}$${p}$${salz.toString('base64')}$${h.toString('base64')}`;
  const lies = (s) => {
    const m = typeof s === 'string' && s.match(/^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/);
    if (!m) return null;
    const [N, r, p] = [m[1], m[2], m[3]].map(Number);
    if (N < 2 || N > 2 ** 20 || (N & (N - 1)) || r < 1 || r > 32 || p < 1 || p > 16) return null;
    return { params: { N, r, p }, salz: Buffer.from(m[4], 'base64'), h: Buffer.from(m[5], 'base64') };
  };
  let attrappe = null; // the dummy: a real hash with today's params, made once
  const dummy = () => (attrappe ??= (async () => { const salz = randomBytes(SALZ); return kodiere(params, salz, await rechne(randomBytes(16).toString('hex'), salz, params)); })().catch((e) => { attrappe = null; throw e; }));

  return {
    /** The text to store. Always with priority: a new password only comes after a proven code or from a session. */
    async hashe(pw) { const salz = randomBytes(SALZ); return kodiere(params, salz, await rechne(pw, salz, params, true)); },
    /** true only if pw fits gespeichert. Without a stored hash (unknown address, no password) it works on the dummy and gives false.
     *  vorrang: a known browser or a session (see above). */
    async pruefe(pw, gespeichert, { vorrang = false } = {}) {
      const x = lies(gespeichert), echt = !!x, z = x || lies(await dummy());
      const h = await rechne(typeof pw === 'string' ? pw : '', z.salz, z.params, vorrang);
      return timingSafeEqual(h, z.h.length === h.length ? z.h : Buffer.alloc(h.length)) && echt;
    },
    /** For tests and the start: makes the dummy now, so the first sign-in is not faster. */
    bereit: () => dummy().then(() => {}),
  };
}

/** Limits for wrong passwords, in memory: per address and network together, per network, in total (all in the window), and at most
 *  `zugleichJeNetz` checks running per network. Every check is counted BEFORE the hash, so a burst cannot run past the limits or fill
 *  the shared hash queue; a right password takes its own count back and clears the pair. Never per address alone.
 *  A full total does not refuse anybody (strangers could lock everybody out): each check then waits `langsamMs` first, except in a browser
 *  that already signed in with this address (bekannt: the host's device cookie). It is logged once, with the number only.
 *  IPv6 networks (/64) also count together per /48 (`jeBreit`), since one /48 holds 65536 of them. While the total is full, at most
 *  `fremdZugleich` checks from unknown browsers run (or wait) at once in all; more get "too many" at once, so sleeping checks stay few.
 *  Defaults: 5 per pair, 20 per network, 60 per /48, 300 in total in 15 minutes, 2 at a time per network, 20 unknown at a time when full,
 *  1 s slower. Keys are hashed, no address as text. */
export function baueBremse({ jePaar = 5, jeNetz = 20, jeBreit = 60, gesamt = 300, fensterMs = 15 * 60e3, zugleichJeNetz = 2, fremdZugleich = 20, langsamMs = 1000, jetzt = Date.now, log = () => {} } = {}) {
  const paare = new Map(), netze = new Map(), breite = new Map(), laufend = new Map();
  let alle = [], gemeldet = false, fremd = 0, geputzt = 0;
  const schluessel = (adresse, netz) => createHash('sha256').update(`${String(adresse).toLowerCase()}\n${netz}`).digest('base64');
  const breit = (netz) => (String(netz).endsWith('::/64') ? `${String(netz).split(':').slice(0, 3).join(':')}::/48` : null);
  // Höchstens einmal je Sekunde, damit viele Anfragen nicht jedes Mal alle Listen durchgehen.
  const putze = () => {
    const t = jetzt(); if (t >= geputzt && t - geputzt < 1000) return; geputzt = t; // die Uhr kann zurückspringen (E3)
    // Einträge "aus der Zukunft" (die Uhr sprang zurück) gelten als jetzt (Befund F2): sie zählen weiter, aber nur noch ein Fenster lang.
    const seit = t - fensterMs, jetztig = (x) => Math.min(x, t);
    alle = alle.map(jetztig).filter((x) => x > seit);
    for (const m of [paare, netze, breite]) for (const [k, v] of m) { const b = v.map(jetztig).filter((x) => x > seit); if (b.length) m.set(k, b); else m.delete(k); }
  };
  const zahl = (m, k) => (m.get(k) || []).length;
  const dazu = (m, k, t) => m.set(k, [...(m.get(k) || []), t]);
  const ohne = (liste, t) => { const i = liste.indexOf(t); if (i >= 0) liste.splice(i, 1); };
  return {
    /** Before one check. null: answer "too many" at once, without checking. Otherwise { warte, ende }: wait `warte` ms, check,
     *  then call ende(true) for the right password, ende(false) for a wrong one, ende(null) if no check happened (busy); once. */
    beginne(adresse, netz, { bekannt = false } = {}) {
      putze();
      const k = schluessel(adresse, netz), n = laufend.get(netz) || 0, b = breit(netz);
      if (n >= zugleichJeNetz || zahl(netze, netz) >= jeNetz || zahl(paare, k) >= jePaar || (b && zahl(breite, b) >= jeBreit)) return null;
      const voll = alle.length >= gesamt, langsam = voll && !bekannt;
      if (langsam && fremd >= fremdZugleich) return null;
      if (voll && !gemeldet) { gemeldet = true; log(`passwort: Gesamtgrenze erreicht (${alle.length} Versuche in ${Math.round(fensterMs / 60e3)} Minuten), jetzt langsamer`); }
      if (alle.length < gesamt * 0.8) gemeldet = false; // erst deutlich darunter wieder melden
      const t = jetzt(); alle.push(t); dazu(netze, netz, t); dazu(paare, k, t); if (b) dazu(breite, b, t); laufend.set(netz, n + 1);
      if (langsam) fremd++;
      let fertig = false;
      return {
        warte: langsam ? langsamMs : 0,
        vorrang: bekannt,
        ende(ok) {
          if (fertig) return; fertig = true;
          const m = (laufend.get(netz) || 1) - 1; if (m) laufend.set(netz, m); else laufend.delete(netz);
          if (langsam) fremd--;
          if (ok === false) return;
          ohne(alle, t); const x = netze.get(netz); if (x) { ohne(x, t); if (!x.length) netze.delete(netz); }
          if (b) { const w = breite.get(b); if (w) { ohne(w, t); if (!w.length) breite.delete(b); } }
          if (ok) paare.delete(k); else { const y = paare.get(k); if (y) { ohne(y, t); if (!y.length) paare.delete(k); } }
        },
      };
    },
    sekunden: Math.ceil(fensterMs / 1000),
  };
}

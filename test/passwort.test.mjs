// passwort.mjs: hash, check, queue, rules, limits. App-free, so other Node apps copy it with the module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bauePasswort, baueBremse, regelFehler, PARAMS, HAEUFIG } from '../server/passwort.mjs';

const KLEIN = { N: 2 ** 10, r: 8, p: 1 };

test('hash: scrypt with the real parameters beside it, own salt, verifies only the right password', async () => {
  const pw = bauePasswort();
  const h = await pw.hashe('Kirschbaum im Hof');
  assert.match(h, new RegExp(`^scrypt\\$${PARAMS.N}\\$8\\$3\\$[A-Za-z0-9+/=]{24}\\$[A-Za-z0-9+/=]{44}$`));
  assert.equal(PARAMS.N, 32768); assert.notEqual(h, await pw.hashe('Kirschbaum im Hof'), 'own salt');
  assert.equal(await pw.pruefe('Kirschbaum im Hof', h), true);
  assert.equal(await pw.pruefe('kirschbaum im Hof', h), false);
});
test('stored params win: a hash made with other params still verifies', async () => {
  const alt = await bauePasswort({ params: KLEIN }).hashe('ein langes Passwort');
  assert.equal(await bauePasswort({ params: { N: 2 ** 11, r: 8, p: 1 } }).pruefe('ein langes Passwort', alt), true);
});
test('no hash (unknown address, no password) or broken text: false after a similar time', async () => {
  const pw = bauePasswort({ params: { N: 2 ** 13, r: 8, p: 1 } }), h = await pw.hashe('ein langes Passwort');
  await pw.bereit();
  const zeit = async (f) => { const t = process.hrtime.bigint(); await f(); return Number(process.hrtime.bigint() - t) / 1e6; };
  const echt = [], leer = [];
  for (let i = 0; i < 5; i++) { echt.push(await zeit(() => pw.pruefe('falsches Passwort', h))); leer.push(await zeit(() => pw.pruefe('falsches Passwort', null))); }
  for (const x of [null, '', 'scrypt$3$8$1$AAAA$AAAA', 'bcrypt$...', 'scrypt$1048577$8$1$AAAA$AAAA']) assert.equal(await pw.pruefe('ein langes Passwort', x), false, String(x));
  const m = (a) => a.sort((x, y) => x - y)[2];
  assert.ok(m(leer) > m(echt) / 3 && m(leer) < m(echt) * 3, `${m(echt)} vs ${m(leer)} ms`);
});
test('at most 2 at a time, and a full queue says so instead of growing', async () => {
  const pw = bauePasswort({ params: KLEIN, gleichzeitig: 2, warteschlange: 3 });
  const alle = Array.from({ length: 6 }, () => pw.hashe('ein langes Passwort').then(() => 'ok', (e) => e.code));
  const r = await Promise.all(alle);
  assert.equal(r.filter((x) => x === 'ok').length, 5, r.join()); // 2 run at once + 3 wait
  assert.equal(r.filter((x) => x === 'passwort-beschaeftigt').length, 1);
});
test('rules: 10 to 128 characters (not bytes), not the address, not the app name, not common', () => {
  const o = { adresse: 'Ada.Lovelace@example.org', namen: ['foerdertopf', 'fördertopf'] };
  assert.equal(regelFehler('kurz', o), 'passwort-kurz'); assert.equal(regelFehler(12345678901, o), 'passwort-kurz');
  assert.equal(regelFehler('äöüäöüäöü', o), 'passwort-kurz', '9 characters, 18 bytes');
  assert.equal(regelFehler('ä'.repeat(9) + 'b', o), null);
  assert.equal(regelFehler('x'.repeat(129), o), 'passwort-lang'); assert.equal(regelFehler('xy'.repeat(64), o), null);
  assert.equal(regelFehler('ada.lovelace@example.org', o), 'passwort-adresse'); assert.equal(regelFehler('ada.lovelace', o), 'passwort-adresse');
  assert.equal(regelFehler('MeinFördertopf!', o), 'passwort-name'); assert.equal(regelFehler('foerdertopf2027', o), 'passwort-name');
  for (const x of ['1234567890', 'Passwort123', 'QWERTZUIOP', 'aaaaaaaaaaaa']) assert.equal(regelFehler(x, o), 'passwort-haeufig', x);
  assert.equal(regelFehler('Kirschbaum im Hof', o), null); assert.equal(regelFehler('mit "allen" Zeichen <&> 🙂', o), null);
  assert.ok(HAEUFIG.size >= 80); for (const x of HAEUFIG) assert.ok([...x].length >= 8, x);
});
test('limits: per address and network together, per network; never per address alone; a right password takes its count back', () => {
  const uhr = { t: 0 }, b = baueBremse({ jePaar: 3, jeNetz: 5, gesamt: 100, jetzt: () => uhr.t });
  const mal = (a, n, ok = false) => { const v = b.beginne(a, n); if (v) v.ende(ok); return v; };
  for (let i = 0; i < 3; i++) assert.ok(mal('ada@example.org', 'netz-1'));
  assert.equal(b.beginne('ada@example.org', 'netz-1'), null);
  assert.ok(mal('ada@example.org', 'netz-2'), 'Ada herself from elsewhere is not locked out');
  assert.ok(mal('bea@example.org', 'netz-1')); assert.ok(mal('cem@example.org', 'netz-1'));
  assert.equal(b.beginne('dora@example.org', 'netz-1'), null, 'per network');
  uhr.t += 15 * 60e3 + 1; assert.ok(mal('ada@example.org', 'netz-1'), 'runs out by itself');
  mal('ada@example.org', 'netz-1'); mal('ada@example.org', 'netz-1', true); mal('ada@example.org', 'netz-1'); mal('ada@example.org', 'netz-1');
  assert.ok(b.beginne('ada@example.org', 'netz-1'), 'the right one cleared the pair');
});
test('counted before the hash, at most 2 at a time per network: a burst gets "too many" at once; busy (null) gives the count back', () => {
  const b = baueBremse({ jePaar: 5, jeNetz: 20, zugleichJeNetz: 2 });
  const burst = Array.from({ length: 50 }, () => b.beginne('ada@example.org', 'netz-1'));
  assert.equal(burst.filter(Boolean).length, 2);
  assert.ok(b.beginne('ada@example.org', 'netz-2'), 'other networks are not affected');
  burst[0].ende(false); burst[1].ende(null); burst[1].ende(false); // ende counts once
  const x = []; for (let i = 0; i < 10; i++) { const v = b.beginne('ada@example.org', 'netz-1'); x.push(!!v); v?.ende(false); }
  assert.deepEqual(x, [true, true, true, true, false, false, false, false, false, false], 'pair: 1 wrong + 4 more = 5; the busy one did not count');
});
test('a full total does not refuse: it slows down, except for a browser that signed in with the address before; logged once, number only', () => {
  const logs = [], b = baueBremse({ jePaar: 5, jeNetz: 20, gesamt: 4, langsamMs: 700, log: (l) => logs.push(l) });
  for (let i = 0; i < 4; i++) b.beginne(`x${i}@example.org`, `netz-${i}`).ende(false);
  const v = b.beginne('ada@example.org', 'netz-9'); assert.ok(v, 'not refused'); assert.equal(v.warte, 700); v.ende(false);
  assert.equal(b.beginne('ada@example.org', 'netz-9', { bekannt: true }).warte, 0, 'known browser');
  assert.equal(b.beginne('bea@example.org', 'netz-8').warte, 700);
  assert.equal(logs.length, 1); assert.match(logs[0], /^passwort: Gesamtgrenze erreicht \(\d+ Versuche in 15 Minuten\)/); assert.ok(!/@/.test(logs[0]));
});

test('strangers fill only their part of the queue: known browsers, sessions and new passwords still get in (N1)', async () => {
  const p = bauePasswort({ params: { N: 2 ** 10, r: 8, p: 1 }, gleichzeitig: 1, warteschlange: 6, frei: 3 }), gespeichert = await p.hashe('Kirschbaum im Hof 7');
  const fremde = Array.from({ length: 6 }, () => p.pruefe('falsch falsch', gespeichert).then(() => 'ok', (e) => e.code));
  const bekannt = p.pruefe('Kirschbaum im Hof 7', gespeichert, { vorrang: true }), neu = p.hashe('Neues Passwort 2027');
  const r = await Promise.all(fremde);
  assert.ok(r.filter((x) => x === 'passwort-beschaeftigt').length >= 2, 'strangers beyond their part are refused');
  assert.equal(await bekannt, true); assert.match(await neu, /^scrypt\$/);
});

test('IPv6: networks count together per /48; when the total is full, few unknown checks wait at once (N1, N2)', () => {
  const b = baueBremse({ jePaar: 5, jeNetz: 20, jeBreit: 3, gesamt: 1000 });
  const v6 = (i) => `2001:db8:1:${i.toString(16)}::/64`;
  for (let i = 0; i < 3; i++) b.beginne(`a${i}@example.org`, v6(i)).ende(false);
  assert.equal(b.beginne('z@example.org', v6(9)), null, 'fourth /64 in the same /48');
  assert.ok(b.beginne('z@example.org', '2001:db8:2:1::/64'), 'another /48 is not affected');
  assert.ok(b.beginne('z@example.org', '198.51.100.7'), 'IPv4 has no /48');
  const logs = [], c = baueBremse({ jePaar: 5, jeNetz: 20, gesamt: 2, fremdZugleich: 2, log: (l) => logs.push(l) });
  c.beginne('x@example.org', '198.51.100.1').ende(false); c.beginne('y@example.org', '198.51.100.2').ende(false);
  const w1 = c.beginne('u1@example.org', '198.51.100.3'), w2 = c.beginne('u2@example.org', '198.51.100.4');
  assert.ok(w1.warte && w2.warte); assert.equal(c.beginne('u3@example.org', '198.51.100.5'), null, 'third unknown waiting check');
  assert.ok(c.beginne('k@example.org', '198.51.100.6', { bekannt: true }), 'a known browser still gets in');
  w1.ende(false); assert.ok(c.beginne('u3@example.org', '198.51.100.5'), 'a place is free again');
  assert.equal(logs.length, 1, 'logged once while it stays full (N3)');
});

test('the clock jumping back: entries from the "future" count as now and end one window later (E3, F2)', () => {
  const uhr = { t: 10 * 60e3 }, b = baueBremse({ jePaar: 1, jeNetz: 20, fensterMs: 60e3, jetzt: () => uhr.t });
  b.beginne('a@example.org', '198.51.100.1').ende(false);
  uhr.t = 2 * 60e3; assert.equal(b.beginne('a@example.org', '198.51.100.1'), null, 'still counted right after the jump');
  uhr.t = 3 * 60e3 + 2000; assert.ok(b.beginne('a@example.org', '198.51.100.1'), 'free one window after the jump, not only when the clock is back at 11 minutes');
});

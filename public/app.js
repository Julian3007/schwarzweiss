// The page: no framework, no build step. Every text from people goes in as text, never as HTML (h() only makes text nodes).
import { t, lang, setLang, firstLang, LANGS } from './i18n.js';
import { createAccess } from './access.js';
import { createPush } from './push.js';

const S = { user: null, ways: null, list: null, game: null, target: null, drafts: {}, ask: false, offline: false, open: {}, help: null, query: '', settings: null, sheet: false, marking: false, edit: false, on: false, fresh: {}, seen: {}, partied: {} };
const LEVELS = ['easy', 'medium', 'hard']; // of the computer players
const root = document.getElementById('app');

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'vars') { for (const [n, x] of Object.entries(v)) el.style.setProperty(`--${n}`, x); } // the CSP forbids style attributes, not this
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'open') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

// ---- server ----
async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  } catch { throw new Error('offline'); }
  const out = await res.json().catch(() => ({}));
  if (res.ok) return out;
  if (res.status === 401 && S.user) { clear(); whoAmI(); }
  throw new Error(`err:${out.error || 'server'}`);
}
let toastTimer;
function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text; el.className = 'on';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = ''; }, 4000);
}
/** Does something once at a time and shows what went wrong. */
let busy = false;
async function act(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (err) { toast(t(err.message)); } finally { busy = false; }
}

let stream = null;
function startStream() {
  if (stream) return;
  stream = new EventSource('/api/events');
  // After a gap something may have been missed: load what is on the screen again.
  stream.onopen = () => { S.offline = false; refresh(); };
  stream.onerror = () => {
    S.offline = true; render();
    // Closed for good (session over, server restarted): look who we are and try again.
    if (stream?.readyState === EventSource.CLOSED) { stopStream(); setTimeout(whoAmI, 4000); }
  };
  stream.onmessage = (e) => {
    const { game } = JSON.parse(e.data);
    const id = route().id;
    if (id ? game === id : route().page === 'home') refresh();
  };
}
function stopStream() { stream?.close(); stream = null; }
async function whoAmI() {
  try {
    const me = await api('GET', '/me');
    if (S.user && S.user.id !== me.user?.id) clear();
    S.user = me.user; S.ways = me.ways || null; S.offline = false;
  } catch { S.offline = true; render(); setTimeout(whoAmI, 4000); return; }
  if (approved()) { startStream(); push.load(); }
  await enter();
  if (S.ways?.demo) access.loadDemo();
}
const approved = () => S.user?.access === 'approved';
/** Signed out, session over or the account gone: nothing of this person stays in the browser. */
function clear() {
  for (const k of ['sw.notes', 'sw.chat', 'sw.join']) localStorage.removeItem(k);
  stopStream(); access.clear();
  Object.assign(S, { user: null, list: null, game: null, drafts: {}, settings: null, open: {}, seen: {}, fresh: {}, partied: {}, on: false, sheet: false, target: null });
}
async function left() {
  await push.forget();
  clear();
  history.replaceState(null, '', '#/');
  await whoAmI();
}
/** The code of a game somebody was sent. It is kept for a week, because getting in can take a while. */
function joinCode() {
  const inAddress = location.hash.match(/^#join=([\w-]+)$/)?.[1];
  if (inAddress) { if (!approved()) localStorage.setItem('sw.join', JSON.stringify({ code: inAddress, at: Date.now() })); return inAddress; }
  const kept = stored('sw.join');
  return kept.code && Date.now() - kept.at < 7 * 864e5 ? kept.code : null;
}

// ---- where we are: #/ #/new #/help #/help/<section> #/account #/game/<id>, and links #join=<code>, #invitation=<token>, #nc=<what went wrong> ----
function route() {
  const [, page = '', arg = ''] = location.hash.split('/');
  if (page === 'game' && /^\d+$/.test(arg)) return { page, id: Number(arg) };
  return { page: ['new', 'help', 'account'].includes(page) ? page : 'home', arg };
}
const go = (hash) => { if (location.hash === hash) enter(); else location.hash = hash; };
async function enter() {
  const invitation = location.hash.match(/^#invitation=([\w-]+)$/)?.[1];
  if (invitation) {
    if (!approved()) return access.open(invitation);
    history.replaceState(null, '', '#/'); toast(t('invitation.inside'));
  }
  const nc = location.hash.match(/^#nc=(group|error|too-many|paused|refused)$/)?.[1];
  if (nc) { history.replaceState(null, '', '#/'); if (!S.user) access.fail(`nc.${nc}`); }
  const code = joinCode();
  if (!approved()) return render();
  if (code) {
    localStorage.removeItem('sw.join');
    history.replaceState(null, '', '#/');
    try { const { id } = await api('POST', '/join', { code }); history.replaceState(null, '', `#/game/${id}`); } catch (err) { toast(t(err.message)); }
  }
  const { page, id } = route();
  if (id !== S.game?.id) { S.game = null; S.target = null; S.ask = false; S.on = false; S.sheet = false; S.marking = false; S.edit = false; }
  if (page !== 'help') S.query = '';
  window.scrollTo(0, 0);
  if (page === 'account') access.loadAccount();
  if (page === 'help') S.help = { lang, items: await fetch(`/help/${lang}.json`).then((r) => r.json()).catch(() => []) };
  render();
  await refresh();
}
let asked = 0;
async function refresh() {
  if (!approved()) return;
  const { page, id } = route();
  const n = ++asked;
  try {
    if (id) {
      const game = await api('GET', `/games/${id}${document.hidden ? '' : '?look=1'}`);
      if (n !== asked || route().id !== id) return; // a newer answer is on its way
      noteFresh(S.game, game);
      if (S.on && !game.after) { S.on = false; if (S.game?.after && game.guesses.at(-1)?.by === game.me && game.guesses.at(-1).black === game.length) toast(t('after.found')); }
      S.game = game;
    } else if (page === 'home') {
      const list = await api('GET', '/games');
      if (n !== asked) return;
      S.list = list;
    }
    render();
  } catch (err) {
    if (err.message === 'offline' || n !== asked) return;
    toast(t(err.message));
    if (id && route().id === id) go('#/');
  }
}
window.addEventListener('hashchange', enter);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (S.user && !approved()) whoAmI(); else refresh(); } });
setInterval(() => { if (S.user && !approved() && !document.hidden && !document.querySelector('.access')) whoAmI(); }, 30000); // approved meanwhile?

// ---- pieces ----
const upper = (s) => s.normalize('NFC').replace(/ß/g, 'ẞ').toUpperCase();
const botName = (name) => name.replace('Computer', t('computer'));
const nameOf = (p) => (p?.bot ? botName(p.name) : p?.name ?? t('someone'));
const button = (label, onclick, cls = '', more = {}) => h('button', { type: 'button', class: cls, onclick, ...more }, label);
const ICONS = {
  back: 'M15 5l-7 7 7 7', help: 'M9 9a3 3 0 1 1 4.2 2.8c-.8.4-1.2 1-1.2 1.9M12 17.4v.1', close: 'M6 6l12 12M18 6L6 18', chat: 'M4 5h16v11H10l-4 4v-4H4z',
  pen: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3', del: 'M9 6h11v12H9l-6-6zM12 10l4 4M16 10l-4 4', link: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1',
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path'); p.setAttribute('d', ICONS[name]); svg.append(p);
  return svg;
}
const iconButton = (name, label, onclick, more = {}) => button(icon(name), onclick, 'icon', { 'aria-label': label, title: label, ...more });
const iconLink = (name, label, href) => h('a', { class: 'icon', href, 'aria-label': label, title: label }, icon(name));

/** A stone. Every player is one, black and white in turn, with the first letter of the name. */
const stone = (kind, text = '', more = {}) => h('i', { class: `stone ${kind}`, 'aria-hidden': 'true', ...more }, text);
/** Several computer players: C, C2, C3. */
const initial = (name) => { const bot = /^Computer(?: (\d))?$/.exec(name); return bot ? t('computer')[0] + (bot[1] ?? '') : [...(name ?? '?')][0].toUpperCase(); };
const avatar = (name, i, cls = '') => stone(`${i % 2 ? 'white' : 'black'} ${cls}`, initial(name));

/** t0: when a new guess came in; its tiles turn over and its stones drop, also if the page is drawn again meanwhile. */
const since = (t0) => (t0 ? { t: `${t0 - Date.now()}ms` } : {});
const tiles = (word, length, cls = '', t0 = 0) => h('span', { class: `tiles ${cls}${t0 ? ' fresh' : ''}`, role: 'img', 'aria-label': word || t('hidden'), vars: { n: length, ...since(t0) } },
  Array.from({ length }, (_, i) => h('span', { class: `tile${word ? '' : ' veiled'}`, vars: { i } }, word?.[i] || '')));
const marks = (g, length, t0 = 0) => h('span', { class: `tray${t0 ? ' fresh' : ''}`, role: 'img', 'aria-label': t('marks', g), vars: { cols: length > 4 ? Math.ceil(length / 2) : 2, n: length, ...since(t0) } },
  Array.from({ length }, (_, i) => (i < g.black + g.white ? stone(i < g.black ? 'black' : 'white', '', { vars: { i } }) : h('i', { class: 'socket' }))));
const FRESH_MS = 1800;
function noteFresh(before, after) {
  if (before?.id !== after.id) return;
  const last = before.guesses.at(-1)?.id || 0;
  for (const g of after.guesses) if (g.id > last) S.fresh[g.id] = Date.now();
}
const freshOf = (id) => (Date.now() - (S.fresh[id] || 0) < FRESH_MS ? S.fresh[id] : 0);

// ---- typing: the keys on the screen or a real keyboard; no text field, so no phone keyboard covers the game ----
let typing = null; // { key, length, submit, may, show }
function typingRow({ key, length, submit, may = true }) {
  const cells = Array.from({ length }, (_, i) => h('span', { class: 'tile', vars: { i } }));
  const row = h('span', { class: 'tiles typing', role: 'img', vars: { n: length } }, cells);
  const show = () => {
    const w = [...(S.drafts[key] || '')];
    cells.forEach((c, i) => { c.textContent = w[i] || ''; c.classList.toggle('empty', !w[i]); c.classList.toggle('now', i === w.length); });
    row.setAttribute('aria-label', t('typed', { word: w.join('') || t('none') }));
    for (const el of root.querySelectorAll('[data-send]')) el.disabled = !may || w.length !== length;
  };
  typing = { key, length, submit, may, show, row };
  return row;
}
function type(c) {
  if (!typing) return;
  const w = [...(S.drafts[typing.key] || '')];
  if (c === null) w.pop(); else if (w.length < typing.length) w.push(c); else return;
  S.drafts[typing.key] = w.join('');
  typing.show();
  if (c) { const cell = typing.row.children[w.length - 1]; cell.classList.remove('pop'); void cell.offsetWidth; cell.classList.add('pop'); }
}
function sendTyped() {
  const now = typing;
  if (!now?.may) return;
  if ([...(S.drafts[now.key] || '')].length !== now.length) { now.row.classList.remove('shake'); void now.row.offsetWidth; now.row.classList.add('shake'); return; }
  act(async () => { await now.submit(S.drafts[now.key]); S.drafts[now.key] = ''; await refresh(); });
}
const sendButton = (label) => button(label, sendTyped, 'main', { 'data-send': true, 'data-key': 'send' });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.sheet) { S.sheet = false; render(); return; }
  if (!typing || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, select, textarea')) return;
  if (e.key === 'Backspace') { e.preventDefault(); type(null); } else if (e.key === 'Enter') {
    // A full word goes off also while a player's button has the focus; without one, Enter works the button as usual.
    const full = [...(S.drafts[typing.key] || '')].length === typing.length;
    if (e.target.closest?.('a, summary, aside, [data-send]') || (!full && e.target.closest?.('button'))) return;
    e.preventDefault(); sendTyped();
  } else if ([...e.key].length === 1) { const c = upper(e.key); if (/^[A-ZÄÖÜẞÑ]$/.test(c)) type(c); }
});

const ROWS = { de: ['QWERTZUIOPÜ', 'ASDFGHJKLÖÄ', 'YXCVBNMẞÑ'], en: ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM', 'ÄÖÜẞÑ'], es: ['QWERTYUIOP', 'ASDFGHJKLÑ', 'ZXCVBNM', 'ÄÖÜẞ'] };
const stored = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
const store = (key, all) => localStorage.setItem(key, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-60))));
/** noteKey: whose word the marks on the keys belong to; without it (own word) there are no marks. */
function keyboard(noteKey) {
  const all = stored('sw.notes');
  const mine = (noteKey && all[noteKey]) || {};
  const marking = noteKey && S.marking;
  const letter = (c) => button(c === 'ẞ' ? 'ß' : c, () => {
    if (!marking) return type(c);
    mine[c] = ((mine[c] || 0) + 1) % 3; all[noteKey] = mine; store('sw.notes', all); render();
  }, `key n${mine[c] || 0}`, { 'data-key': `key-${c}`, onpointerdown: hold, ...(noteKey && { 'aria-label': t(`note.${mine[c] || 0}`, { c }) }) });
  const rows = ROWS[lang];
  return h('div', { class: `keys${marking ? ' marking' : ''}` }, rows.map((r, i) => h('div', {},
    i === 2 && noteKey && button(icon('pen'), () => { S.marking = !S.marking; render(); }, 'key wide', { 'aria-label': t('key.note'), title: t('key.note'), 'aria-pressed': String(!!marking), 'data-key': 'pen', onpointerdown: hold }),
    [...r].map(letter),
    i === 2 && button(icon('del'), () => type(null), 'key wide', { 'aria-label': t('key.back'), title: t('key.back'), 'data-key': 'del', onpointerdown: hold }))),
  marking && h('p', { class: 'hint' }, t('notes.hint')));
}
const hold = (e) => e.preventDefault(); // the focus stays where it is, so that Enter still sends the guess

const fold = (key, title, count, ...kids) => h('details', { class: 'fold', open: !!S.open[key], ontoggle: (e) => { S.open[key] = e.target.open; } },
  h('summary', { 'data-key': `fold-${key}` }, h('span', {}, title), count), kids);
const top = (title, ...right) => h('header', {}, iconLink('back', t('back'), '#/'), h('h1', {}, title), h('span', { class: 'right' }, right));
const helpLink = () => iconLink('help', t('help'), '#/help');
const languages = () => h('label', { class: 'lang' }, h('span', { class: 'sr' }, t('language')),
  h('select', { 'data-key': 'lang', onchange: async (e) => { await setLang(e.target.value); enter(); } }, Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === lang }, v))));
/** The name across the edge between black and white; the big stone turns into its opposite where it crosses. */
const hero = (small) => h('div', { class: `hero${small ? ' small' : ''}` },
  h('h1', { 'aria-label': t('app') }, h('span', { 'aria-hidden': 'true' }, t('lead1')), h('span', { 'aria-hidden': 'true' }, t('lead2'))), h('i', { class: 'eclipse', 'aria-hidden': 'true' }));

// ---- pages ----
const push = createPush({ h, api, button, S, render, toast });
navigator.serviceWorker?.addEventListener('message', (e) => { if (/^#\/[\w/]*$/.test(e.data?.go)) go(e.data.go); }); // a notification was tapped
const access = createAccess({ push, h, api, button, avatar, S, render, whoAmI, left });
function signInPage() {
  const first = !S.user && access.step === 'signin';
  return [hero(!first), h('main', { class: 'page' }, first && h('p', { class: 'lead' }, t('sub')), S.user ? access.waiting() : access.signIn(), languages())];
}
const accountPage = () => [top(t('account')), h('main', { class: 'page' }, access.account())];

function gameCard(g, joinable) {
  const hot = g.yours || g.todo;
  const state = g.yours ? t('your.move') : g.todo ? t('todo') : g.status === 'lobby' ? t('waiting') : g.status === 'done' ? t(g.won ? 'over.won' : 'over') : t('running');
  const inside = [
    h('span', { class: 'heads' }, g.players.map((n, i) => avatar(n, i))),
    h('span', { class: 'what' }, h('b', {}, t(`mode:${g.mode}`)), h('span', { class: 'meta' }, h('bdi', {}, g.players.map((n, i) => (g.bots[i] ? botName(n) : n ?? t('someone'))).join(', '))),
      h('span', { class: 'meta' }, t('length.n', { n: g.length }), g.status === 'lobby' && ` · ${t('players.n', { n: g.players.length, max: g.max })}`)),
  ];
  return h('li', {}, joinable
    ? h('div', { class: 'card' }, inside, button(t('join'), () => act(async () => { await api('POST', `/games/${g.id}/join`, {}); go(`#/game/${g.id}`); }), 'main', { 'data-key': `join-${g.id}` }))
    : h('a', { class: `card${hot ? ' hot' : ''}${g.status === 'done' ? ' done' : ''}`, href: `#/game/${g.id}`, 'data-key': `g-${g.id}` }, inside, h('span', { class: 'state' }, state)));
}
function homePage() {
  const l = S.list;
  return [hero(true), h('main', { class: 'page' },
    h('a', { class: 'button main big', href: '#/new', 'data-key': 'new' }, t('new')),
    l && h('section', {}, h('h2', {}, t('mine')),
      l.mine.length ? h('ul', { class: 'cards' }, l.mine.map((g) => gameCard(g))) : h('p', { class: 'soft' }, t('mine.none'))),
    l && l.mine.some((g) => g.status !== 'done') && push.offer(),
    l && fold('open', t('open'), h('span', { class: 'count' }, String(l.open.length)), l.open.length ? h('ul', { class: 'cards' }, l.open.map((g) => gameCard(g, true))) : h('p', { class: 'soft' }, t('open.none'))),
    h('footer', {}, h('a', { href: '#/help', class: 'button' }, t('help')), languages(), h('a', { href: '#/account', class: 'button quiet' }, `${t('account')} (${S.user.name})`)))];
}

const radio = (name, v, value, set, cls, ...inside) => h('label', { class: cls }, h('input', { type: 'radio', name, value: String(v), checked: v === value, 'data-key': `${name}-${v}`, onchange: () => { set(v); render(); } }), inside);
/** What a mode is about, in stones: the last one standing, columns of points, a race to the edge. */
const PICTURES = { last: ['r', 'r', 'b', 'r'], points: ['b', 'bbb', 'bb'], race: ['w', 'b', 'w'] };
const picture = (m) => h('span', { class: `picture ${m}`, 'aria-hidden': 'true' }, PICTURES[m].map((col) => h('span', {}, [...col].map((x) => (x === 'r' ? h('i', { class: 'ring' }) : stone(x === 'b' ? 'black' : 'white'))))));
function newPage() {
  const s = S.settings ??= { mode: 'last', length: 5, max: 4, open: true, lang, computer: null };
  const set = (k) => (v) => { s[k] = v; };
  const group = (name, title, cls, ...kids) => h('section', {}, h('h2', { id: `l-${name}` }, title), h('div', { class: cls, role: 'radiogroup', 'aria-labelledby': `l-${name}` }, kids));
  return [top(t('new'), helpLink()), h('main', { class: 'page' },
    group('mode', t('mode'), 'modes', ['last', 'points', 'race'].map((m) => radio('mode', m, s.mode, set('mode'), 'mode', h('span', { class: 'face' }, picture(m), h('span', {}, h('b', {}, t(`mode:${m}`)), h('small', {}, t(`about:${m}`))))))),
    group('length', t('length.n', { n: s.length }), 'pick', h('span', { class: 'tile on' }), h('span', { class: 'tile on' }), [3, 4, 5, 6, 7, 8].map((n) => radio('length', n, s.length, set('length'), 'cell', h('span', { class: `tile face${n <= s.length ? ' on' : ''}` }, String(n))))),
    group('max', `${t('players')}: ${s.max === 2 ? '2' : `2–${s.max}`}`, 'pick', stone('black', '1'), [2, 3, 4, 5, 6].map((n) => radio('max', n, s.max, set('max'), 'cell', n <= s.max ? stone(`${n % 2 ? 'black' : 'white'} face`, String(n)) : h('i', { class: 'ring face' }, String(n))))),
    group('computer', t('computer.with'), 'switch four', [null, ...LEVELS].map((l) => radio('computer', l, s.computer, (v) => { s.computer = v; s.open = !v; }, '', h('span', { class: 'face' }, t(`computer.${l ?? 'none'}`))))),
    s.computer && h('p', { class: 'soft level' }, t(`computer.about.${s.computer}`)),
    s.mode === 'race' && group('lang', t('wordlang'), 'switch', Object.entries(LANGS).map(([k, v]) => radio('lang', k, s.lang, set('lang'), '', h('span', { class: 'face' }, v)))),
    group('open', t('who'), 'switch', [[true, t('who.open')], [false, t('who.private')]].map(([k, v]) => radio('open', k, s.open, set('open'), '', h('span', { class: 'face' }, v)))),
    button(t('create'), () => act(async () => { const { id } = await api('POST', '/games', s); S.settings = null; go(`#/game/${id}`); }), 'main big', { 'data-key': 'create' }))];
}

function leavePart(g) {
  if (g.status === 'done') return null;
  if (!S.ask) return button(t('leave'), () => { S.ask = true; render(); }, 'quiet', { 'data-key': 'leave' });
  return h('div', { class: 'ask' }, h('p', {}, t('leave.sure')),
    button(t('leave.yes'), () => act(async () => { await api('POST', `/games/${g.id}/leave`, {}); S.ask = false; go('#/'); })),
    button(t('leave.no'), () => { S.ask = false; render(); }, 'quiet', { 'data-key': 'leave' }));
}
const side = (g, p) => g.players.indexOf(p);
function lobbyPage(g) {
  const me = g.players.find((p) => p.id === g.me);
  const host = g.players.find((p) => p.id === g.host);
  const iLead = g.host === g.me;
  const ready = g.players.length > 1 && g.players.every((p) => p.ready);
  const link = `${location.origin}/#join=${g.code}`;
  const editing = g.mode !== 'race' && (!me.word || S.edit);
  return [top(t(`mode:${g.mode}`), chatButton(g), helpLink()), h('main', { class: 'page lobby' },
    h('p', { class: 'lead' }, t(`about:${g.mode}`)),
    g.mode !== 'race' && h('section', { class: 'mine' }, h('h2', {}, t('yourword')),
      editing ? [typingRow({ key: `word-${g.id}`, length: g.length, submit: async (word) => { await api('POST', `/games/${g.id}/word`, { word }); S.edit = false; } }), keyboard(null), sendButton(t('yourword.set'))]
        : [tiles(me.word, g.length), button(t('yourword.change'), () => { S.edit = true; render(); }, 'quiet', { 'data-key': 'edit' })]),
    h('section', {}, h('h2', {}, t('players'), ' ', h('span', { class: 'soft' }, t('players.n', { n: g.players.length, max: g.max }))),
      h('ul', { class: 'who' }, g.players.map((p, i) => h('li', { class: 'seat' }, avatar(p.name, i, `big${p.ready ? '' : ' unready'}`),
        h('bdi', {}, p.id === g.me ? t('you') : nameOf(p)), h('small', {}, p.bot ? t(`computer.${p.bot}`) : g.mode !== 'race' ? t(p.ready ? 'ready' : 'notready') : p.id === g.host ? t('host') : ''),
        iLead && p.id !== g.me && iconButton('close', t('sendout', { name: nameOf(p) }), () => act(async () => { await api('POST', `/games/${g.id}/remove`, { player: p.id }); await refresh(); })))),
      Array.from({ length: g.max - g.players.length }, () => h('li', { class: 'seat' }, h('i', { class: 'ring big', role: 'img', 'aria-label': t('seat.free') })))),
      g.players.length < g.max && button([icon('link'), t('invite')], async () => { try { await navigator.clipboard.writeText(link); toast(t('copied')); } catch { prompt(t('invite'), link); } }, '', { 'data-key': 'invite' }),
      iLead && g.players.length < g.max && h('div', { class: 'add', role: 'group', 'aria-label': t('computer.add') }, h('span', { class: 'soft' }, t('computer.add')),
        LEVELS.map((l) => button(t(`computer.${l}`), () => act(async () => { await api('POST', `/games/${g.id}/computer`, { level: l }); await refresh(); }), '', { 'data-key': `computer-${l}` })))),
    iLead ? h('section', {}, button(t('start'), () => act(async () => { await api('POST', `/games/${g.id}/start`, {}); await refresh(); }), 'main big', { disabled: !ready, 'data-key': 'start' }),
      !ready && h('p', { class: 'soft under' }, t(g.players.length < 2 ? 'start.few' : 'start.words')))
      : h('p', { class: 'soft' }, t('start.host', { name: nameOf(host) }))), sheet(g)];
}

// ---- the sheet with chat, skipping and leaving: from below on a phone, beside the game on a wide screen ----
const wide = matchMedia('(min-width: 64rem)');
wide.addEventListener('change', () => render());
const unread = (g) => g.chat.some((c) => c.id > (stored('sw.chat')[g.id] || 0) && c.player !== g.me);
const chatButton = (g) => iconButton('chat', unread(g) ? `${t('chat.open')} (${t('chat.new')})` : t('chat.open'), () => { S.sheet = !S.sheet; render(); }, { class: `icon chatkey${unread(g) ? ' dot' : ''}`, 'aria-expanded': String(S.sheet), 'data-key': 'chat' });
function sheet(g) {
  if (!S.sheet && !wide.matches) return null;
  if (unread(g)) { const all = stored('sw.chat'); all[g.id] = g.chat.at(-1).id; store('sw.chat', all); }
  const key = `chat-${g.id}`;
  return [h('div', { class: 'scrim', onclick: () => { S.sheet = false; render(); } }),
    h('aside', { 'aria-label': t('chat.open') },
      h('div', { class: 'grip' }, h('h2', {}, t('chat')), iconButton('close', t('close'), () => { S.sheet = false; render(); }, { 'data-key': 'close' })),
      h('ul', { class: 'chat', 'data-end': true, tabindex: '0', 'aria-label': t('chat') }, g.chat.length ? g.chat.map((c) => {
        const p = g.players.find((x) => x.id === c.player);
        return h('li', { class: c.player === g.me ? 'me' : null }, avatar(p?.name, Math.max(0, side(g, p)), 'tiny'), h('span', {}, h('b', { dir: 'auto' }, c.player === g.me ? t('you') : nameOf(p)), h('span', { dir: 'auto' }, c.text)));
      }) : h('li', { class: 'soft' }, t('chat.none'))),
      h('form', { class: 'say', onsubmit: (e) => { e.preventDefault(); if ((S.drafts[key] || '').trim()) act(async () => { await api('POST', `/games/${g.id}/chat`, { text: S.drafts[key] }); S.drafts[key] = ''; await refresh(); }); } },
        h('input', { 'data-key': key, 'aria-label': t('chat.label'), placeholder: t('chat.label'), maxlength: 300, autocomplete: 'off', value: S.drafts[key] || '', oninput: (e) => { S.drafts[key] = e.target.value; } }),
        h('button', { type: 'submit' }, t('send'))),
      leavePart(g))];
}

/** Where I look: another player's word, or my own. */
function targetOf(g) {
  if (g.mode === 'race') return null;
  const others = g.players.filter((p) => p.id !== g.me);
  if (!g.players.some((p) => p.id === S.target)) S.target = (others.find((p) => !p.found && !p.gone) || others[0]).id;
  return g.players.find((p) => p.id === S.target);
}
function rail(g) {
  const race = g.mode === 'race';
  const order = [...g.players.filter((p) => p.id !== g.me), g.players.find((p) => p.id === g.me)];
  return h('div', { class: 'rail', role: 'group', 'aria-label': t(race ? 'players' : 'target') }, order.map((p) => {
    const lastId = g.guesses.filter((x) => x.target === p.id && x.by !== g.me).at(-1)?.id || 0;
    const chosen = p.id === S.target;
    if (chosen || !(p.id in S.seen)) S.seen[p.id] = lastId;
    const news = g.status === 'playing' && lastId > S.seen[p.id];
    const under = race ? String(g.guesses.filter((x) => x.by === p.id).length) : g.mode === 'points' ? t('points.n', { n: p.score }) : p.gone ? t('gone') : p.found ? t('found') : null;
    const inside = [avatar(p.name, side(g, p), `${g.turn === p.id ? 'turn' : ''}${news ? ' news' : ''}`), h('bdi', {}, p.id === g.me ? t('you') : nameOf(p)), under && h('small', {}, under), news && h('span', { class: 'sr' }, t('news'))];
    const cls = `seat${p.found || p.gone ? ' off' : ''}${p.id === g.me ? ' self' : ''}`;
    return race ? h('div', { class: cls }, inside) : button(inside, () => { S.target = p.id; S.marking = false; render(); }, cls, { 'aria-pressed': String(chosen), 'data-key': `p-${p.id}` });
  }));
}
function board(g, guesses, last) {
  return h('ol', { class: 'board' }, guesses.map((x) => {
    const by = g.players.find((p) => p.id === x.by);
    const t0 = freshOf(x.id);
    return h('li', { class: x.black === g.length ? 'solved' : null }, h('span', { class: 'by', role: 'img', 'aria-label': t('guess.by', { name: nameOf(by) }), title: nameOf(by) }, avatar(by?.name, side(g, by), 'tiny')), tiles(x.word, g.length, '', t0), marks(x, g.length, t0));
  }), last);
}
const legend = () => h('p', { class: 'legend' }, h('span', {}, stone('black'), t('legend.black')), h('span', {}, stone('white'), t('legend.white')));

function playPage(g) {
  const race = g.mode === 'race';
  const me = g.players.find((p) => p.id === g.me);
  const target = targetOf(g);
  const own = target?.id === g.me;
  const on = g.status === 'done'; // over, but I go on guessing at the last word
  const open = race || (on ? target.id === g.last : !own && !target.found && !target.gone);
  const myTurn = race || on || g.turn === g.me;
  const turnName = nameOf(g.players.find((p) => p.id === g.turn));
  const shown = race ? g.guesses : g.guesses.filter((x) => x.target === target.id);
  const canType = open;
  const noteKey = `${g.id}-${target?.id ?? 0}`;
  const row = canType && h('li', { class: 'input' }, h('span', { class: 'by' }, avatar(me.name, side(g, me), 'tiny')),
    typingRow({ key: `guess-${noteKey}`, length: g.length, may: myTurn, submit: (w) => api('POST', `/games/${g.id}/guess`, { word: w, ...(!race && { target: target.id }) }) }));
  return [top(t(`mode:${g.mode}`), chatButton(g), helpLink()), rail(g),
    h('main', { class: 'stage', 'data-stage': noteKey, tabindex: '-1' },
      h('h2', {}, race ? t('theword') : own ? t('yourword') : t('wordof', { name: nameOf(target) })),
      own && h('div', { class: 'secret' }, tiles(me.word, g.length, 'large')),
      !shown.length && !canType && h('p', { class: 'soft' }, t('guesses.none')),
      board(g, shown, row), shown.length > 0 && shown.length < 4 && legend()),
    h('div', { class: 'dock' },
      h('div', { class: `status${myTurn ? ' yours' : ''}`, 'aria-live': 'polite' }, h('b', {}, race ? t('turn.race') : on ? t('after.status') : g.turn === g.me ? t('your.move') : t('their.move', { name: turnName })),
        g.canSkip ? button(t('skip', { name: turnName }), () => act(async () => { await api('POST', `/games/${g.id}/skip`, {}); await refresh(); }), '', { 'data-key': 'skip' }) : canType && myTurn && sendButton(t('guess'))),
      canType && keyboard(noteKey), on && button(t('after.show'), show(g), 'quiet', { 'data-key': 'show' })),
    sheet(g)];
}

const show = (g) => () => act(async () => { await api('POST', `/games/${g.id}/reveal`, {}); await refresh(); });
function donePage(g) {
  const race = g.mode === 'race';
  const target = targetOf(g);
  const winners = g.players.filter((p) => g.winners.includes(p.id));
  const names = winners.map(nameOf).join(', ');
  const won = g.winners.includes(g.me);
  const party = won && !S.partied[g.id];
  if (party) S.partied[g.id] = setTimeout(() => { S.partied[g.id] = true; }, 4500);
  const shown = race ? g.guesses : g.guesses.filter((x) => x.target === target.id);
  return [top(t(`mode:${g.mode}`), chatButton(g), helpLink()),
    won && S.partied[g.id] !== true && h('div', { class: 'rain', 'aria-hidden': 'true' }, Array.from({ length: 28 }, (_, i) => stone(i % 2 ? 'black' : 'white', '', { vars: { x: `${(i * 37) % 100}%`, d: `${(i * 173) % 1600}ms`, s: `${24 + ((i * 29) % 44)}px` } }))),
    h('main', { class: 'page result' },
      h('p', { class: `verdict${winners.length > 1 ? ' long' : ''}` }, winners.length > 1 ? t('win.shared', { names }) : won ? t('win.you') : t('win.other', { names })),
      race ? h('div', { class: 'secret' }, tiles(g.word, g.length, 'large')) : h('ul', { class: 'words', 'aria-label': t('words.all') }, g.players.map((p, i) => h('li', {}, avatar(p.name, i), h('span', {}, h('bdi', {}, p.id === g.me ? t('you') : nameOf(p)), g.mode === 'points' && h('small', {}, t('points.n', { n: p.score }))), (p.word || p.id === g.last) && tiles(p.word, g.length)))),
      g.after && h('section', { class: 'after' }, h('p', { class: 'lead' }, t('after.lead', { name: nameOf(g.players.find((p) => p.id === g.last)) })),
        button(t('after.go'), () => { S.on = true; S.target = g.last; render(); }, 'main big', { 'data-key': 'go-on' }), button(t('after.show'), show(g), 'quiet', { 'data-key': 'show' })),
      button(t(g.next ? 'again.join' : 'again'), () => act(async () => { const { id } = await api('POST', `/games/${g.id}/again`, {}); go(`#/game/${id}`); }), g.after ? 'big' : 'main big', { 'data-key': 'again' }),
      h('section', {}, h('h2', {}, t('history')), rail(g), h('p', { class: 'whose' }, race ? t('theword') : target.id === g.me ? t('yourword') : t('wordof', { name: nameOf(target) })), shown.length ? board(g, shown) : h('p', { class: 'soft' }, t('guesses.none')), shown.length > 0 && legend())),
    sheet(g)];
}

function helpPage() {
  const items = S.help?.items || [];
  const q = S.query.trim().toLowerCase();
  const hits = items.filter((s) => !q || [s.title, ...s.text].join(' ').toLowerCase().includes(q));
  const wanted = route().arg;
  const isOpen = (s) => !!q || (S.open[`h-${s.id}`] ?? s.id === wanted);
  const all = hits.length > 0 && hits.every(isOpen);
  return [top(t('help')), h('main', { class: 'page' },
    h('div', { class: 'searchrow' }, h('input', { type: 'search', 'data-key': 'q', 'aria-label': t('search'), placeholder: t('search'), value: S.query, oninput: (e) => { S.query = e.target.value; render(); } }),
      !q && button(all ? '−' : '+', () => { for (const s of items) S.open[`h-${s.id}`] = !all; render(); }, 'icon', { 'aria-label': t(all ? 'all.close' : 'all.open'), title: t(all ? 'all.close' : 'all.open'), 'data-key': 'all' })),
    h('div', {}, hits.map((s) => h('details', { class: 'fold', id: `h-${s.id}`, open: isOpen(s), ontoggle: (e) => { if (!q) S.open[`h-${s.id}`] = e.target.open; } }, h('summary', { 'data-key': `h-${s.id}` }, h('span', {}, s.title)), s.text.map((p) => h('p', {}, p))))),
    q && !hits.length && h('p', { class: 'soft' }, t('search.none')))];
}

// ---- drawing ----
/** The world we are in: black = hunting other words, white = my own word and everything around the game, win = red. */
function sceneOf() {
  const { page, id } = route();
  if (!approved() || page === 'home') return 'split';
  const g = id && S.game;
  if (!g || g.status === 'lobby') return 'white';
  if (g.status === 'done' && !S.on) return g.winners.includes(g.me) ? 'win' : 'black';
  return targetOf(g)?.id === g.me ? 'white' : 'black';
}
const COLOURS = { split: '#0a0a0b', black: '#0a0a0b', white: '#ececee', win: '#ff4b26' };
let scene = null;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let spot = [innerWidth / 2, innerHeight / 2];
document.addEventListener('pointerdown', (e) => { spot = [e.clientX, e.clientY]; }, true);
/** Changing the world: the new one grows out of the place that was touched, like a stone put down. */
function render() {
  const next = sceneOf();
  if (scene && next !== scene && document.startViewTransition && !calm.matches && !document.hidden) {
    scene = next;
    document.documentElement.style.setProperty('--x', `${spot[0]}px`); document.documentElement.style.setProperty('--y', `${spot[1]}px`);
    const v = document.startViewTransition(draw);
    for (const p of [v.ready, v.finished, v.updateCallbackDone]) p.catch(() => {});
  } else { scene = next; draw(); }
}
function draw() {
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const focus = active?.dataset.key ?? null;
  const at = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const place = (sel) => { const el = root.querySelector(sel); return el && el.scrollTop + el.clientHeight < el.scrollHeight - 30 ? el.scrollTop : null; };
  const chatAt = place('[data-end]'), stageAt = place('[data-stage]'), stageWas = root.querySelector('[data-stage]')?.dataset.stage;
  const railAt = root.querySelector('.rail')?.scrollLeft || 0;
  const { page, id } = route();
  const g = S.game;
  typing = null;
  const view = !approved() ? signInPage() : page === 'account' ? accountPage() : page === 'help' ? helpPage() : page === 'new' ? newPage() : id ? (!g ? [top(t('app'))] : g.status === 'lobby' ? lobbyPage(g) : g.status === 'done' && !S.on ? donePage(g) : playPage(g)) : homePage();
  document.documentElement.dataset.scene = sceneOf();
  document.querySelector('meta[name=theme-color]').content = COLOURS[sceneOf()];
  root.className = approved() && id && (g?.status === 'playing' || (g && S.on)) ? 'game' : 'flow';
  root.classList.toggle('sheeted', !!(approved() && id && g));
  root.replaceChildren(...[S.offline && h('p', { class: 'offline', role: 'status' }, t('offline')), ...view].flat(9).filter(Boolean));
  typing?.show();
  const mine = S.list?.mine.some((x) => x.yours) || (g?.status === 'playing' && g.turn === g.me);
  document.title = `${mine && S.user ? '● ' : ''}${t('app')}`;
  const end = root.querySelector('[data-end]');
  if (end) end.scrollTop = chatAt ?? end.scrollHeight;
  const stage = root.querySelector('[data-stage]');
  if (stage) stage.scrollTop = stageWas === stage.dataset.stage && stageAt !== null && !Object.keys(S.fresh).some((x) => freshOf(x)) ? stageAt : stage.scrollHeight;
  const r = root.querySelector('.rail'); if (r) r.scrollLeft = railAt;
  if (focus) {
    const el = root.querySelector(`[data-key="${CSS.escape(focus)}"]`);
    el?.focus({ preventScroll: true });
    if (el && at && at[0] !== null) { try { el.setSelectionRange(...at); } catch { /* not a text field */ } }
  }
}

await setLang(firstLang(), false);
await whoAmI();

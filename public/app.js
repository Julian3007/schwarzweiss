// The page: no framework, no build step. Every text from people goes in as text, never as HTML (h() only makes text nodes).
import { t, lang, setLang, firstLang, LANGS } from './i18n.js';

const S = { user: null, demo: null, list: null, game: null, target: null, drafts: {}, ask: false, offline: false, open: {}, help: null, query: '', settings: null };
const root = document.getElementById('app');

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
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
  if (res.status === 401) { S.user = null; stopStream(); render(); }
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
    S.user = me.user; S.demo = me.demo; S.offline = false;
  } catch { S.offline = true; render(); setTimeout(whoAmI, 4000); return; }
  if (S.user) { startStream(); await enter(); } else render();
}

// ---- where we are: #/ #/new #/help #/help/<section> #/game/<id>, and links #join=<code> ----
function route() {
  const [, page = '', arg = ''] = location.hash.split('/');
  if (page === 'game' && /^\d+$/.test(arg)) return { page, id: Number(arg) };
  return { page: ['new', 'help'].includes(page) ? page : 'home', arg };
}
const go = (hash) => { if (location.hash === hash) enter(); else location.hash = hash; };
async function enter() {
  const code = location.hash.match(/^#join=([\w-]+)$/)?.[1];
  if (code) {
    if (!S.user) return render(); // after signing in the link still stands in the address
    history.replaceState(null, '', '#/');
    try { const { id } = await api('POST', '/join', { code }); history.replaceState(null, '', `#/game/${id}`); } catch (err) { toast(t(err.message)); }
  }
  const { page, id } = route();
  if (id !== S.game?.id) { S.game = null; S.target = null; S.ask = false; }
  if (page !== 'help') S.query = '';
  window.scrollTo(0, 0);
  if (S.user && page === 'help') S.help = { lang, items: await fetch(`/help/${lang}.json`).then((r) => r.json()).catch(() => []) };
  render();
  await refresh();
}
let asked = 0;
async function refresh() {
  if (!S.user) return;
  const { page, id } = route();
  const n = ++asked;
  try {
    if (id) {
      const game = await api('GET', `/games/${id}`);
      if (n !== asked || route().id !== id) return; // a newer answer is on its way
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
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

// ---- pieces ----
const upper = (s) => s.normalize('NFC').replace(/ß/g, 'ẞ').toUpperCase();
const nameOf = (p) => p?.name ?? t('someone');
const button = (label, onclick, cls = '', more = {}) => h('button', { type: 'button', class: cls, onclick, ...more }, label);
const tiles = (word, length, side) => h('span', { class: `tiles ${side}`, 'aria-label': word || t('hidden'), role: 'img', style: null },
  Array.from({ length }, (_, i) => h('span', { class: word ? 'tile' : 'tile blank', 'aria-hidden': 'true' }, word?.[i] || '')));
const stones = (g, length) => h('span', { class: `tray${length > 4 ? ' wide' : ''}`, role: 'img', 'aria-label': t('marks', g) },
  Array.from({ length }, (_, i) => h('i', { class: i < g.black ? 'black' : i < g.black + g.white ? 'white' : 'none' })));

/** A row of tiles to type into: one real input lies over them, so every keyboard works. */
function entry({ key, length, side, label, submit, action }) {
  const cells = Array.from({ length }, () => h('span', { class: 'tile', 'aria-hidden': 'true' }));
  const send = h('button', { type: 'submit', class: 'main' }, action);
  const show = () => {
    const w = [...upper(S.drafts[key] || '')];
    cells.forEach((c, i) => { c.textContent = w[i] || ''; c.classList.toggle('blank', !w[i]); c.classList.toggle('now', i === Math.min(w.length, length - 1)); });
    send.disabled = w.length !== length;
  };
  const input = h('input', {
    'data-key': key, 'aria-label': `${label}, ${t('length.n', { n: length })}`, maxlength: length, autocomplete: 'off', autocorrect: 'off', autocapitalize: 'characters', spellcheck: 'false', enterkeyhint: 'send',
    value: S.drafts[key] || '', oninput: (e) => { S.drafts[key] = e.target.value; show(); },
  });
  show();
  return h('form', { class: 'entry', onsubmit: (e) => { e.preventDefault(); if (!send.disabled) act(async () => { await submit(S.drafts[key]); S.drafts[key] = ''; await refresh(); }); } },
    h('span', { class: `tiles ${side} typing` }, cells, input), send);
}
const fold = (key, title, count, ...kids) => h('details', { class: 'fold', open: !!S.open[key], ontoggle: (e) => { S.open[key] = e.target.open; if (e.target.open && key === 'chat') seenChat(); } },
  h('summary', { 'data-key': `fold-${key}` }, h('span', {}, title), count), kids);

function top(title, back) {
  return h('header', {},
    back ? h('a', { class: 'icon', href: '#/', 'aria-label': t('back'), title: t('back') }, '←') : h('span', { class: 'logo', 'aria-hidden': 'true' }, h('i', { class: 'black' }), h('i', { class: 'white' })),
    h('h1', {}, title),
    S.user && route().page !== 'help' && h('a', { class: 'icon', href: '#/help', 'aria-label': t('help'), title: t('help') }, '?'));
}
const languages = () => h('label', { class: 'lang' }, h('span', { class: 'sr' }, t('language')),
  h('select', { 'data-key': 'lang', onchange: async (e) => { await setLang(e.target.value); enter(); } }, Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === lang }, v))));

// ---- pages ----
function signInPage() {
  return [top(t('app')), h('main', { class: 'narrow' },
    h('p', { class: 'lead' }, t('sub')),
    S.demo && h('section', {}, h('h2', {}, t('demo')),
      h('div', { class: 'names' }, S.demo.map((name) => button(name, () => act(async () => { await api('POST', '/demo/sign-in', { name }); await whoAmI(); })))),
      h('p', { class: 'soft' }, t('demo.hint'))),
    languages())];
}

function gameCard(g, joinable) {
  const state = g.yours ? t(g.mode === 'race' ? 'running' : 'your.move') : g.todo ? t('todo') : g.status === 'lobby' ? t('waiting') : g.status === 'done' ? t(g.won ? 'over.won' : 'over') : t('running');
  const inside = [
    h('span', { class: 'what' }, h('b', {}, t(`mode:${g.mode}`)), h('span', { class: 'soft' }, t('length.n', { n: g.length }))),
    h('span', { class: 'people' }, h('bdi', {}, g.players.map((n) => n ?? t('someone')).join(', ')), g.status === 'lobby' && h('span', { class: 'soft' }, ` · ${t('players.n', { n: g.players.length, max: g.max })}`)),
  ];
  return joinable
    ? h('li', { class: 'card' }, h('div', { class: 'grow' }, inside), button(t('join'), () => act(async () => { await api('POST', `/games/${g.id}/join`, {}); go(`#/game/${g.id}`); }), '', { 'data-key': `join-${g.id}` }))
    : h('li', {}, h('a', { class: `card${g.status === 'done' ? ' done' : ''}`, href: `#/game/${g.id}`, 'data-key': `g-${g.id}` }, h('div', { class: 'grow' }, inside), h('span', { class: `state${g.yours || g.todo ? ' yours' : ''}` }, state)));
}
function homePage() {
  const l = S.list;
  return [top(t('app')), h('main', { class: 'narrow' },
    h('a', { class: 'button main big', href: '#/new', 'data-key': 'new' }, t('new')),
    l && [
      h('h2', {}, t('mine')),
      l.mine.length ? h('ul', { class: 'cards' }, l.mine.map((g) => gameCard(g))) : h('p', { class: 'soft' }, t('mine.none')),
      fold('open', t('open'), h('span', { class: 'count' }, String(l.open.length)), l.open.length ? h('ul', { class: 'cards' }, l.open.map((g) => gameCard(g, true))) : h('p', { class: 'soft' }, t('open.none'))),
    ],
    h('footer', {}, h('bdi', { class: 'soft' }, S.user.name), languages(), button(t('signout'), () => act(async () => { await api('POST', '/sign-out', {}); localStorage.removeItem('sw.notes'); localStorage.removeItem('sw.chat'); stopStream(); S.list = null; S.game = null; S.drafts = {}; await whoAmI(); }), 'quiet')))];
}

function choice(name, value, options, set) {
  return h('div', { class: 'choice', role: 'radiogroup', 'aria-labelledby': `l-${name}` }, options.map(([v, label, about]) => h('label', { class: about ? 'tall' : null },
    h('input', { type: 'radio', name, value: String(v), checked: v === value, 'data-key': `${name}-${v}`, onchange: () => { set(v); render(); } }),
    h('span', {}, about ? h('b', {}, label) : label, about && h('small', {}, about)))));
}
function newPage() {
  const s = S.settings ??= { mode: 'last', length: 5, max: 4, open: true, lang };
  const field = (name, key, options) => h('section', {}, h('h2', { id: `l-${name}` }, t(key)), choice(name, s[name], options, (v) => { s[name] = v; }));
  return [top(t('new'), true), h('main', { class: 'narrow' },
    field('mode', 'mode', ['last', 'points', 'race'].map((m) => [m, t(`mode:${m}`), t(`about:${m}`)])),
    field('length', 'length', [3, 4, 5, 6, 7, 8].map((n) => [n, String(n)])),
    field('max', 'max', [2, 3, 4, 5, 6].map((n) => [n, String(n)])),
    s.mode === 'race' && field('lang', 'wordlang', Object.entries(LANGS)),
    field('open', 'who', [[true, t('who.open')], [false, t('who.private')]]),
    button(t('create'), () => act(async () => { const { id } = await api('POST', '/games', s); S.settings = null; go(`#/game/${id}`); }), 'main big', { 'data-key': 'create' }))];
}

function leavePart(g) {
  if (g.status === 'done') return null;
  if (!S.ask) return button(t('leave'), () => { S.ask = true; render(); }, 'quiet', { 'data-key': 'leave' });
  return h('div', { class: 'ask' }, h('p', {}, t('leave.sure')),
    button(t('leave.yes'), () => act(async () => { await api('POST', `/games/${g.id}/leave`, {}); S.ask = false; go('#/'); })),
    button(t('leave.no'), () => { S.ask = false; render(); }, 'quiet', { 'data-key': 'leave' }));
}
function lobbyPage(g) {
  const me = g.players.find((p) => p.id === g.me);
  const host = g.players.find((p) => p.id === g.host);
  const iLead = g.host === g.me;
  const ready = g.players.length > 1 && g.players.every((p) => p.ready);
  const link = `${location.origin}/#join=${g.code}`;
  return [top(t(`mode:${g.mode}`), true), h('main', { class: 'narrow' },
    h('p', { class: 'lead' }, t(`about:${g.mode}`)),
    g.mode !== 'race' && h('section', {}, h('h2', {}, t('yourword')),
      me.word && tiles(me.word, g.length, 'light'),
      entry({ key: `word-${g.id}`, length: g.length, side: 'light', label: t('yourword'), action: t(me.word ? 'yourword.change' : 'yourword.set'), submit: (word) => api('POST', `/games/${g.id}/word`, { word }) })),
    h('section', {}, h('h2', {}, t('players'), ' ', h('span', { class: 'soft' }, t('players.n', { n: g.players.length, max: g.max }))),
      h('ul', { class: 'seats' }, g.players.map((p) => h('li', {},
        h('i', { class: p.ready ? 'black' : 'none', 'aria-hidden': 'true' }),
        h('span', { class: 'grow' }, h('bdi', {}, nameOf(p)), p.id === g.me && ` (${t('you')})`, p.id === g.host && h('span', { class: 'soft' }, ` · ${t('host')}`)),
        g.mode !== 'race' && h('span', { class: 'soft' }, t(p.ready ? 'ready' : 'notready')),
        iLead && p.id !== g.me && button('×', () => act(async () => { await api('POST', `/games/${g.id}/remove`, { player: p.id }); await refresh(); }), 'icon', { 'aria-label': t('sendout', { name: nameOf(p) }), title: t('sendout', { name: nameOf(p) }) })))),
      g.players.length < g.max && button(t('invite'), async () => { try { await navigator.clipboard.writeText(link); toast(t('copied')); } catch { prompt(t('invite'), link); } }, '', { 'data-key': 'invite' })),
    iLead ? [button(t('start'), () => act(async () => { await api('POST', `/games/${g.id}/start`, {}); await refresh(); }), 'main big', { disabled: !ready, 'data-key': 'start' }),
      !ready && h('p', { class: 'soft' }, t(g.players.length < 2 ? 'start.few' : 'start.words'))]
      : h('p', { class: 'soft' }, t('start.host', { name: nameOf(host) })),
    chatPart(g), leavePart(g))];
}

// Letter notes and how far the chat was read: only in this browser.
const stored = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
function notesPart(g, target) {
  const all = stored('sw.notes');
  const key = `${g.id}-${target?.id ?? 0}`;
  const mine = all[key] || {};
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÜẞÑ'];
  return fold('notes', t('notes'), null, h('p', { class: 'soft' }, t('notes.hint')),
    h('div', { class: 'letters' }, letters.map((c) => {
      const n = mine[c] || 0;
      return button(c, () => { mine[c] = (n + 1) % 3; all[key] = mine; localStorage.setItem('sw.notes', JSON.stringify(Object.fromEntries(Object.entries(all).slice(-60)))); render(); }, `n${n}`, { 'aria-label': t(`note.${n}`, { c }), 'data-key': `note-${c}` });
    })));
}
const lastChat = (g) => g.chat.at(-1)?.id || 0;
function seenChat() {
  const g = S.game; if (!g) return;
  const all = stored('sw.chat');
  if ((all[g.id] || 0) < lastChat(g)) { all[g.id] = lastChat(g); localStorage.setItem('sw.chat', JSON.stringify(Object.fromEntries(Object.entries(all).slice(-60)))); }
}
function chatPart(g) {
  const seen = stored('sw.chat')[g.id] || 0;
  if (S.open.chat) seenChat();
  const fresh = !S.open.chat && g.chat.some((c) => c.id > seen && c.player !== g.me);
  const key = `chat-${g.id}`;
  return fold('chat', t('chat'), h('span', { class: `count${fresh ? ' fresh' : ''}` }, fresh ? t('chat.new') : String(g.chat.length)),
    h('ul', { class: 'chat', 'data-end': true, tabindex: '0', 'aria-label': t('chat') }, g.chat.length ? g.chat.map((c) => h('li', { class: c.player === g.me ? 'me' : null }, h('b', { dir: 'auto' }, nameOf(g.players.find((p) => p.id === c.player))), h('span', { dir: 'auto' }, c.text))) : h('li', { class: 'soft' }, t('chat.none'))),
    h('form', { class: 'say', onsubmit: (e) => { e.preventDefault(); if ((S.drafts[key] || '').trim()) act(async () => { await api('POST', `/games/${g.id}/chat`, { text: S.drafts[key] }); S.drafts[key] = ''; await refresh(); }); } },
      h('input', { 'data-key': key, 'aria-label': t('chat.label'), placeholder: t('chat.label'), maxlength: 300, autocomplete: 'off', value: S.drafts[key] || '', oninput: (e) => { S.drafts[key] = e.target.value; } }),
      h('button', { type: 'submit' }, t('send'))));
}

function board(g, guesses, side) {
  if (!guesses.length) return h('p', { class: 'soft empty' }, t('guesses.none'));
  return h('ol', { class: 'board', reversed: true }, [...guesses].reverse().map((x) => {
    const by = g.players.find((p) => p.id === x.by);
    return h('li', {}, tiles(x.word, g.length, side), stones(x, g.length),
      h('bdi', { class: 'by', 'aria-label': t('guess.by', { name: nameOf(by) }) }, x.by === g.me ? t('you') : nameOf(by)));
  }));
}
const legend = () => h('p', { class: 'legend soft' }, h('span', {}, h('i', { class: 'black' }), t('legend.black')), h('span', {}, h('i', { class: 'white' }), t('legend.white')));

function playPage(g) {
  const race = g.mode === 'race';
  const done = g.status === 'done';
  const me = g.players.find((p) => p.id === g.me);
  const others = g.players.filter((p) => p.id !== g.me);
  const free = (p) => !p.found && !p.gone;
  if (!race && (!S.target || !g.players.some((p) => p.id === S.target))) S.target = (others.find(free) || others[0]).id;
  const target = race ? null : g.players.find((p) => p.id === S.target);
  const own = target?.id === g.me;
  const mayGuess = !done && me.playing && (race || g.turn === g.me);
  const shown = race ? g.guesses : g.guesses.filter((x) => x.target === target.id);
  const turnName = nameOf(g.players.find((p) => p.id === g.turn));
  const winners = g.players.filter((p) => g.winners.includes(p.id));
  const banner = done
    ? (winners.length > 1 ? t('win.shared', { names: winners.map(nameOf).join(', ') }) : g.winners.includes(g.me) ? t('win.you') : t('win.other', { names: winners.map(nameOf).join(', ') }))
    : race ? t('race.move') : g.turn === g.me ? t('your.move') : t('their.move', { name: turnName });
  const word = race ? g.word : target.word;
  const status = (p) => (p.gone ? t('gone') : p.found ? t('found') : g.mode === 'points' ? t('points.n', { n: p.score }) : null);
  return [top(t(`mode:${g.mode}`), true), h('main', { class: 'play' },
    h('p', { class: `banner${mayGuess || (done && g.winners.includes(g.me)) ? ' yours' : ''}`, 'aria-live': 'polite' }, banner),
    h('div', { class: 'table' },
      !race && h('div', { class: 'targets', role: 'group', 'aria-label': t('target') }, [...others, me].map((p) => button([
        h('i', { class: p.id === g.me ? 'white' : 'black', 'aria-hidden': 'true' }), h('bdi', {}, p.id === g.me ? t('myword') : nameOf(p)),
        (status(p) || p.score > 0) && h('small', {}, [status(p), g.mode === 'points' && (p.found || p.gone) && t('points.n', { n: p.score })].filter(Boolean).join(' · ')),
      ], () => { S.target = p.id; render(); }, `${free(p) ? '' : 'off'}${g.turn === p.id ? ' turn' : ''}`, { 'aria-pressed': String(p.id === S.target), 'data-key': `p-${p.id}` }))),
      h('h2', {}, race ? t('theword') : own ? t('yourword') : t('wordof', { name: nameOf(target) })),
      word && tiles(word, g.length, own ? 'light' : 'dark'),
      mayGuess && (race || (!own && free(target))) && entry({ key: `guess-${g.id}`, length: g.length, side: 'dark', label: t('guess.label'), action: t('guess'), submit: (w) => api('POST', `/games/${g.id}/guess`, { word: w, ...(!race && { target: target.id }) }) }),
      board(g, shown, own ? 'light' : 'dark'), shown.length > 0 && legend()),
    h('aside', {},
      done && button(t(g.next ? 'again.join' : 'again'), () => act(async () => { const { id } = await api('POST', `/games/${g.id}/again`, {}); go(`#/game/${id}`); }), 'main big', { 'data-key': 'again' }),
      !done && !me.playing && h('p', { class: 'soft' }, t('out')),
      g.canSkip && me.playing && button(t('skip', { name: turnName }), () => act(async () => { await api('POST', `/games/${g.id}/skip`, {}); await refresh(); }), '', { 'data-key': 'skip' }),
      race && h('ul', { class: 'seats' }, g.players.map((p) => h('li', {}, h('bdi', { class: 'grow' }, p.id === g.me ? t('you') : nameOf(p)), h('span', { class: 'soft' }, p.gone ? t('gone') : String(g.guesses.filter((x) => x.by === p.id).length))))),
      !done && !own && notesPart(g, target), chatPart(g), leavePart(g)))];
}

function helpPage() {
  const items = S.help?.items || [];
  const q = S.query.trim().toLowerCase();
  const hits = items.filter((s) => !q || [s.title, ...s.text].join(' ').toLowerCase().includes(q));
  const wanted = route().arg;
  const isOpen = (s) => !!q || (S.open[`h-${s.id}`] ?? s.id === wanted);
  const all = hits.length > 0 && hits.every(isOpen);
  return [top(t('help'), true), h('main', { class: 'narrow' },
    h('div', { class: 'searchrow' }, h('input', { type: 'search', 'data-key': 'q', 'aria-label': t('search'), placeholder: t('search'), value: S.query, oninput: (e) => { S.query = e.target.value; render(); } }),
      !q && button(all ? '−' : '+', () => { for (const s of items) S.open[`h-${s.id}`] = !all; render(); }, 'icon', { 'aria-label': t(all ? 'all.close' : 'all.open'), title: t(all ? 'all.close' : 'all.open'), 'data-key': 'all' })),
    hits.map((s) => h('details', { class: 'fold', id: `h-${s.id}`, open: isOpen(s), ontoggle: (e) => { if (!q) S.open[`h-${s.id}`] = e.target.open; } }, h('summary', { 'data-key': `h-${s.id}` }, h('span', {}, s.title)), s.text.map((p) => h('p', {}, p)))),
    q && !hits.length && h('p', { class: 'soft' }, t('search.none')))];
}

function render() {
  const focus = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const at = focus && 'selectionStart' in document.activeElement ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const chat = root.querySelector('[data-end]');
  const chatAt = chat && chat.scrollTop + chat.clientHeight < chat.scrollHeight - 30 ? chat.scrollTop : null;
  const { page, id } = route();
  const view = !S.user ? signInPage() : page === 'help' ? helpPage() : page === 'new' ? newPage() : id ? (!S.game ? [top(t('app'), true)] : S.game.status === 'lobby' ? lobbyPage(S.game) : playPage(S.game)) : homePage();
  root.replaceChildren(...[S.offline && h('p', { class: 'offline', role: 'status' }, t('offline')), ...view].flat(9).filter(Boolean));
  const mine = S.list?.mine.some((g) => g.yours) || (S.game?.status === 'playing' && S.game.turn === S.game.me);
  document.title = `${mine && S.user ? '● ' : ''}${t('app')}`;
  const end = root.querySelector('[data-end]');
  if (end) end.scrollTop = chatAt ?? end.scrollHeight;
  if (focus) {
    const el = root.querySelector(`[data-key="${CSS.escape(focus)}"]`);
    el?.focus({ preventScroll: true });
    if (el && at && at[0] !== null) { try { el.setSelectionRange(...at); } catch { /* not a text field */ } }
  }
}

await setLang(firstLang(), false);
await whoAmI();

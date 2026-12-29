// The computer player's thinking, pure: from what its seat may see (view() in games.mjs) to a guess. No database, no clock.
// It works like a careful person: which words would have got exactly these marks? It never sees a hidden word.
import { mark } from './rules.mjs';
import { WORDS } from './words.mjs';

export const LEVELS = ['easy', 'medium', 'hard'];
/** tries: how long it searches. recall: how likely it remembers each old guess. options: fitting words it compares before it picks one.
 *  words: knows everyday words (never in a race: there the word comes from that very list). */
const SKILL = {
  easy: { tries: 12000, recall: 0.55, options: 1, words: false },
  medium: { tries: 30000, recall: 1, options: 1, words: false },
  hard: { tries: 60000, recall: 1, options: 50, words: true },
};
const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÜẞÑ'];
const CODE = new Map(LETTERS.map((c, i) => [c, i]));
const N = LETTERS.length;
const PAUSE = 1500; // tries between two breaths, so that the server can answer others meanwhile

/** How often letters stand at the start and after one another in a language, learned from the game's own words. */
const habits = {};
function habitsOf(lang) {
  if (habits[lang]) return habits[lang];
  const single = new Float64Array(N).fill(1), pair = Array.from({ length: N + 1 }, () => new Float64Array(N).fill(0.3));
  for (const word of Object.values(WORDS[lang]).flat()) {
    let before = N;
    for (const c of word) { const i = CODE.get(c); single[i]++; pair[before][i]++; before = i; }
  }
  for (const row of pair) { const sum = row.reduce((a, b) => a + b, 0); row.forEach((x, i) => { row[i] = Math.log(x / sum); }); }
  const total = single.reduce((a, b) => a + b, 0);
  let sum = 0;
  return (habits[lang] = { pair, upTo: single.map((x) => (sum += x / total)) });
}

/** Whose word next: easy takes anybody, the others the word most is known about. */
function targetFor(view, level, random) {
  const open = view.players.filter((p) => p.id !== view.me && !p.found && !p.gone);
  const known = (p) => { const about = view.guesses.filter((g) => g.target === p.id); return about.length + Math.max(0, ...about.map((g) => 2 * g.black + g.white)); };
  const best = level === 'easy' ? -1 : Math.max(...open.map(known));
  const pick = level === 'easy' ? open : open.filter((p) => known(p) === best);
  return pick[Math.floor(random() * pick.length)].id;
}

/** Yields now and then; returns { target, word }. random(): 0 up to 1. */
export function* think(view, level, random = Math.random) {
  const skill = SKILL[level];
  const race = view.mode === 'race';
  const target = race ? null : targetFor(view, level, random);
  const about = view.guesses.filter((g) => g.word && (race ? g.by === view.me : g.target === target));
  const said = new Set(about.map((g) => g.word));
  const hints = about.filter(() => random() < skill.recall);

  if (skill.words && !race) {
    const fitting = WORDS[view.lang][view.length].filter((w) => !said.has(w) && hints.every((g) => { const m = mark(g.word, w); return m.black === g.black && m.white === g.white; }));
    if (fitting.length) return { target, word: mostTelling(fitting, fitting.map(() => 1), random) };
  }
  const found = yield* search(view, hints, said, skill, random);
  if (found.length === 1) return { target, word: found[0] };
  return { target, word: mostTelling(found, found.map((w) => likely(w, view.lang)), random) };
}

const likely = (word, lang) => {
  const { pair } = habitsOf(lang);
  let before = N, sum = 0;
  for (const c of word) { const i = CODE.get(c); sum += pair[before][i]; before = i; }
  return Math.exp(sum / 2);
};
/** The word whose marks would tell the most, if one of these is the secret; on a draw the likelier one. */
function mostTelling(words, weights, random) {
  const total = weights.reduce((a, b) => a + b, 0);
  let best = null, most = -Infinity;
  for (let i = 0; i < words.length; i++) {
    const groups = new Map();
    words.forEach((w, j) => { const m = mark(words[i], w); const k = m.black * 10 + m.white; groups.set(k, (groups.get(k) || 0) + weights[j]); });
    let told = weights[i] / total + random() * 1e-3;
    for (const x of groups.values()) told -= (x / total) * Math.log2(x / total);
    if (told > most) { most = told; best = words[i]; }
  }
  return best;
}

/** Looks for words that fit all hints by changing one letter or swapping two and keeping what fits better. If nothing fits: what fits best. */
function* search(view, hints, said, skill, random) {
  const L = view.length;
  const { upTo } = habitsOf(view.lang);
  const letter = () => { if (random() < 0.25) return Math.floor(random() * N); const r = random(); const i = upTo.findIndex((x) => x >= r); return i < 0 ? N - 1 : i; };
  const G = hints.map((g) => ({ w: Array.from(g.word, (c) => CODE.get(c)), black: g.black, both: g.black + g.white }));
  const count = new Int8Array(N);
  const off = (s) => { // how far the marks would be from the real ones
    let sum = 0;
    for (const g of G) {
      let black = 0, both = 0;
      for (let i = 0; i < L; i++) count[s[i]]++;
      for (let i = 0; i < L; i++) { if (g.w[i] === s[i]) black++; if (count[g.w[i]] > 0) { count[g.w[i]]--; both++; } }
      for (let i = 0; i < L; i++) { count[s[i]] = 0; count[g.w[i]] = 0; }
      sum += Math.abs(black - g.black) + Math.abs(both - g.both);
    }
    return sum;
  };
  const text = (s) => s.map((i) => LETTERS[i]).join('');
  let s = Array.from({ length: L }, letter), cost = off(s);
  let near = null, nearCost = Infinity;
  const found = new Set();
  for (let n = 1; n <= skill.tries && found.size < skill.options; n++) {
    if (n % PAUSE === 0) yield;
    const was = [...s];
    if (random() < 0.35) { const i = Math.floor(random() * L), j = Math.floor(random() * L); [s[i], s[j]] = [s[j], s[i]]; } else s[Math.floor(random() * L)] = letter();
    const now = off(s);
    if (now > cost && random() >= Math.exp((cost - now) / 0.45)) { s = was; } else cost = now;
    if (cost < nearCost || cost === 0) {
      const w = text(s);
      if (said.has(w)) continue;
      if (cost === 0) found.add(w);
      near = w; nearCost = cost;
    }
  }
  if (found.size) return [...found];
  while (!near || said.has(near)) near = text(Array.from({ length: L }, letter));
  return [near];
}

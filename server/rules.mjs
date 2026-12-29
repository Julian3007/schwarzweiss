// The rules of the game, pure: letters, marks, whose turn, when it ends. No database, no clock.
export const MODES = ['last', 'points', 'race'];
export const LENGTH_MIN = 3, LENGTH_MAX = 8, PLAYERS_MIN = 2, PLAYERS_MAX = 6;

const KEEP = { 'A\u0308': 'Ä', 'O\u0308': 'Ö', 'U\u0308': 'Ü', 'N\u0303': 'Ñ' };
/** Capital letters without accents; Ä Ö Ü ẞ Ñ stay letters of their own. Null if anything else is in it. */
export function normalize(text) {
  if (typeof text !== 'string' || text.length > 40) return null;
  // ß first: toUpperCase() would make two letters of it.
  const s = text.trim().replace(/ß/g, 'ẞ').toUpperCase().normalize('NFD')
    .replace(/[AOU]\u0308|N\u0303/g, (x) => KEEP[x]).replace(/\p{M}/gu, '');
  return /^[A-ZÄÖÜẞÑ]+$/.test(s) ? s : null;
}

/** black: right letter, right place. white: right letter, wrong place. Every letter of the secret counts once. */
export function mark(guess, secret) {
  let black = 0;
  const left = new Map();
  const rest = [];
  for (let i = 0; i < secret.length; i++) {
    if (guess[i] === secret[i]) black++;
    else { left.set(secret[i], (left.get(secret[i]) || 0) + 1); rest.push(guess[i]); }
  }
  let white = 0;
  for (const c of rest) if (left.get(c) > 0) { white++; left.set(c, left.get(c) - 1); }
  return { black, white };
}

// Players here are { id, seat, found, gone, score, bot }: found = the word was guessed, gone = left the game, bot = a computer player.
const wordOpen = (p) => !p.found && !p.gone;
/** The one word nobody found, once a game with secret words is over; null if there is none. */
export const lastWord = (players) => players.find(wordOpen) ?? null;
export const targetsOf = (players, me) => players.filter((p) => p.id !== me.id && wordOpen(p));

/** The id of the next player who can do something (also one whose word was found: everybody guesses to the end), starting after the seat `seat`; null if nobody can. */
export function nextTurn(players, seat) {
  const order = [...players].sort((a, b) => a.seat - b.seat);
  const from = order.findIndex((p) => p.seat > seat);
  const round = from < 0 ? order : [...order.slice(from), ...order.slice(0, from)];
  return round.find((p) => !p.gone && targetsOf(players, p).length)?.id ?? null;
}

/** Null while the game goes on, else { winners: [ids], bonus: id or null } (bonus: owner of the last word nobody found, in `points`). */
export function ending(mode, players) {
  const here = players.filter((p) => !p.gone);
  const open = players.filter(wordOpen);
  if (here.length <= 1 || here.every((p) => p.bot)) return { winners: here.map((p) => p.id), bonus: null };
  if (mode === 'race' || open.length > 1) return null;
  if (mode === 'last') return { winners: open.map((p) => p.id), bonus: null };
  const bonus = open[0]?.id ?? null;
  const score = (p) => p.score + (p.id === bonus ? 1 : 0);
  const best = Math.max(...here.map(score));
  return { winners: here.filter((p) => score(p) === best).map((p) => p.id), bonus };
}

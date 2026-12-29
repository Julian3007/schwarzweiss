// Games: making, joining, setting words, guessing, chat, leaving. Every change is one transaction and checks membership
// itself. view() is the only way a game leaves the server: it decides what a player may see. Secret words of others never do.
import { randomBytes, randomInt } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { transaction } from './db.mjs';
import { countUse } from './stats.mjs';
import { MODES, LENGTH_MIN, LENGTH_MAX, PLAYERS_MIN, PLAYERS_MAX, normalize, mark, nextTurn, ending, lastWord } from './rules.mjs';
import { WORDS, WORD_LANGS } from './words.mjs';
import { LEVELS } from './computer.mjs';

const DAY = 86400000;
export const SKIP_AFTER_MS = DAY;
export const LOBBY_MS = 7 * DAY;
export const GAME_MS = 30 * DAY;
export const GAMES_MAX = 10; // unfinished ones per person
export const GUESSES_MAX = 300; // per player and game
const CHAT_MAX = 300, CHAT_KEPT = 200;

const fail = (status, code) => { throw new HttpError(status, code); };
const whole = (x, min, max) => Number.isInteger(x) && x >= min && x <= max;

/** changed(userIds, gameId): these people should load the game again. lobbyChanged(): the list of open games is different.
 *  looked(userId, gameId): this person has the game open in front of them. */
export function createGames({ db, now = Date.now, changed = () => {}, lobbyChanged = () => {}, looked = () => {}, random = randomInt }) {
  const gameRow = (id) => db.prepare('select * from games where id = ?').get(id);
  /** Computer players are called Computer, Computer 2, … in the order they came. */
  function playersOf(id) {
    const players = db.prepare('select p.*, u.name from players p left join users u on u.id = p.user_id where p.game_id = ? order by p.seat').all(id);
    players.filter((p) => p.bot).sort((a, b) => a.id - b.id).forEach((p, i) => { p.name = i ? `Computer ${i + 1}` : 'Computer'; });
    return players;
  }

  /** The game with its players, for somebody who is in it. Everybody else gets the same answer as for a game that does not exist. */
  function mine(id, userId) {
    const game = gameRow(id);
    const players = game ? playersOf(id) : [];
    const me = players.find((p) => p.user_id === userId);
    if (!me || (me.gone && game.status !== 'done')) fail(404, 'not-found');
    return { game, players, me };
  }
  const touch = (id) => db.prepare('update games set updated_at = ? where id = ?').run(now(), id);

  /** Runs a change and tells everybody concerned afterwards, never before the commit. */
  function change(fn) {
    const { id, extra = [], lobby = false, out } = transaction(db, fn);
    const users = new Set([...extra, ...playersOf(id).filter((p) => p.user_id && !p.gone).map((p) => p.user_id)]);
    changed([...users], id);
    if (lobby) lobbyChanged();
    return out ?? { id };
  }

  function insertGame(userId, { mode, length, max_players, open, lang }) {
    const busy = db.prepare("select count(*) n from players p join games g on g.id = p.game_id where p.user_id = ? and p.gone = 0 and g.status != 'done'").get(userId).n;
    if (busy >= GAMES_MAX) fail(409, 'too-many-games');
    const { lastInsertRowid } = db.prepare('insert into games (code, mode, length, max_players, open, lang, host, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomBytes(12).toString('base64url'), mode, length, max_players, open ? 1 : 0, lang, userId, now(), now());
    return Number(lastInsertRowid);
  }
  function seat(game, userId) {
    const players = playersOf(game.id);
    if (players.some((p) => p.user_id === userId)) return false;
    if (game.status !== 'lobby') fail(409, 'game-started');
    if (players.length >= game.max_players) fail(409, 'game-full');
    const busy = db.prepare("select count(*) n from players p join games g on g.id = p.game_id where p.user_id = ? and p.gone = 0 and g.status != 'done'").get(userId).n;
    if (busy >= GAMES_MAX) fail(409, 'too-many-games');
    db.prepare('insert into players (game_id, user_id, seat) values (?, ?, ?)').run(game.id, userId, Math.max(0, ...players.map((p) => p.seat)) + 1);
    touch(game.id);
    return true;
  }

  /** A computer player with a word of its own from the game's list. */
  function seatBot(id, level) {
    const game = gameRow(id), players = playersOf(id);
    if (!LEVELS.includes(level)) fail(400, 'settings');
    if (game.status !== 'lobby') fail(409, 'game-started');
    if (players.length >= game.max_players) fail(409, 'game-full');
    const taken = new Set(players.filter((p) => p.bot).map((p) => p.word));
    const words = WORDS[game.lang][game.length].filter((w) => !taken.has(w));
    db.prepare('insert into players (game_id, seat, word, bot) values (?, ?, ?, ?)').run(id, Math.max(0, ...players.map((p) => p.seat)) + 1, game.mode === 'race' ? null : words[random(words.length)], level);
    touch(id);
  }
  function addBot(userId, id, level) {
    return change(() => {
      const { game } = mine(id, userId);
      if (game.host !== userId) fail(403, 'host-only');
      seatBot(id, level);
      return { id, lobby: !!game.open };
    });
  }

  /** computer: the level of a computer player who sits down at once, or nothing. */
  function create(userId, { mode, length, max, open, lang, computer = null }) {
    if (!MODES.includes(mode) || !whole(length, LENGTH_MIN, LENGTH_MAX) || !whole(max, PLAYERS_MIN, PLAYERS_MAX) || typeof open !== 'boolean' || !WORD_LANGS.includes(lang)) fail(400, 'settings');
    return change(() => {
      const id = insertGame(userId, { mode, length, max_players: max, open, lang });
      seat(gameRow(id), userId);
      if (computer !== null) seatBot(id, computer);
      return { id, lobby: open };
    });
  }

  /** By the id for open games, by the code of the link for all. */
  function join(userId, { id, code }) {
    const game = code !== undefined
      ? typeof code === 'string' && db.prepare('select * from games where code = ?').get(code)
      : db.prepare('select * from games where id = ? and open = 1').get(id);
    if (!game) fail(404, 'not-found');
    return change(() => {
      seat(game, userId);
      return { id: game.id, lobby: !!game.open };
    });
  }

  function setWord(userId, id, text) {
    return change(() => {
      const { game, me } = mine(id, userId);
      if (game.status !== 'lobby') fail(409, 'game-started');
      if (game.mode === 'race') fail(400, 'settings');
      db.prepare('update players set word = ? where id = ?').run(checkWord(text, game.length), me.id);
      touch(id);
      return { id };
    });
  }
  function checkWord(text, length) {
    const word = normalize(text);
    if (!word) fail(400, 'word-letters');
    if (word.length !== length) fail(400, 'word-length');
    return word;
  }

  function start(userId, id) {
    return change(() => {
      const { game, players } = mine(id, userId);
      if (game.host !== userId) fail(403, 'host-only');
      if (game.status !== 'lobby') fail(409, 'game-started');
      if (players.length < PLAYERS_MIN) fail(409, 'too-few');
      if (game.mode === 'race') {
        const words = WORDS[game.lang][game.length];
        db.prepare("update games set status = 'playing', word = ?, turn_since = ? where id = ?").run(words[random(words.length)], now(), id);
      } else {
        if (players.some((p) => !p.word)) fail(409, 'words-missing');
        // Draw the order: shuffle the seats.
        const order = [...players];
        for (let i = order.length - 1; i > 0; i--) { const j = random(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
        order.forEach((p, i) => db.prepare('update players set seat = ? where id = ?').run(i + 1, p.id));
        db.prepare("update games set status = 'playing', turn = ?, turn_since = ? where id = ?").run(order[0].id, now(), id);
      }
      touch(id);
      countUse(db, 'games_started', now());
      return { id, lobby: !!game.open };
    });
  }

  /** After something changed on the board: finish the game, or give the turn to the next one if `advance`. */
  function settle(id, advance) {
    const game = gameRow(id);
    const players = playersOf(id);
    const end = ending(game.mode, players);
    if (end) return finish(id, end);
    if (game.mode !== 'race' && advance) {
      const seatNow = players.find((p) => p.id === game.turn).seat;
      db.prepare('update games set turn = ?, turn_since = ? where id = ?').run(nextTurn(players, seatNow), now(), id);
    }
  }
  function finish(id, { winners, bonus = null }) {
    countUse(db, 'games_finished', now());
    if (bonus) db.prepare('update players set score = score + 1 where id = ?').run(bonus);
    db.prepare("update games set status = 'done', turn = null, turn_since = null, winners = ?, updated_at = ? where id = ?").run(JSON.stringify(winners), now(), id);
  }

  /** The game is over, but this player has not found the last word yet and may go on, without turns. */
  const guessesOn = (game, players, me) => {
    const last = game.status === 'done' && game.mode !== 'race' ? lastWord(players) : null;
    return !!last && last.id !== me.id && !me.gone && !me.knows;
  };
  /** Enough guessing: show me the last word. */
  function reveal(userId, id) {
    return change(() => {
      const { game, players, me } = mine(id, userId);
      if (!guessesOn(game, players, me)) fail(409, 'not-playing');
      db.prepare('update players set knows = 1 where id = ?').run(me.id);
      return { id };
    });
  }

  const guess = (userId, id, what) => guessAs(() => mine(id, userId), id, what);
  /** seatOf(): { game, players, me } of who guesses. */
  function guessAs(seatOf, id, { target, word: text }) {
    return change(() => {
      const { game, players, me } = seatOf();
      const after = guessesOn(game, players, me);
      if (game.status !== 'playing' && !after) fail(409, 'not-playing');
      const race = game.mode === 'race';
      if (!race && !after && game.turn !== me.id) fail(409, 'not-your-turn');
      const victim = race ? null : players.find((p) => p.id === target && p.id !== me.id && !p.found && !p.gone);
      if (!race && !victim) fail(400, 'target');
      const word = checkWord(text, game.length);
      if (db.prepare('select count(*) n from guesses where game_id = ? and by_player = ?').get(id, me.id).n >= GUESSES_MAX) fail(429, 'too-many-guesses');
      const { black, white } = mark(word, race ? game.word : victim.word);
      db.prepare('insert into guesses (game_id, by_player, target, word, black, white, at) values (?, ?, ?, ?, ?, ?, ?)').run(id, me.id, victim?.id ?? null, word, black, white, now());
      if (!me.bot) countUse(db, 'guesses_made', now());
      const hit = black === game.length;
      touch(id);
      if (after) { // the result stands; this is only for the one who guesses
        if (hit) db.prepare('update players set knows = 1 where id = ?').run(me.id);
        return { id, out: { id, black, white } };
      }
      if (race && hit) finish(id, { winners: [me.id] });
      if (!race) {
        if (hit) {
          db.prepare('update players set found = 1 where id = ?').run(victim.id);
          db.prepare('update players set score = score + 1 where id = ?').run(me.id);
        }
        settle(id, true);
      }
      return { id, out: { id, black, white } };
    });
  }

  function skip(userId, id) {
    return change(() => {
      const { game, me } = mine(id, userId);
      if (game.status !== 'playing' || game.mode === 'race') fail(409, 'not-playing');
      if (game.turn === me.id) fail(409, 'your-turn');
      if (now() - game.turn_since < SKIP_AFTER_MS) fail(409, 'too-soon');
      settle(id, true);
      return { id };
    });
  }

  function say(userId, id, text) {
    const s = typeof text === 'string' ? text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim() : '';
    if (!s || [...s].length > CHAT_MAX) fail(400, 'chat');
    return change(() => {
      const { me } = mine(id, userId);
      db.prepare('insert into chat (game_id, player, text, at) values (?, ?, ?, ?)').run(id, me.id, s, now());
      db.prepare('delete from chat where game_id = ? and id not in (select id from chat where game_id = ? order by id desc limit ?)').run(id, id, CHAT_KEPT);
      return { id };
    });
  }

  /** me: a player of this game who goes, on their own or sent out. */
  function leaveIn({ game, players, me }) {
    const { id } = game;
    if (game.status === 'lobby') {
      db.prepare('delete from players where id = ?').run(me.id);
      db.prepare('delete from chat where game_id = ? and player = ?').run(id, me.id);
      const rest = players.filter((p) => p.id !== me.id && p.user_id); // computer players don't wait alone
      if (!rest.length) db.prepare('delete from games where id = ?').run(id);
      else if (game.host === me.user_id) db.prepare('update games set host = ? where id = ?').run(rest[0].user_id, id);
    } else {
      if (game.status !== 'playing') fail(409, 'not-playing');
      db.prepare('update players set gone = 1 where id = ?').run(me.id);
      touch(id);
      settle(id, game.turn === me.id);
    }
    return { id, extra: me.user_id ? [me.user_id] : [], lobby: !!game.open && game.status === 'lobby' };
  }
  const leave = (userId, id) => change(() => leaveIn(mine(id, userId)));

  /** The host sends somebody out of the lobby. */
  function remove(userId, id, playerId) {
    return change(() => {
      const { game, players } = mine(id, userId);
      if (game.host !== userId) fail(403, 'host-only');
      if (game.status !== 'lobby') fail(409, 'game-started');
      const other = players.find((p) => p.id === playerId && p.user_id !== userId);
      if (!other) fail(404, 'not-found');
      return leaveIn({ game, players, me: other });
    });
  }

  /** A new lobby with the same settings; everybody who presses the button lands in the same one. */
  function again(userId, id) {
    return change(() => {
      const { game, players } = mine(id, userId);
      if (game.status !== 'done') fail(409, 'not-done');
      let next = game.next_id && gameRow(game.next_id);
      if (!next) {
        next = gameRow(insertGame(userId, { ...game, open: 0 }));
        db.prepare('update games set next_id = ? where id = ?').run(next.id, id);
        seat(next, userId);
        for (const p of players) if (p.bot) seatBot(next.id, p.bot);
      }
      seat(next, userId);
      return { id, extra: playersOf(next.id).map((p) => p.user_id).filter(Boolean), out: { id: next.id } };
    });
  }

  /** What this player may see. */
  const view = (userId, id) => viewOf(mine(id, userId));
  function viewOf({ game, players, me }) {
    const { id } = game;
    const done = game.status === 'done';
    const race = game.mode === 'race';
    const after = guessesOn(game, players, me);
    const last = after ? lastWord(players).id : null; // its word stays hidden from me
    return {
      id, mode: game.mode, length: game.length, max: game.max_players, open: !!game.open, lang: game.lang, status: game.status,
      me: me.id, host: players.find((p) => p.user_id && p.user_id === game.host)?.id ?? null,
      code: game.status === 'lobby' ? game.code : null,
      turn: game.turn, turnSince: game.turn_since, now: now(),
      canSkip: game.status === 'playing' && !race && game.turn !== me.id && now() - game.turn_since >= SKIP_AFTER_MS,
      word: race && done ? game.word : null,
      after, last, winners: JSON.parse(game.winners), next: done && !!game.next_id && !!gameRow(game.next_id),
      players: players.map((p) => ({
        id: p.id, name: p.name, bot: p.bot, ready: race || !!p.word, found: !!p.found, gone: !!p.gone, score: p.score,
        word: p.id === me.id || p.found || (done && p.id !== last) ? p.word : null,
      })),
      guesses: db.prepare('select id, by_player, target, word, black, white from guesses where game_id = ? order by id').all(id)
        .map((g) => ({ id: g.id, by: g.by_player, target: g.target, word: g.by_player !== me.id && ((race && !done) || (after && g.target === last && g.black === game.length)) ? null : g.word, black: g.black, white: g.white })),
      chat: db.prepare('select id, player, text, at from chat where game_id = ? order by id').all(id).map((c) => ({ ...c })),
    };
  }

  const card = (game, userId) => {
    const players = playersOf(game.id);
    const me = players.find((p) => p.user_id === userId);
    return {
      id: game.id, mode: game.mode, length: game.length, max: game.max_players, open: !!game.open, status: game.status, updated: game.updated_at,
      ...((shown) => ({ players: shown.map((p) => p.name), bots: shown.map((p) => !!p.bot) }))(players.filter((p) => !p.gone || game.status === 'done')),
      ...(me && {
        won: JSON.parse(game.winners).includes(me.id),
        yours: game.status === 'playing' && game.turn === me.id, // never in a race: there nobody waits for anybody
        todo: game.status === 'lobby' && ((game.mode !== 'race' && !me.word) || (game.host === userId && players.length >= PLAYERS_MIN && players.every((p) => game.mode === 'race' || p.word))),
      }),
    };
  };
  /** Start page: my games (mine to act first, then the newest) and the open ones I could join. */
  function list(userId) {
    const my = db.prepare("select g.* from games g join players p on p.game_id = g.id where p.user_id = ? and (p.gone = 0 or g.status = 'done') order by g.updated_at desc limit 60").all(userId).map((g) => card(g, userId));
    const rank = (g) => (g.yours || g.todo ? 0 : g.status !== 'done' ? 1 : 2);
    const open = db.prepare("select g.* from games g where g.status = 'lobby' and g.open = 1 and not exists (select 1 from players p where p.game_id = g.id and p.user_id = ?) and (select count(*) from players p where p.game_id = g.id) < g.max_players order by g.updated_at desc limit 50").all(userId).map((g) => card(g));
    return { mine: my.sort((a, b) => rank(a) - rank(b)), open };
  }

  /** Why a notification would make sense for this person now (push.mjs). key: the same as long as it is the same occasion. */
  function occasion(userId, id) {
    const game = gameRow(id);
    const players = game ? playersOf(id) : [];
    const me = players.find((p) => p.user_id === userId);
    if (!me || (me.gone && game.status !== 'done')) return null;
    const names = players.filter((p) => p.id !== me.id && !p.gone && p.name).map((p) => ({ name: p.name, bot: !!p.bot }));
    const o = (kind, key = kind) => ({ kind, key, mode: game.mode, names });
    if (game.status === 'done') return me.gone ? null : o('over');
    if (game.status === 'lobby') return game.mode !== 'race' && me.word && card(game, userId).todo ? o('ready') : null;
    if (game.mode === 'race') return o('race');
    return game.turn === me.id ? o('turn', `turn-${game.turn_since}`) : null;
  }

  // ---- computer players (bots.mjs lets them move) ----
  function botSeat(id, playerId) {
    const game = gameRow(id), players = game ? playersOf(id) : [];
    const me = players.find((p) => p.id === playerId && p.bot && !p.gone);
    return me && game.status === 'playing' ? { game, players, me } : null;
  }
  /** Who may move now. In a race a computer player never has more guesses than the busiest person, so it doesn't win while everybody sleeps. */
  function botsToMove(id) {
    const game = gameRow(id);
    if (game?.status !== 'playing') return [];
    const players = playersOf(id), bots = players.filter((p) => p.bot && !p.gone);
    if (game.mode !== 'race') return bots.filter((p) => p.id === game.turn).map((p) => ({ player: p.id, race: false }));
    if (!bots.length) return [];
    const made = new Map(db.prepare('select by_player, count(*) n from guesses where game_id = ? group by by_player').all(id).map((r) => [r.by_player, r.n]));
    const n = (p) => made.get(p.id) || 0;
    const most = Math.max(...players.filter((p) => !p.bot && !p.gone).map(n));
    return bots.filter((p) => n(p) < most && n(p) < GUESSES_MAX).map((p) => ({ player: p.id, race: true }));
  }
  /** What a computer player gets to know: the same view as a person in its seat. Null if it is not its turn. */
  function botView(id, playerId) {
    const s = botSeat(id, playerId);
    return s && botsToMove(id).some((b) => b.player === playerId) ? { level: s.me.bot, view: viewOf(s) } : null;
  }
  const botGuess = (id, playerId, what) => guessAs(() => botSeat(id, playerId) ?? fail(409, 'not-playing'), id, what);
  /** It can't go on: the turn moves to the next one. */
  function botPass(id, playerId) {
    return change(() => { if (gameRow(id)?.turn === playerId) settle(id, true); return { id }; });
  }
  const withBots = () => db.prepare("select distinct g.id from games g join players p on p.game_id = g.id where g.status = 'playing' and p.bot is not null").all().map((g) => g.id);

  /** Before an account is deleted: out of every game, so that nobody waits for it. */
  function leaveAll(userId) {
    for (const { id } of db.prepare("select g.id from games g join players p on p.game_id = g.id where p.user_id = ? and p.gone = 0 and g.status != 'done'").all(userId)) leave(userId, id);
  }
  function sweep() {
    db.prepare("delete from games where (status = 'lobby' and updated_at < ?) or updated_at < ?").run(now() - LOBBY_MS, now() - GAME_MS);
  }

  const routes = {
    'GET /api/games': ({ user }) => list(user.id),
    'POST /api/games': ({ user, body }) => create(user.id, body),
    'POST /api/join': ({ user, body }) => join(user.id, { code: body.code ?? null }),
    'GET /api/games/:id': ({ req, user, id }) => {
      const out = view(user.id, id);
      if (req.url.endsWith('?look=1')) looked(user.id, id); // the page is in front, not in the background
      return out;
    },
    'POST /api/games/:id/join': ({ user, id }) => join(user.id, { id }),
    'POST /api/games/:id/word': ({ user, id, body }) => setWord(user.id, id, body.word),
    'POST /api/games/:id/start': ({ user, id }) => start(user.id, id),
    'POST /api/games/:id/guess': ({ user, id, body }) => guess(user.id, id, body),
    'POST /api/games/:id/reveal': ({ user, id }) => reveal(user.id, id),
    'POST /api/games/:id/skip': ({ user, id }) => skip(user.id, id),
    'POST /api/games/:id/chat': ({ user, id, body }) => say(user.id, id, body.text),
    'POST /api/games/:id/leave': ({ user, id }) => leave(user.id, id),
    'POST /api/games/:id/remove': ({ user, id, body }) => remove(user.id, id, body.player),
    'POST /api/games/:id/computer': ({ user, id, body }) => addBot(user.id, id, body.level),
    'POST /api/games/:id/again': ({ user, id }) => again(user.id, id),
  };
  return { routes, create, join, setWord, start, guess, reveal, skip, say, leave, remove, again, view, list, addBot, botsToMove, botView, botGuess, botPass, withBots, occasion, leaveAll, sweep };
}

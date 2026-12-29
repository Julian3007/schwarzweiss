// Lets the computer players move: a moment after it is their turn, one thought at a time. Nothing is kept here; wake() finds waiting ones again.
import { think } from './computer.mjs';

const breath = () => new Promise((r) => setImmediate(r));
/** later(fn, ms): runs it after that time. games: from games.mjs. */
export function createBots({ games, random = Math.random, later = (fn, ms) => { setTimeout(fn, ms).unref(); } }) {
  const busy = new Set(); // ids of players with a move under way
  async function move(gameId, player) {
    let failed = false;
    try {
      // Fresh now, and checked again by guess(): much can happen in between.
      const seen = games.botView(gameId, player);
      if (seen) {
        const thought = think(seen.view, seen.level, random);
        let step = thought.next();
        while (!step.done) { await breath(); step = thought.next(); }
        busy.delete(player);
        games.botGuess(gameId, player, step.value);
      }
    } catch (err) {
      // Somebody left or skipped while it was thinking: then it looks again. Everything else gives the turn away, so that nobody waits for it.
      if (!(err.status < 500 && err.message !== 'too-many-guesses')) { failed = true; console.error(`computer: ${err.message}`); }
    }
    busy.delete(player);
    if (failed) { try { games.botPass(gameId, player); } catch (err) { console.error(`computer: ${err.message}`); } } else look(gameId);
  }
  function look(gameId) {
    for (const { player, race } of games.botsToMove(gameId)) {
      if (busy.has(player)) continue;
      busy.add(player);
      later(() => move(gameId, player), race ? 6000 + random() * 9000 : 1800 + random() * 1800);
    }
  }
  return { changed: look, wake: () => { for (const id of games.withBots()) look(id); } };
}

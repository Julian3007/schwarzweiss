# Schwarzweiß v1

Decided with Julian on 2026-12-27. Handover: `/srv/projects/Orga/handover-schwarzweiss-2026-12-27.md`.

## Julian's decisions
- 2 to 6 players. **All three modes, chosen when a game is made** ("alle modi nach wahl"):
  - `last`: everyone sets a secret word; on your turn you guess at the word of an opponent you choose; the last word nobody found wins. Changed 2026-12-28 (Julian: "man sollte auch weiterraten können, bis man das andere wort gefunden hat"): nobody is out any more; whose word is found keeps guessing.
  - `points`: the same, but finding a word gives points.
  - `race`: the server picks the word, everybody guesses at the same time, first to find it wins.
- Everybody sees all guesses with their marks.
- Any sequence of letters is allowed, 3 to 8 letters; no dictionary.
- No time pressure: a game may run for days. Someone who does not move can be skipped by the others.

## Decided while building (Julian can overrule)
- Black = right letter in the right place, white = right letter in the wrong place (README of the old version; its code had them swapped).
- `race`: during the game the others' marks are visible, their letters only at the end. Otherwise whoever waits and reads along wins.
- `points`: 1 point for finding a word, 1 point for the owner of the last word nobody found; then the game ends. Ties share the win.
- After the end of `last` and `points` the last word stays hidden: everyone may go on guessing at it without turns, or have it shown (`reveal`). The result stands. A solved row of somebody else hides its letters meanwhile.
- Skipping is possible after 24 hours on turn. Order of turns is drawn at the start.
- Leaving a running game: the word is out of the game. If one player is left, that player wins.
- Accents are folded (Á = A), but Ä Ö Ü ẞ Ñ are letters of their own.
- Lobbies go after 7 days without a move, everything else after 30. At most 10 unfinished games per person.
- Live updates by Server-Sent Events, writes by POST: no package, no WebSocket switch in the proxy (ADR 0001).

## Packages
1. Game core, live updates, page in de/en/es, help page, local demo with invented people.
2. Shared sign-in, admin API, stats (from Informer/Fördertopf), account page, delete account. Security review. Built 2026-12-28; no KI rights, no push. A game link (`#join=`) opened before the approval is kept in the browser for a week.
3. Deploy files, backup, release file for Himbeersche Main.
4. Computer players in three levels (Julian, 2026-12-29: "ja mach den computergegner in verschiedenen schwierigkeitsgraden"): branch `computer`. No AI. Measured with 3 to 8 letters: easy about 19 guesses, medium 13, hard 8 (everyday words from the list outside a race: 3).
5. Push "your turn": built 2026-12-28 on branch `push`, waits for Julian (second deploy, migration 5). Real phones not tested.
6. Later: Hilfe & Feedback chat after the pilot in Fördertopf.

## Tests
Scoring with repeated letters; every mode to its end; whose turn; leaving and skipping; no secret word in any answer to another player; strangers get 404 for private games; same keys in all languages; word lists fit their lengths.

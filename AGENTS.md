## Schwarzweiß

Follows the Himbeersche rules in `/srv/projects/himbeersche/AGENTS.md` and `/srv/projects/himbeersche/docs/agents/`. This file adds what is specific to Schwarzweiß.

### What it is

A word guessing game for 2 to 6 people (black stone: right letter, right place; white: right letter, wrong place), later at https://schwarzweiss.fokus-pokus.com. Plan, Julian's decisions and what is still open: `.scratch/v1/spec.md`. The first version (one page with Firebase) is only in the git history (`288011e:index.html`). Talk to Julian in German.

### Words

Mode: `last`, `points`, `race`. Word: the secret word of a player, or the server's in `race`. Mark: `black` and `white` of a guess. Found: the word was guessed. Gone: left the running game. 

### Design

Two worlds (`sceneOf()` in `public/app.js`, tokens at the top of `style.css`): black while hunting others' words, white for one's own word and everything around the game, red all over for a win. A change of world grows out of the place that was touched. Players, marks and pictures are the same glossy stones; letters are tiles. Red otherwise only means "you, now". The game types on its own keys (or a real keyboard), there is no text field for words. All motion stops with `prefers-reduced-motion`. Font: DM Sans (OFL, `public/fonts/LICENSE.txt`), served by the app itself.

### Layers

Build from the inside out, test first. Same shape as Zahlma and Informer.

- `server/rules.mjs`: the rules, pure: letters, marks, turns, endings.
- `server/words.mjs`: words for `race`, written for this game; no foreign lists.
- `server/db.mjs`: SQLite through `node:sqlite`, numbered migrations.
- `server/games.mjs`: every change to a game, one transaction each, and `view()`: the only way a game leaves the server. A secret word of somebody else never gets into an answer, a stream or a log line before it is found or the game is over.
- `server/events.mjs`: Server-Sent Events; only ids of changed games (ADR 0001).
- `server/app.mjs`: HTTP, from Informer. Files in `public/` need an approved session unless listed in `OPEN_FILES`.
- `server/demo.mjs`: sign-in for the local demo; `index.mjs` refuses it anywhere but on localhost.
- `public/`: vanilla JS, no build step. Texts in `i18n/<lang>.json`, help in `help/<lang>.json` (de, en, es, same keys). Text from people goes in as text, never as HTML.

### Dependencies

None. New packages: named and approved by Julian first.

### Demo

`npm run demo` → http://localhost:18300, sign in as one of six invented people; a private window for each further player. Database in `data/` (gitignored); delete it to start over.

### Gate

`npm test` (node:test). No build, no linter. Check the exit code, not piped output.

### Deploy

Not yet: the shared sign-in (package 2) and the deploy files (package 3) come first. Without the demo switch the server does not start.

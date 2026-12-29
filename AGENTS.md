## Schwarzweiß

Follows the Himbeersche rules in `/srv/projects/himbeersche/AGENTS.md` and `/srv/projects/himbeersche/docs/agents/`. This file adds what is specific to Schwarzweiß.

### What it is

A word guessing game for 2 to 6 people (black stone: right letter, right place; white: right letter, wrong place), later at https://schwarzweiss.fokus-pokus.com. Plan, Julian's decisions and what is still open: `.scratch/v1/spec.md`. The first version (one page with Firebase) is only in the git history (`288011e:index.html`). Talk to Julian in German.

Docs for people: collective „Projekt · Schwarzweiß“ (id 27); tasks: Deck board „Schwarzweiß“ (id 26); both only Julian (`Giuliano`, owner) and `claude`. Update both after each package (`himbeersche/docs/agents/sessions.md`, Docs).

### Words

Mode: `last`, `points`, `race`. Word: the secret word of a player, or the server's in `race`. Mark: `black` and `white` of a guess. Found: the word was guessed. Gone: left the running game. Computer: a player without a person (`players.bot` = its level `easy`, `medium`, `hard`).

### Design

Two worlds (`sceneOf()` in `public/app.js`, tokens at the top of `style.css`): black while hunting others' words, white for one's own word and everything around the game, red all over for a win. A change of world grows out of the place that was touched. Players, marks and pictures are the same glossy stones; letters are tiles. Red otherwise only means "you, now". The game types on its own keys (or a real keyboard), there is no text field for words. All motion stops with `prefers-reduced-motion`. Font: DM Sans (OFL, `public/fonts/LICENSE.txt`), served by the app itself.

### Layers

Build from the inside out, test first. Same shape as Zahlma and Informer.

- `server/rules.mjs`: the rules, pure: letters, marks, turns, endings.
- `server/words.mjs`: words for `race`, written for this game; no foreign lists.
- `server/db.mjs`: SQLite through `node:sqlite`, numbered migrations.
- `server/games.mjs`: every change to a game, one transaction each, and `view()`: the only way a game leaves the server. A secret word of somebody else never gets into an answer, a stream or a log line before it is found or the game is over.
- `server/computer.mjs`: how a computer player thinks, pure, without AI: words that fit all marks. It gets only `view()` of its own seat. `bots.mjs` lets it move after a moment (in a race never more guesses than the busiest person) and wakes it after a restart.
- `server/events.mjs`: Server-Sent Events; only ids of changed games (ADR 0001).
- `server/app.mjs`: HTTP, from Informer. Files in `public/` need an approved session unless listed in `OPEN_FILES`.
- Sign-in (`himbeersche/docs/agents/sign-in.md`, from Informer): `accounts.mjs` (people, sessions, deleting), `mail-signin.mjs` (codes, passwords, limits), `access.mjs` (requests, approval, the accounts for the admin center), `auth-routes.mjs` (routes), `mailer.mjs`, `mail-texts.mjs`, `nextcloud.mjs`. `passwort.mjs`, `admin-api.mjs`, `einladung.mjs` and `test/passwort.test.mjs` are unchanged copies from Fördertopf: never edit them here.
- `server/push.mjs`: notifications without a package (from Informer). A subscription hangs on a session and goes with it. `occasion()` in `games.mjs` says why a game waits for somebody; the notifier tells it once, 20 seconds later, unless the person has the game open in front (`?look=1`). A message names mode and people, never a word. Browser side: `public/push.js`, `public/sw.js` (no cache).
- `server/stats.mjs`: `/api/stats`; `countUse()` counts games and guesses when they happen, because games are deleted later.
- `server/demo.mjs`: names without a password and a mailbox instead of a mail server, for the local demo only; `index.mjs` and `auth-routes.mjs` both refuse it anywhere but on localhost.
- `public/`: vanilla JS, no build step. `access.js` draws everything about getting in and the account. Texts in `i18n/<lang>.json`, help in `help/<lang>.json` (de, en, es, same keys). Text from people goes in as text, never as HTML.

### Dependencies

None. New packages: named and approved by Julian first.

### Demo

`npm run demo` → http://localhost:18300, sign in as one of six invented people, or try the real sign-in with an invented address: codes and mails land in the mailbox on the sign-in page, which also approves requests. A private window for each further player. Database in `data/` (gitignored); delete it to start over.

### Gate

`npm test` (node:test). No build, no linter. Check the exit code, not piped output.

### Deploy

`./deploy.sh`, run by Julian, usually through `deploy-all`: like Informer, own container `schwarzweiss` (port 3014 inside the Docker network, no host port), database in the volume `schwarzweiss_schwarzweiss-data`, backup and rollback image before every deploy. Release file: `himbeersche/.scratch/deploy-alle/teile/schwarzweiss.md`. Settings: `.env.example`; deploy.sh stops without `ADMIN_API_TOKEN` and `SMTP_HOST`. The game runs on live updates: NPM must not buffer (the app sends `X-Accel-Buffering: no`), websocket support is not needed. Data in `DATA_DIR`: `schwarzweiss.db`, `identity.key` (key for the hashes of addresses; not in the backups), `push.key` (signs in to the push services; lost, everybody switches notifications on again) and `backups/` (one a day, 14 days; before each deploy, 30 days).

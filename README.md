# Arithmetic Racer

A real-time multiplayer arithmetic race. Players join a lobby, agree on difficulty, then race to be the first to answer 10 math problems correctly. TypeRacer-style horizontal track, animated cars, live opponent positions.

## Status

Solo-vs-bots, accounts and stats, private multiplayer rooms, public Quick Match, and the lobby leaderboards are all on `main`.

Live: https://arithmeticracer.com

## Local development

```bash
npm run dev
```

Runs `wrangler dev`. Open http://localhost:8787. Set `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL=http://localhost:8787` in `.dev.vars` (private rooms and Quick Match sign admission passes from the secret, and the URL overrides production `vars.BETTER_AUTH_URL` in `wrangler.jsonc` so local auth cookies and origin checks work); the header of `worker/auth.js` lists every variable.

## Tests

```bash
npm test
```

Runs the pure-logic and migration suites under `node --test`, then the Worker and Durable Object suite under `vitest` — see the `test` script in `package.json` for the files each one covers.

See [`docs/testing.md`](./docs/testing.md) for the full manual test plan — Quickplay smoke, the two-browser multiplayer matrix, regression things to watch for, and notes on deploys.

## Stack

- Cloudflare Workers (server entry `server/server.js`)
- Durable Objects via PartyServer for race rooms (`server/room.js`)
- D1 (SQLite) for users and race results
- better-auth for email/password, Google OAuth, and optional Sign in with Apple (cookie and bearer sessions)
- Resend for transactional email (configured via `RESEND_API_KEY` and optional `EMAIL_FROM`, defaulting to `Arithmetic Racer <noreply@arithmeticracer.com>`)
- Vanilla HTML / CSS / JS frontend, no framework

## Difficulty reference

Calibration is provisional — revisit after playtesting. Defined in `public/src/game.js`.

### Easy
Single-digit `+` and `−`. Operands 0-9. Subtraction never goes negative.

```
2 - 2  = 0
3 + 8  = 11
7 - 6  = 1
6 + 4  = 10
```

### Medium
Two-digit `+` and `−` (10-99 each side), and times-table `×` (2-12 × 2-9).

```
96 - 42  = 54
84 - 59  = 25
12 × 9   = 108
7 × 5    = 35
```

### Hard
Mid-range multiplication (11-19 × 2-9) and clean integer division (dividend = divisor × quotient, divisor 2-9, quotient 2-19).

```
16 ÷ 2   = 8
11 × 6   = 66
54 ÷ 6   = 9
15 × 5   = 75
```

### Notes for future calibration
- Easy includes trivial cases like `1 + 1`. Bump operand floor if it feels too easy.
- Hard division is `(2-9) × (2-19)` so dividends top out at 171 and divisors are always single-digit. Could widen to two-digit divisors for a harder tier later.
- All answers are integers. No fractions, no negatives in answers.

## License

MIT

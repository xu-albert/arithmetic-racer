# Test Plan

Comprehensive test plan for Arithmetic Racer: strategy, automated coverage, a regression
catalog built from git history, manual/exploratory scenarios, and the release checklist.
This extends the previous version of this file, which covered only the manual smoke and
regression sections (5, 6, and part of 10 below); everything else — strategy/pyramid (1),
unit conventions (2), integration/contract (3), the regression catalog (4), perf/load (7),
security/privacy (8), accessibility (9), the CI-vs-manual release checklist (10), and the
gaps backlog (11) — is new here. Section 12 consolidates every run command in one place.

All of the original manual scenarios (Quickplay smoke, two-browser multiplayer matrix, WS
protocol probes, D1 persistence checks, recent-finishes and leaderboard scenarios) are kept
verbatim under section 6.

---

### Clean install with npm 12

Use Node from `.nvmrc` with npm 12, then run `npm ci` and `npm test`.
`package.json` records the install-script approvals that `npm ci` reads. Only
`better-sqlite3` is approved: without its install script, migration tests cannot load
`better_sqlite3.node`. Warnings that esbuild, fsevents, sharp and workerd scripts were
blocked are expected; the full suite and Wrangler dry-run build pass on macOS arm64
with those scripts blocked.

After a dependency change, review `npm install-scripts ls`; approve an additional
package only when an observed failure requires its script, using
`npm install-scripts approve <pkg>`, and commit the resulting `allowScripts` change.
Do not use `--all`. Verify with a fresh `npm ci`, the full `npm test`, and
`npm run deploy -- --dry-run`. npm's approval command normally pins versions, but
currently writes a name-only approval for better-sqlite3 because its lockfile entry
has no `resolved` URL; review its script again when upgrading it.

## 1. Test strategy and the test pyramid

Two runners, deliberately split by what they need to be true, per `AGENTS.md`'s "Tests run
under two runners":

- **`node --test`** — pure logic with no Worker runtime: `public/src/*.test.js` (client-side
  modules with no DOM dependency beyond what jsdom-free unit tests need),
  the pure-helper files under `server/` (`room-stats.test.js`, `captcha.test.js`),
  explicitly excluded from vitest in `vitest.config.js` and listed by name in the `test`
  script, `migrations/*.test.js` (schema/backfill replay against in-memory SQLite), and
  `scripts/*.test.mjs` (the schema-drift checker and Wrangler config contracts).
- **`vitest run`** — everything that needs a real Worker/Durable Object/D1 binding, via
  `@cloudflare/vitest-pool-workers`: `worker/**/*.test.js` (routes) and `server/**/*.test.js`
  (room logic, minus the two pure-helper files above). Each test file gets its own
  ephemeral D1 built from `migrations/` (`worker/test-setup.js`) — see `vitest.config.js`
  `include`/`exclude`.

There is no browser-driven layer today — the two `*-e2e.test.js` files stop at the
HTTP/WebSocket/DO boundary (see §5). The pyramid is therefore two-tiered in practice:

```
        manual/exploratory (§6)        ← browser flows, multiplayer, WS probes
      ────────────────────────────
   vitest: Worker routes + DO logic     ← real D1, real Durable Object, no mocks (§3)
  ──────────────────────────────────
 node --test: pure client + server logic + migrations   ← no I/O
```

Both runners print their own totals; `npm test` (§12) is the authoritative count, not a
number copied into this file. The two move independently — treat a widening gap between
"features shipped" and "tests added" as the signal to revisit §11.

## 2. Unit tests

**Convention:** every test file is colocated with the module it tests, named
`<module>.test.js` (or `.test.mjs` for the `scripts/` files, matching their source
extension). There is no separate `tests/` tree — this is enforced structurally, not by
lint: a stray test file in the wrong directory silently joins the wrong runner (see
`vitest.config.js`'s `include` globs).

| Directory | Runner | What's covered |
| --- | --- | --- |
| `public/src/*.test.js` | `node --test` | Client logic: `runner.js`/`remote-runner.js` (race loop), `game.js` (problem generation, difficulty), `bot.js`/`bot-timeline.js` (including `truncateBotTimeline`), `handles.js`, `header.js` (brand home link and `navigate-home` dispatch), `profile.js`, `levels.js` (skill and experience bands), `screen-nav.js` (screen switching, Profile return-screen tracking, and header home navigation), `room-config-rules.js`, `room-expiry.js`/`room-expiry-view.js` (the expired-screen state and DOM transition), `protocol.js` (client/server protocol version compatibility and one-shot mismatch latch), `stale-client-banner.js` (`#update-banner` reload prompt over a DOM stub), `keypad.js` (touch 4×3 numeric keypad state transitions, pointer/long-press/click handling, soft-keyboard suppression, and hardware-keyboard passthrough, over a DOM stub), `ui.js` (race screen and touch numeric keypad integration, over a DOM stub), `captcha-ui.js` (Cloudflare Turnstile verification banner, over a DOM stub), `lobby.js` (`lobby-handoff.test.js`, `lobby-refusal.test.js`, `lobby-protocol.test.js`: the race-handoff gate, Quick Match refusal, private room-full exit, and protocol-mismatch handling, over stubbed PartySocket + DOM), `room-client.js` (the back/forward-cache close and reconnect, which handle `hello` offers and keeps, and protocol version handshake + stop-reconnect on mismatch), `rankings.js`, `seeded-rng.js`, `username-validator-client.js`, `recent-finishes.js`, `leaderboard.js`, `leaderboard-period.js`, `bug-report-context.js`, `auto-start.js`, `captcha-session.js`, `auth.js` (the location-based Google return URL and the error-code copy map), `identity.js` (the localStorage identity keys and their get-or-create semantics), `solo-result.js` (what a solo race reports — nothing for a quit), `stats-api.js` (`stats-api.test.js`: authenticated `getStatsByDevice` and one-shot `/api/device-proof` retry), `catch-up.test.js` (`remote-runner.js`'s reconnect outbox, half-open live-send buffer, and drain pause), and the one local patch to the vendored partysocket (`partysocket-flush-order.test.js`) |
| `server/*.test.js` (vitest) | `vitest` | Room DO behavior: `room-identity.test.js`, `public-room.test.js`, `room-config.test.js`, `room-handles.test.js`, `room-winddown.test.js`, `room-post-finish-cleanup.test.js`, `room-allocation.test.js`, `room-captcha.test.js`, `room-captcha-e2e.test.js`, `room-race-deadline.test.js`, `room-answer-persistence.test.js`, `room-problem-timings.test.js`, `room-catchup.test.js`, `room-protocol.test.js` (protocol version advertisement on `state`/`hello-ack`, explicit `PROTOCOL_MISMATCH` rejection, and legacy omitted-version mobile compatibility), `room-result-outbox.test.js`, `room-lifecycle.test.js`, `private-room-ten-players.test.js`, `lobby-router.test.js`, `room-lobby-release.test.js`, `socket-limit.test.js`, `guest-access.test.js` (every mode playable with no session, over real HTTP/WS), `room-account-handle.test.js` (a signed-in seat races under its username), `room-ranking.test.js` (the room's podium order matches the client's); room admission: `admission-pass.test.js` (signing, fresh vs stale, incarnation nonces), `admission-controls.test.js` (what a room admits with, without, or across an incarnation-bound pass, and the per-IP ceilings on `POST /api/rooms` and `/parties/*`) |
| `server/room-stats.test.js`, `server/captcha.test.js` | `node --test` | Pure PPM/points math and the Turnstile captcha helpers (inclusive trigger rate, config, siteverify validation), no DO — explicitly carved out of vitest |
| `worker/*.test.js` | `vitest` | Worker-level helpers with D1/binding dependencies: `auth.test.js` (better-auth Google sign-up and account linking, password reset verification/detach, explicit rate-limit enforcement on `cf-connecting-ip`, and fail-closed `BETTER_AUTH_SECRET` check), `claim.test.js` (`runClaim` in `auth.js` and browser-bound claim proof gating on signup and first-username-set), `device-proof.test.js` (`ar_device_bind` cookie + short-lived `claimProof` minting, verification, `POST /api/device-proof`, and first-race binding), `email.test.js`, `log-throttle.test.js`, `logger.test.js` (including sensitive-key redaction), `mobile-auth.test.js` (bearer token HTTP and room WebSocket auth, web cookie CSRF preservation, self-service account deletion with D1 cleanup and Apple token revocation, and conditional Sign in with Apple provider configuration), `plausibility.test.js`, `race-result-store.test.js`, `race-score.test.js`, `rate-limit.test.js`, `user-agent.test.js`, `username-validator.test.js`, `version.test.js` |
| `worker/routes/*.test.js` | `vitest` | Route handlers: `admin.test.js`, `contact.test.js`, `leaderboard.test.js`, `matchmake.test.js` + `matchmake-e2e.test.js`, `me.test.js`, `race-result.test.js`, `recent-finishes.test.js`, `captcha-exclusion.test.js` |
| `migrations/*.test.js` | `node --test` | `migrations.test.js` (schema left behind by replaying all files into in-memory SQLite), `points-backfill.test.js` (data-rewrite migration) |
| `scripts/*.test.mjs` | `node --test` | `check-schema-drift.test.mjs`, `sql-constraints.test.mjs` (the drift checker's own logic), and `wrangler-config.test.mjs` (`wrangler.jsonc` prod/preview `observability.redact_query_string` contract against installed Wrangler) |

**How to run:**
- Everything: `npm test` (see §12).
- Just the `node --test` layer, or a single file from it: §12 has the exact commands. They
  carry `--experimental-test-module-mocks`, as the `test` script does — without it
  `lobby-handoff.test.js`, which stubs `partysocket` via `mock.module`, fails rather than
  skips.
- Just `vitest`, or a single file from it: `npx vitest run [path]`, e.g.
  `npx vitest run server/room-identity.test.js`.

**What's missing:** no dedicated unit tests for `public/main.js` (initial URL routing and
top-level event wiring; screen switching, Profile return-screen tracking, and header home
navigation live in `screen-nav.js`) or `server/room.js`'s WebSocket message dispatch
itself (`handleHello`, `submitAnswer`, `validateAnswer`) beyond what `room-identity.test.js`
and `room-config.test.js` exercise incidentally. See §11 for prioritization.

## 3. Integration and contract tests

There is no mocking layer for the database or the Durable Object — vitest tests run against
real bindings:

- **D1**: `@cloudflare/vitest-pool-workers` gives each `worker/**/*.test.js` and
  `server/**/*.test.js` file its own ephemeral D1 instance, schema applied fresh from
  `migrations/` via `readD1Migrations` (`vitest.config.js`) and `worker/test-setup.js`. A
  schema change belongs in a migration file, never inline in a test — `migrations.test.js`
  is what would catch drift between the two.
- **Durable Objects**: `runInDurableObject` (from `cloudflare:test`) drives the real
  `RaceRoom`/`PublicRaceRoom` classes — see `server/room-winddown.test.js` and
  `server/room-identity.test.js` for the pattern (real alarms, real `state.storage`).
- **Worker routes**: `worker/routes/*.test.js` hit route handlers with real D1 reads/writes,
  asserting on response shape and on what actually landed in `race_results` / `user` /
  `contact_messages`.
- **Third-party services**: none are exercised in tests, because none are meaningfully
  integrated in production either. `worker/email.js` (Resend) is unit-tested against its own
  payload-building logic (`worker/email.test.js`), not a live Resend call. The contact-message
  notification email path documented as dead in `AGENTS.md` ("The admin dashboard is the real
  delivery path") has never fired in production, so there is nothing live to contract-test
  against — the D1 row plus `worker/routes/admin.test.js` is the real integration surface.
  better-auth's Google OAuth and password-reset flows are driven end to end by
  `worker/auth.test.js`, and its bearer token auth (HTTP routes and room WebSocket upgrades),
  self-service account deletion, and conditional Sign in with Apple configuration by
  `worker/mobile-auth.test.js`, with only Google's token endpoint, Apple's revoke endpoint,
  and the Resend send endpoint stubbed.
- **What's mocked:** no binding; only outbound `fetch` to the third parties above, so no
  test reaches a real backend. `vi.useFakeTimers()` /
  `vi.advanceTimersByTime()` stand in for wall-clock time in `room-winddown.test.js` and
  similar alarm-driven tests — that's a clock mock, not a service mock.

**What's missing:** no contract test asserts the WebSocket message *shapes* (`hello`,
`youAre`, `publicState`, `state`) against a schema — today that contract is implicit in
`server/room.js` and whatever each test happens to assert on. See §11.

## 4. Regression catalog

Built from every `fix:`/`fix(...)`/hotfix-shaped commit and `no-mistakes(review)` fix commit
in `git log`. Squashed/rebased duplicates of the same fix (multiple SHAs for one PR) are
collapsed to one row.

**Rule for every future fix:** a fix commit must add or extend a test that would have failed
before the fix, and this table must gain a row (or update an existing UNGUARDED row to
GUARDED) in the same PR. A fix with no test is `UNGUARDED` until one exists — leaving it
that way past the PR that introduced the fix is the thing this rule exists to prevent.

| # | Regression | Commit(s) | Guarding test | Status |
| --- | --- | --- | --- | --- |
| 1 | **Room-identity secrecy**: `racerId` (reconnect credential) must never reach the wire; broadcast `player.id` must never work as a reconnect credential; `ownsSeat()` must require both a real racerId match and a real `connection.id` so two unknowns never collide. Full invariant writeup: `AGENTS.md` "Room identity: two ids, only one of them public". | 4cabaea / 0848fda / 368eaef (`fix(room): stop broadcasting the racerId and require it to reclaim a seat`, #23); 8f0db99 / fe10291 (`fix: strip deviceId/userId from the Quick Match finish broadcast`, #20) | `server/room-identity.test.js`, `server/public-room.test.js` | GUARDED |
| 2 | **Idle winddown / alarm coalescing**: a private room's alarm must track `lastActivityAt`, not fire early or leave a live room stranded; public (Quick Match) rooms must never wind down (`expiresWhenIdle() === false`). Full invariant writeup: `AGENTS.md` "Room lifecycle: private rooms wind down, public ones do not". | 49a14e1 (#27, feature introducing the mechanism, not a fix commit, but the trap it guards against — the `lastActivityAt`/persistence gap — is exactly what the test file's own header documents) | `server/room-winddown.test.js` | GUARDED |
| 3 | **D1 schema drift**: migrations applied by hand to prod/preview can silently diverge from `migrations/` (2026-07-28 incident: 3 migrations missing from both databases). | 68557fc (chore, renumbering after the incident) | `scripts/check-schema-drift.test.mjs`, `migrations/migrations.test.js` — but the *live-database* check (`npm run check:schema`) itself is not automated in CI (see §10) | PARTIALLY GUARDED — logic tested, live check is manual/dispatch-only |
| 4 | Quick Match bot backfill not disclosed to the player. | f0dd57e (#22) | No dedicated automated test found for the disclosure copy itself (a DOM/copy assertion); covered only by manual §6 Quick Match section | UNGUARDED |
| 5 | Preview env D1 binding pointed at the wrong database. | f7bfaaf / a5a5e8c (#7) | No test — this is a `wrangler.jsonc` config fact, not code; guarded operationally by `AGENTS.md`'s "two-place edit" rule and `migrations/README.md`'s lockstep requirement | UNGUARDED (by design — not a code-testable regression) |
| 6 | Host could not change race config (difficulty/length) between races in a private room ("frozen difficulty" bug). | 1e7e830 (#16) | `server/room-config.test.js` | GUARDED |
| 7 | Rate limiting silently broken (fail-open without warning); bot detection too loose. | f6afd99; later refined by 0d11b80/58781b6 (`latch fail-open rate-limit warns, fix cache claims`) | `worker/rate-limit.test.js` | GUARDED |
| 8 | Leaderboard: race length not pinned to the canonical value at race time, letting a later config change relabel a finished race; stale board copy. | 94c89ec/915b1a0 (`pin canonical race length to room state, fix board copy`) | `server/room-stats.test.js`, `worker/routes/leaderboard.test.js` (both assert on `problems_total`/`raceLength` pinning) | GUARDED |
| 9 | Leaderboard: reading the `points` column before its migration lands can 500 the page; stale board left mounted after a repaint. | 8f525f7/d0d5e60 (`guard leaderboard points column, fix stale board repaint`) | `worker/routes/leaderboard.test.js` (drops the column, asserts fallback — per `AGENTS.md`'s "Reading points can 500 the page") | GUARDED |
| 10 | Recent-finishes strip: not recoverable after a failed fetch; live-region announced on every poll tick instead of on change; a tie-break test that passed vacuously. | 572459a (`fix recent-finishes strip recovery, live-region churn, and vacuous tie test`) | `public/src/recent-finishes.test.js`, `worker/routes/recent-finishes.test.js` | GUARDED |
| 11 | Disconnect-timeout path did not write a DNF (`finished=0`) row distinct from an explicit quit. | 2448b8c (`disconnect-timeout writes DNF row; split manual matrix R3`) | `server/room-race-deadline.test.js` ("a racer who had NOT finished is still dropped when they leave" drives `removePlayer` past the 30s reconnect grace and asserts the `finished = 0` row, alongside the `handleQuit` path); manual R3b in §6 | GUARDED |
| 12 | Race-end logic ended the race before the slower player finished; animation stutter; missing `(Guest)` badge. | 7694dca | `public/src/recent-finishes.test.js` covers the Guest-badge convention broadly; `server/room-race-deadline.test.js` ("a racer who finishes inside the grace counts normally") isolates the race-end-waits-for-slowest-player invariant in the bounded form it now has — the wait ends at the race deadline (#18), not whenever the slower player gets there | PARTIALLY GUARDED |
| 13 | `isCreator` badge leaking into the public Quick Match lobby (host-only UI showing for non-hosts): `RaceRoom.handleHello` marked the first joiner `isCreator` and broadcast that snapshot before `PublicRaceRoom` cleared the flag. `PublicRaceRoom.assignsHost()` now returns `false`, so a public room never mints a creator. | caa5808; 21f7fed | `server/room-account-handle.test.js` ("Quick Match" → "never shows the first joiner a host badge, not even in the snapshot sent on joining"), `server/public-room.test.js` ("non-last player leaving does not give isCreator to remaining player") | GUARDED |
| 14 | Lockfile missing optional platform packages for non-macOS platforms, breaking `npm ci` under npm 11. | 4c3ac03 (`fix(ci): record every platform's optional deps in the lockfile`) | No automated test (this is a `package-lock.json` content fact); guarded by the sanity-check procedure in `AGENTS.md`'s "Dependencies and the lockfile" | UNGUARDED (procedural guard only) |
| 15 | Post-Quickmatch UI regressions: lobby layout, stale banner, bot names visible when they shouldn't be. | d6e23d0 (#9) | No dedicated test found; likely folded into later `public/src/*.test.js` coverage of the same screens, not isolated by name | UNGUARDED |
| 16 | Admin dashboard: `createdAt` type mismatch breaking drill-down and the signups window. | 2167f26 | `worker/routes/admin.test.js` | GUARDED |
| 17 | **Captcha verification lifecycle**: a settled challenge must leave exactly one `race_results` row for that racer — the race-end insert stands down on `player.resultHeld`, never on "a challenge is still open", or a failed/timed-out verification is followed by a second, passively-clean row that reaches the board. Same PR also fixed: settlement authority leaking to other players (a host rematch failing a guest's challenge), the trigger firing on non-canonical race lengths, and `sendToSeat` treating `getConnections()` as an array. Full invariant writeup: `AGENTS.md` "Active verification: the superhuman-pace captcha". | 4bc89c7 (feature) + 01cf662 / 78f5f04 / 999a7c5 / 11a8d26 (`no-mistakes(review)` fixes) | `server/room-captcha.test.js` ("one row per racer per race, whenever the challenge settles"; "the challenge belongs to the racer, not the race"), `server/room-captcha-e2e.test.js`, `worker/routes/captcha-exclusion.test.js` | GUARDED |
| 18 | **Unbounded race**: a still-connected racer who simply stopped answering held the race open indefinitely — `isRaceComplete()` was the only ending, so whoever had already crossed the line never received `finish`, their row was never written, and the room never reached its cleanup path (Quick Match has no idle winddown to fall back on). Every race now ends at `raceDeadlineAt()`: the grace the first finisher arms, or a ceiling on the race nobody finishes at all. A seat that already carries a `finishMs` keeps its result through a quit or a disconnect in between. Full invariant writeup: `AGENTS.md` "Room lifecycle: private rooms wind down, public ones do not". | 0836617 (`fix(room): bound every race with a deadline and dnf the racers who stall`) + 354c748 / 16eb38b (`no-mistakes(review)` fixes) | `server/room-race-deadline.test.js` | GUARDED |
| 19 | **Mid-race reconnect**: reloading or reconnecting while the room is `racing` left the browser on a dead race screen — input disabled, every car at the start line, score 0 — because `race-start`/`bot-timelines` are sent once at the countdown→racing edge and a reconnect gets a `state` snapshot, never a replay. Same PR also fixed the finish banner reading its place off its own finisher count instead of the canonical ranking. A follow-up round extended it from a freshly built runner to an already-mounted one: an authoritative snapshot now reconciles the live screen (rolling back a finish whose answer never reached the room, reopening the input, greying a dropped seat), and a `finished` snapshot delivers the terminal result for a socket that missed the one-shot `finish`. Full invariant writeup: `AGENTS.md` "Every one-shot room broadcast needs a snapshot equivalent". | 23ca4bb (`fix(race): bootstrap a reconnecting client into the race already in progress`) + 722d9f0 / 4be0b6d (the mounted-runner reconciliation) + f105676 / 79e688a / bb8d31b / 1a54b78 / 9701592 / fcc1b9c / 2300e52 / f45df72 / 97700a9 / 59ac2c6 (`no-mistakes(review)` fixes) | `public/src/remote-runner.test.js` ("reconnecting into a race already in progress", the bot-timeline reload cases), `public/src/ui.test.js` ("a race screen opened from a mid-race snapshot", "an authoritative snapshot landing on a mounted race screen", "the finish banner"), `public/src/lobby-handoff.test.js` (the `youAre` gate, over the real `attachLobby`) | GUARDED |
| 20 | **Wrong answers were not durable**: `handleAnswer`'s wrong-answer branch bumped `attempts` and reset `currentStreak` without persisting. A private room happened to survive it because `onMessage()` ends in `flushActivity()`, but that is gated on `expiresWhenIdle()` and so is a no-op in a public room — a Quick Match room hibernated or evicted before the next correct answer woke with neither the attempt nor the broken streak, overstating the stored accuracy and the longest streak. The branch now calls `persist()` itself; `flushActivity()` is the idle clock's write, never a handler's. | c16f3bc (`fix(room): persist wrong-answer stats before hibernation`) | `server/room-answer-persistence.test.js` (reads the row back out of `ctx.storage` rather than inspecting `room.state`, for both room classes, and pins the write count so a correct answer still persists exactly once) | GUARDED |
| 21 | **Private room-name collision**: `POST /api/rooms` sampled a name from the 13,248-name list and returned it whether or not a live room already owned it, so the caller was handed somebody else's lobby as their brand-new private room — in it, but not its creator. One draw hits a live room with probability live/13248, and the chance that some pair among 50 allocated names collides is already ~8.8% (~31.2% at 100). Creation now *reserves*: `allocateRoomId()` retries up to `ROOM_ID_ATTEMPTS` draws against `reserveRoomName()`, whose read-then-write inside one Durable Object RPC is what makes a claim atomic, and an exhausted budget is a `503` rather than a fallback to a live name. Reserving is what turned a live row into the thing that makes a name unreservable, so every path that mints live state with nobody in the room — `reserveRoomName()` and `onStart()`, the latter reached by a bare `GET /parties/race-room/<name>` since partyserver initializes before it checks for an upgrade — marks it `unjoined` and winds it down on `UNJOINED_ROOM_IDLE_MS` (2 min) instead of the 30-minute idle clock; otherwise a few unauthenticated requests a second would hold the whole namespace, the GET path permanently. Full invariant writeup: `AGENTS.md` "A room name is reserved, never merely drawn". | ba3eb1f (`fix(room): reserve a room name instead of sampling one`) + b1ae236 / 2d874b4 (`no-mistakes(review)` fixes: the unjoined fuse) + a12016f (`no-mistakes(test)` fix: persisting the room name so the fuse's alarm can expire it) | `server/room-allocation.test.js` | GUARDED |
| 22 | **Race time on the device's clock, and reconnect leaks**: the remote runner read bot timelines and the provisional finish as `Date.now()` minus the room's `raceStartedAt`, so a device clock a minute fast finished every Quick Match bot at once. It now reads race time through an offset estimated from the `serverNow` the room stamps on `race-start`, `bot-timelines` and every `state`. Same PR also fixed: the vendored partysocket flushing answers typed offline ahead of the `hello` that re-seats the socket (patched in place — `npm run vendor` would revert it; the flush is still one unpaced burst, but since row 29 it no longer carries race answers); a `finished` snapshot podiuming the local bot replay instead of the room's rows (now on `lastRace.botRows`); `runner.sequence` staying on the sequence the runner was built with; and quit solo races being stored (the client posts nothing, and `POST /api/race-result` refuses `finished: false` with 422; the profile's finish rate now counts multiplayer races only, since solo rows are all finishes). | b0f9633 (`fix(race): read bot pace on the room's clock, keep reconnects honest, and stop storing solo quits`) | `public/src/remote-runner.test.js` ("race time is read on the room's clock", "the exposed sequence"), `public/src/partysocket-flush-order.test.js`, `server/public-room.test.js` (the `serverNow` stamps, `lastRace.botRows`), `public/src/solo-result.test.js`, `worker/routes/race-result.test.js` ("unfinished races are not stored"), `worker/routes/me.test.js` + `public/src/profile.test.js` (the multiplayer finish rate) | GUARDED |
| 23 | **Race-result writes were fire-and-forget**: the room only logged a failed insert, so a D1 outage at race end lost the row for good (nothing rewrites a finished race), and a crash that replayed a persisted mid-race snapshot re-ran the race end and inserted every row twice. Rows now go through a durable outbox (`state.pendingResults`), persisted before the first insert attempt and retried from the room's alarm for up to `RESULT_OUTBOX_TTL_MS` — held across idle cleanup, the 24h ceiling, the expiry tombstone and a name re-reservation — and the insert skips a row whose (room, device, race time, result) fingerprint already landed. A room row is dated to its race, not to the write, so a retry past UTC midnight stays in its leaderboard window. Mechanism: `queueRaceResults` / `drainRaceResults` in `server/room.js`, `insertRaceResult` in `worker/race-result-store.js`. | 5e3876b (`fix(server): make race-result writes durable and idempotent`) + 8897826 / 89ed37c / 6b44956 / e932e02 (`no-mistakes(review)` fixes) | `server/room-result-outbox.test.js` (both room classes, against a D1 binding that throws), `worker/race-result-store.test.js` ("room rows") | GUARDED |
| 24 | **Anonymous-history claim took a device's whole past, unrecorded**: signing up (the email/password hook, or the first username set after Google sign-in) moved *every* anonymous `race_results` row on the presented `deviceId` to the new account and left no trace. That id sits in `localStorage` and is the claim's only proof, so whoever held it could take all of a device's history. There is no anonymous-side credential to check instead, so the claim is made smaller rather than safe: `runClaim` (`worker/auth.js`) only moves rows whose server-stamped `played_at` is inside `CLAIM_WINDOW_MS` (7 days), and writes a `history_claims` row (migration `0010`) in the same D1 batch as the UPDATE, so no claim commits without its record. The admin dashboard lists those records. A `deviceId` longer than `MAX_DEVICE_ID_LENGTH` can match no stored race, so it runs neither write. | 6a50fc9 (`fix(worker): limit the anonymous-history claim to the last week and log every claim`) + c6044e5 / e97b14e (`no-mistakes(review)` fixes) | `worker/claim.test.js`, `worker/routes/admin.test.js` ("admin dashboard — history claims"), `migrations/migrations.test.js` ("0010 — history_claims") | GUARDED |
| 25 | **Hostless private room**: succession ran only when a seat was spliced, so a host whose socket closed mid-race and whose reconnect grace expired kept `isCreator` on the departed seat the room holds for its result row — the finished room had no live host, and Race Again was `NOT_CREATOR` for everyone until idle winddown. The flag now follows presence on every transition (`ensureLiveCreator()` in `server/room.js`, whose doc comment owns the rule). Same PR also: a countdown whose last human leaves cancels back to the lobby in both room types instead of running a ghost or bots-only race; a reissued captcha settles the previous one as `captcha_superseded` rather than `captcha_timeout`; and Quick Match bot timelines land in the same write as the racing snapshot, with an alarm-time heal for a room a lost second write left without them. | be4a9f2 (`fix(server): succeed departed room hosts, cancel empty countdowns, honest captcha supersede, atomic bot timelines`) + cb37930 / f7189a4 (`no-mistakes(review)` fixes) | `server/room-lifecycle.test.js`, `server/public-room.test.js` ("last human leaving a countdown cancels it…", "bot timelines — one write, self-healing"), `server/room-captcha.test.js` ("a superseded challenge"), `public/src/captcha-session.test.js` | GUARDED |
| 26 | **Account takeover through Google sign-in**: better-auth 1.6.9 matched a Google sign-in to an existing user by email and linked it, marking the email verified, without asking whether the local row's email was ever verified. Nothing verifies email at sign-up, so a stranger could register a password account under someone else's address, wait for the owner to sign in with Google, and keep a password into the owner's account. An `account.create.before` hook in `worker/auth.js` now refuses to attach an OAuth identity to an existing unverified user; new Google users whose email Google verified, returning ones and verified users pass. better-auth 1.7 closes this upstream (`accountLinking.requireLocalEmailVerified`). A review round kept the refusal from stranding the address's real owner: better-auth reports it as a generic `unable_to_link_account` on its own error page, so the client now passes `errorCallbackURL` and an after hook names the reason (`ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL`), which reopens the Log In modal with an explanation; and a completed password reset — the one proof of inbox control the app has — marks the email verified and revokes every session, so the owner can take a squatted address back and the squatter's session ends with it. A second review round closed the same squat held through Google instead of a password: a `user.create.before` hook refuses a Google sign-up whose email Google reports unverified before the user row is written (reason `OAUTH_EMAIL_NOT_VERIFIED`, explained in the app the same way), and a reset of a still-unverified user also detaches every OAuth identity attached to it, so a stranger's Google sign-in stops reaching the account and the owner can link their own afterwards. | 7377e9a (`fix(auth): block Google sign-in from joining an unverified account`) + 0ac949b (`no-mistakes(review)` fix) | `worker/auth.test.js` ("Google sign-in into a pre-registered unverified account", "the owner taking a squatted address back with a password reset", "Google sign-up with an email Google has not verified", "Google sign-in that must keep working"), `public/src/auth.test.js` | GUARDED |
| 27 | **Google sign-in ejected the player from their room**: the OAuth callback URL was a fixed `/?auth=google`, so a player who started Google sign-in from a room (`/?room=<slug>`) came back to the bare lobby and lost the room. The callback is now built from the page sign-in started on (`buildGoogleReturnUrl` in `public/src/auth.js`), carrying `?room=`/`mode`/`difficulty` through the round trip; better-auth accepts a relative callbackURL with a query string. Same audit (CLI-08): identity handling was split across `header.js` (its own deviceId mint), `main.js` (a second guest handle key), raw `localStorage` reads in `auth.js` that could skip the signup claim by sending a null deviceId, and raw deviceId reads on the bug-report and contact pages — all of it now lives in `public/src/identity.js` (those two pages read through its non-minting `getDeviceId`). | fm/ar-login-flow (this PR; SHA assigned at merge) | `public/src/auth.test.js` (return URL + the newly mapped duplicate-email/invalid-email codes), `public/src/identity.test.js` (key names, get-or-create semantics, and the read that never mints) | GUARDED |
| 28 | **Signing in inside a room never reached the room**: the session's user id is stamped only at the WebSocket upgrade (`server/server.js` → `server/room.js` `onConnect`), and nothing reconnected after an in-place email sign-in or sign-out, so the room kept racing the player as a guest — and those post-signup rows landed `user_id NULL`, which the one-time history claim never revisits. The client now reconnects the room's socket in place on a `signin`/`signup`/`signout`/`pick-username`/`rename` `auth-changed` (the room client's `reconnect()`); `handleHello`'s reconnect branch re-stamps the seat, and the lobby, a race in progress and the captcha overlay take the snapshot as they do after any network drop. A review round replaced a first version that re-ran the whole room entry: it moved the player off the results screen, stacked a second set of lobby listeners on every sign-in and reopened the host's invite modal. | fm/ar-login-flow (this PR; SHA assigned at merge) | `public/src/lobby-handoff.test.js` ("an in-place reconnect": hello goes out again on the same client, the invite stays closed, a race in progress is not handed off twice); the `public/main.js` listener itself has no unit harness (§2 "What's missing") — manual matrix row 17 below | PARTIALLY GUARDED |
| 29 | **Offline answers lost on reconnect**: answers typed while the socket was down sat in partysocket's queue and went out after `hello` as one unpaced burst, so an outage longer than the room's 20-per-second socket budget lost the excess (row 22's follow-up). The remote runner now holds them in a per-race outbox of `{index, value}` (with optional `seq` since #36) and sends one `catch-up` message after `hello`. The room grades it by position — below the seat's score skipped, equal graded exactly as `handleAnswer` does, above reported as a gap — once per `batchId`, rejects a batch over `CATCHUP_MAX_ENTRIES_PER_PROBLEM` × race length (`public/src/catch-up-rules.js`, shared by both halves) whole, and answers with one persist, one coalesced `advance` and a targeted `catch-up-ack`. The ack goes even to a socket with no seat, because the client pauses input behind a "Catching up…" pill until it arrives. A catch-up finish arms the race grace and the captcha like a live one. Mechanism: `handleCatchUp` / `gradeCatchUp` in `server/room.js`; the half-open-socket limit it left behind is closed by #36. | 0cc3538 (`feat(rooms): grade offline answers as one positional catch-up batch`) + b6fddad / 1c7e881 / 4638dad (`no-mistakes(review)` fixes) + 35328b7 (`no-mistakes(document)` fix) | `server/room-catchup.test.js`, `public/src/catch-up.test.js`, `public/src/ui.test.js` ("the catch-up drain pause") | GUARDED |
| 30 | **Quick Match lane wedged by one failed lobby release**: `releaseLobby()` was log-and-forget, so a single failed RPC left the difficulty's `LobbyRouter` pointer naming a room that could no longer seat anyone (full, racing or finished), and every matchmake pick routed there for good — a finished room even seated the joiner on a dead scoreboard. A failed release is now parked in `state.pendingLobbyRelease` and retried from the room's alarm up to `LOBBY_RELEASE_MAX_ATTEMPTS` (dropped if the lobby refilled meanwhile). A public room refuses a new join once it is past its lobby (`MATCH_OVER`) or full (`ROOM_FULL`), and those hellos — plus reconnects into a room past its lobby — re-attempt the release, throttled per room, so the next pick mints a fresh room. Reconnects bypass the gate, so a finisher who reloads keeps their scoreboard. A refused page drops its socket and roster and shows **Find Another Match**; there is no automatic requeue, and a race screen that already owns the socket keeps it. A follow-up lifted the hello throttle after the attempt that exhausts the retries: it arms nothing, so it had left refused hellos for the rest of the window reaching neither the router nor the alarm. Mechanism: `handleHello`, `releaseLobby()` and `releaseLobbyFromHello()` in `server/public-room.js`, whose comments own the rules. | 81f2459 (#72) + `fix(server): let a refused hello reach the router once lobby release gives up` (this PR; SHA assigned at merge) | `server/room-lobby-release.test.js` ("bounded retry", "dead-end seating" — including "a refused hello whose release exhausts the retries does not throttle the next one"), `public/src/lobby-refusal.test.js` | GUARDED |
| 31 | **Room admission bypassed the HTTP abuse controls**: a room name was its own credential, so any client could open `/parties/public-race-room/<name>` at a name of its choosing and have the room seat bots without going through matchmaking, and `POST /api/rooms` was unauthenticated and unmetered. A new seat now needs a server-signed admission pass for that room and mode, issued by `POST /api/rooms` and `/api/matchmake` (`server/admission-pass.js`, keyed off `BETTER_AUTH_SECRET`); the Worker checks it on every `/parties/*` request and hands the room a `fresh`/`stale`/`none` verdict, and per-IP ceilings (`ROOM_CREATE_IP_LIMIT`, `PARTIES_IP_LIMIT`, IPv6 counted per /64 by `clientIpBucket`) meter both routes. Review rounds narrowed the pass's 10-minute expiry to bounding only creating or reviving room state — a stale pass still joins a live room, and a seated racerId reconnects with no pass (private-room passes are additionally bound to a per-incarnation nonce since #34) — and made a refusal that runs before partyserver initializes read the room name from storage: an alarm-woken instance has no `ctx.id.name`, so a stale pass to it threw instead of reaching the **Invite expired** screen. Full invariant writeup: `AGENTS.md` "A room name is reserved, never merely drawn". | 116ebde (`feat: require signed room admission passes`) + 620041f / d2a6c27 / 46796f2 / 285dc91 (`no-mistakes(review)` fixes) + dcae7bc (`no-mistakes(test)` fix) | `server/admission-pass.test.js`, `server/admission-controls.test.js`, `worker/rate-limit.test.js` (`clientIpBucket`), `public/src/room-expiry.test.js` (`expiredScreen`) | GUARDED |
| 32 | **Quick Match phantom lane**: a racer whose reconnect grace expired mid-race was spliced out of the room instead of dropped, so no did-not-finish row was written, and survivors kept a live lane for them — the runner had no `player-left` case and reconciliation never removed a seat — which the results screen then ranked as "waiting for results" above a real dnf row. `PublicRaceRoom.removePlayer` now holds every mid-race seat and drops it through `dropRacer()`, the same `drop` the base room sends. Client-side, a pre-race `player-left` takes the seat off the roster and greys the lane the race screen already drew, and a lobby, countdown or racing snapshot prunes a seat the room no longer lists the same way — in a racing one that can only be a pre-race departure this socket missed, since the room holds every mid-race seat. This player's own row is dropped rather than removed. A `player-left` after the race is ignored so leaving the results screen cannot relabel a dnf row. A socket that was away across the race end settles from a `finished` snapshot instead. Absence from that snapshot's player list cannot tell a departed straggler from a finisher who left the results screen, so both rooms' `finishRace()` pin every human seat's final row on `lastRace.humanRows` (`finalHumanRows()` in `server/room.js`), beside Quick Match's `botRows`, and the runner adopts them verbatim the way it adopts the bot rows — two racers who drop out around the same moment each see the other's real final row and place, not "waiting for results". A seat that neither those rows nor the player list carries left before the race began, and this socket missed its `player-left`, so it comes off the roster the way a racing snapshot's prune takes it off. This player's own seat in Quick Match, absent with no finish of its own, is still guessed as dropped first, and where the room pinned rows its pinned row, adopted right after, overrides that guess. A room finished by the previous build has no `humanRows`: there an absent seat keeps its last local row, and that guess stands for this player's own seat. | `fix quickmatch disconnected racers` + `fix: keep countdown roster additions closed` + four `no-mistakes(review)` fixes (b9b7418), then the pinned `humanRows` (this PR; SHAs assigned at merge) | `server/public-room.test.js` ("keeps a grace-expired racer as a dropped DNF and persists their row"), `server/room-race-deadline.test.js` ("the race end pins every human's final row on lastRace"), `public/src/remote-runner.test.js` ("a countdown snapshot does not add a new seat to the mounted roster", "a countdown player-left greys the lane…", "a countdown departure that lands in the same alarm as the GO frame stays off the podium", "a racing snapshot prunes a countdown departure whose player-left and race-start this socket missed", "this player's own seat missing from a racing snapshot stays on screen, dropped, with no start", "a countdown snapshot prunes a seat the room no longer lists", "a countdown snapshot greys the lane of a departure whose player-left this socket missed", "this player's own seat, pruned from a Quick Match result after departing mid-race, settles as dropped below a real dnf", "a private-room finished snapshot without this player leaves their own row alone", "a private-room finisher who left after the race is not relabelled or ranked below this player", "a Quick Match racer who finished after this socket went away and then left is not demoted below its dnf", "a player-left after the race ended leaves the final rows alone", "a Quick Match racer whose tab closed at 4/10 settles from the pinned rows, not as waiting for results", "a private-room dropout who left the results, and a finisher who left them too, settle from the pinned rows", "this player's own seat, absent from a Quick Match result that pins it, takes the pinned row", "a finished snapshot from a room that predates humanRows still settles, on the local rows", "a Quick Match countdown departure this socket missed comes off a pinned result, not left waiting for results", "a private-room countdown quit this socket missed comes off a pinned result, not left waiting for results"), `public/src/ui.test.js` ("a disconnected racer on the mounted results screen") | GUARDED |
| 33 | **E2E report fixes (bfcache socket hold, out-tier podium order, signed-in room handles, full-room stranding, and small polish)**: (1) following a link froze the page in the back/forward cache with its WebSocket open, so the room never started the seat's reconnect grace or dropped the racer — `createRoomClient` (`public/src/room-client.js`) now closes on a persisted `pagehide` and reconnects on `pageshow`; (2) `rankRacers` (`public/src/rankings.js`) and `rankPlayers` (`server/room.js`) kept `dropped` and `dnf` racers in arrival order, ranking a solo quitter 1st with `#podium li:nth-child(1)`'s gold star and listing lower-scoring stragglers above higher-scoring ones — `dnf` (tier 3) now ranks above `dropped` (tier 4), each by score descending, and `#podium li:nth-child(1):not(.unfinished)` withholds winner styling when nobody finished; (3) signed-in racers raced multiplayer under a random guest handle while leaderboards listed their username — the Worker now stamps `x-arithmetic-username` from `readSessionUser` (`worker/session.js`, `server/server.js`) and `accountHandle` (`server/room.js`) seats signed-in racers under their username (`handleFromAccount: true`, non-editable in `lobby.js`, not stored in `racerHandle`, and falling back to an available guest handle or a fresh one on sign-out or collision), while guests share one handle across solo and rooms (`getGuestHandle` in `public/src/identity.js`); opening Profile from inside a room (`#lobby-room`, `#race`, `#results`, `#room-expired`, including direct `/?room=<slug>` URLs) and clicking Back restores the active screen (`createScreenNav` in `public/src/screen-nav.js`, `close-profile` in `public/src/profile.js`) rather than unconditionally unhiding `#lobby`, and `reconcilePlayers` (`public/src/remote-runner.js`) emits `rename` on any handle change so `attachRaceUI` (`public/src/ui.js`) updates `.lane-handle` during countdown or mid-race and repaints `#podium` on `#results`; (4) a visitor refused with `ROOM_FULL` in a private room now transitions to the `room-full` expired screen (`public/src/lobby.js`, `room-expiry.js`, `room-expiry-view.js`) instead of staying stranded on the lobby; (5) host race-length input validates `[5, 50]` client-side (`parseRaceLength` / `RACE_LENGTH_HINT` in `public/src/room-config-rules.js`), a captcha pass on a sub-200ms/problem finish sends `counts: false, reason: "impossibly_fast"` so `verdictMessage` does not promise the race counts, recent-finishes points use one-decimal `fmtPoints`, `.lane-handle` ellipsizes inside the lane gutter, `.error-toast` hides fully above the viewport, `a.button` styles link buttons, and unknown paths serve `public/404.html` (`not_found_handling: "404-page"`). | 21f7fed (`fix: e2e report fixes — bfcache drops, out-tier ranking, lane labels, full rooms, signed-in room names`) + f3d69b4 / 6f01ce2 (`no-mistakes(review)` fixes) + 2887f59 / f886c0c (`fix: return to active room screen from Profile and repaint mid-race lane handles`, `fix: repaint podium and countdown lanes on handle rename`) + d0cc1db (`no-mistakes(review)` fix) | `public/src/room-client.test.js`, `public/src/rankings.test.js`, `server/room-ranking.test.js`, `server/room-account-handle.test.js`, `server/server.test.js` ("party-route username stamping", "static asset fallback"), `public/src/lobby-handoff.test.js`, `public/src/lobby-refusal.test.js`, `public/src/room-expiry.test.js`, `public/src/room-expiry-view.test.js`, `public/src/room-config-rules.test.js`, `server/room-captcha.test.js` + `public/src/captcha-session.test.js` (`counts: false`), `server/room-handles.test.js`, `public/src/recent-finishes.test.js`, `public/src/screen-nav.test.js`, `public/src/profile.test.js` (`close-profile`), `public/src/remote-runner.test.js` + `public/src/ui.test.js` (`rename`) | GUARDED |
| 34 | **Private-room admission pass outlived its room incarnation**: a private-room admission pass bound only `(roomId, mode, exp)`, so a pass minted for a room that wound down (including an unjoined 2-minute reservation) stayed valid as a fresh or stale pass against a stranger's newly created room that reused the same name from the 13,248-name list. `reserveRoomName()` (`server/room.js`) now mints a per-incarnation UUID stored on server-only `state.incarnation` (stripped by `publicState()`, preserved across 5-minute idle cleanup, cleared on `expireRoom()`), `allocateRoomId()` (`server/room-id.js`) returns `{ roomId, incarnation }`, `POST /api/rooms` (`worker/routes/rooms.js`) binds it into the signed pass (`server/admission-pass.js`), and the Worker forwards the verified nonce in `x-arithmetic-admission-incarnation` (`server/server.js`). `RaceRoom.fetch()` refuses any nonce-bearing pass against empty or tombstoned storage and any mismatched pass against a live room before `onStart`/`onConnect` run, `handleHello()` re-verifies `connection.state.admissionIncarnation` against `this.state.incarnation`, and `reserveRoomName()` / storage deletion in `onAlarm()` close lingering sockets so an unseated connection cannot survive into a new incarnation. Quick Match (`PublicRaceRoom`) keeps nonceless passes so `LobbyRouter` reuse never wedges a difficulty lane. | `4f38e42` (`fix(server): bind room admission passes to a per-incarnation nonce`) + `b0de9df` (`no-mistakes(review)` fix: scope nonces to private rooms, close lingering sockets, exercise malformed-incarnation verification) | `server/admission-pass.test.js`, `server/admission-controls.test.js` (incarnation binding across winddown, unjoined reuse, idle cleanup, lingering sockets, and full `POST /api/rooms` E2E), `server/room-identity.test.js` (wire hygiene strips `incarnation`), `server/room-allocation.test.js`, `server/room-winddown.test.js` | GUARDED |
| 35 | **Finished Quick Match rooms lingered in DO storage**: `PublicRaceRoom` disables idle winddown (`expiresWhenIdle() === false`) and every `onAlarm()` cleanup gate required `players.length === 0`, so a finished Quick Match whose players left their results tab open kept its Durable Object state alive indefinitely. `PublicRaceRoom.finishRace()` now arms server-only `state.postFinishCleanupAt` (`POST_FINISH_CLEANUP_MS`, matching `ADMISSION_PASS_TTL_MS` = 10 min; stripped by `publicState()`, backfilled in `onStart()` for pre-deploy finished rooms), `postFinishCleanupDeadline()` holds off until any open captcha challenge settles, and `cleanupAfterFinish()` runs after captcha resolution and outbox drain to release any still-pinned `LobbyRouter` pointer, broadcast `room-expired` so PartySocket's expiry latch closes client-side, and call `reclaimRoom()`. `reclaimRoom()` (`server/room.js`) handles public-room teardown across post-finish cleanup, empty-room idle cleanup, and the 24h ceiling: when D1 outbox rows are still owed it persists an `EXPIRED_ROOM_STATE` stub (preserving `expiredAt` and any `pendingLobbyRelease` so cold wakes keep the rows, `RaceRoom.fetch()` refuses stale/passless reconnects, and `PublicRaceRoom.onAlarm()` keeps retrying router release); otherwise it deletes both `'state'` and the alarm so no stray alarm can cold-wake and re-mint empty storage. `PublicRaceRoom.onConnect()` also runs `releaseLobbyFromHello()` on an `EXPIRED_ROOM_STATE` stub so a still-pinned `LobbyRouter` cannot wedge a difficulty lane for up to 60 minutes (and still sends `room-expired` + closes the socket if `reclaimRoom()` ran during the await), while `releaseLobby()` snapshots `this.state` before the cross-DO RPC and bails out if `reclaimRoom()` replaced it mid-await so deleted storage is never re-persisted. Private rooms return `false` from `cleanupAfterFinish()` and keep rematch and 30-minute idle winddown unchanged. | `77d119f` (`fix(server): reclaim finished Quick Match rooms even with idle sockets attached`) + `ed40c49` / `5305efd` / `ccce3e5` (`no-mistakes(review)` fixes: expire public outbox stubs and disarm alarms, release lobby router on expired public `onConnect`, guard `releaseLobby` across reclaim and preserve pending retries) | `server/room-post-finish-cleanup.test.js` | GUARDED |
| 36 | **Half-open WebSocket answers lost on reconnect**: answers typed while `readyState` still reported `OPEN` on a silently dead TCP connection were sent live without entering the reconnect outbox, so they disappeared on drop and left subsequent offline answers arriving as skipped gaps (closing row 29's half-open limit). `createRemoteRunner` (`public/src/remote-runner.js`) now assigns a strictly increasing clock-seeded `seq` to every in-race answer, sends `{ type: 'answer', value, index, seq }` while retaining `{ index, value, seq, correct }` in `pendingLive` until acknowledged (`advance`/`state` past `index`, or `wrong` echoing `seq` / FIFO fallback for older servers), and folds unacknowledged `pendingLive` entries ahead of offline `outbox` entries in `seq` order (capped jointly at `CATCHUP_MAX_ENTRIES_PER_PROBLEM` × race length) into one immutable `catch-up` batch on reconnect, clearing pending state on settle, quit, rematch, self-drop, and `room-expired`. `RaceRoom` (`server/room.js`) validates optional `index`/`seq` in `handleAnswer` and `seq` in `handleCatchUp`, echoes `seq` on `wrong` broadcasts, and tracks server-only `gradedWrongSeqs` (stripped by `publicPlayer()`, cleared on score advance and race reset) so duplicate live/catch-up wrong answers are never double-counted and stale live frames from an old socket are ignored. | `e210290` (`fix(rooms): fold unacknowledged half-open live answers into reconnect catch-up`) + `fd3a0da` (`no-mistakes(review)`: remove `deferredOutbox` and unused `sentAt`) | `public/src/catch-up.test.js` ("half-open WebSocket pending live answers"), `server/room-catchup.test.js` ("half-open WebSocket catch-up and duplicate delivery", both `RaceRoom` and `PublicRaceRoom`) | GUARDED |
| 37 | **Quick Match practice-bot timeline overshoot on reconnect**: a client whose socket dropped mid-race kept advancing its local `requestAnimationFrame` bot ticker past the room's actual race end, so settling from a `finished` snapshot without `botRows` could print a practice bot as a finisher. `PublicRaceRoom.finishRace()` (`server/public-room.js`) now pins `lastRace.raceEndOffsetMs` on the finished snapshot, and `createRemoteRunner` (`public/src/remote-runner.js`) truncates local bot timelines via `truncateBotTimeline()` (`public/src/bot-timeline.js`), rolls back overshot bot scores/finishes before settling, and ignores late `bot-timelines` pushes after `raceSettled`. | `463c218` (`feat: add Quick Match race-end offset bot truncation and protocol version reload prompt`) + `ec7c1bf` (`no-mistakes(review)`: keep `raceEndOffsetMs` solely on `PublicRaceRoom`'s `lastRace`) | `public/src/bot-timeline.test.js`, `server/public-room.test.js`, `public/src/remote-runner.test.js`, `public/src/ui.test.js` ("results screen with Quick Match race-end offset bot truncation") | GUARDED |
| 38 | **Stale browser tab across breaking protocol deploys**: a long-lived tab had no wire protocol version handshake and could keep reconnecting or misrendering against an incompatible server deploy. Shared `public/src/protocol.js` defines `PROTOCOL_VERSION`, `MIN_PROTOCOL_VERSION`, `PROTOCOL_MISMATCH_CODE`, compatibility checks, and `createProtocolMismatchLatch`; `RaceRoom` (`server/room.js`) and `PublicRaceRoom` (`server/public-room.js`) stamp `protocolVersion`/`minProtocolVersion` on `state` and `hello-ack` and reject explicit out-of-range `hello.protocolVersion` values with `PROTOCOL_MISMATCH` before closing (treating omitted/`null` `protocolVersion` as legacy-compatible so existing native mobile clients keep working). Client-side, `createRoomClient` (`public/src/room-client.js`) sends `protocolVersion` on `hello` and latches closed on mismatch without reconnect-looping, `attachLobby` (`public/src/lobby.js`) invokes `onProtocolMismatch`, `createRemoteRunner` cancels pending work and the bot ticker, and `public/main.js` tears down the active room and mounts `#update-banner` via `showStaleClientBanner()` (`public/src/stale-client-banner.js`). | `463c218` (`feat: add Quick Match race-end offset bot truncation and protocol version reload prompt`) + `ec7c1bf` (`no-mistakes(review)`: remove unused protocol fallbacks and duplicate static `#update-banner` DOM) | `public/src/protocol.test.js`, `server/room-protocol.test.js`, `public/src/room-client.test.js`, `public/src/lobby-protocol.test.js`, `public/src/stale-client-banner.test.js`, `public/src/remote-runner.test.js` | GUARDED |
| 39 | **Audit WI-12 hygiene sweep (username UNIQUE race mapping, matchmake `device_id` length bound, dead room socket lobby feedback, listener leak, car animation & formatter deduplication)**: (1) concurrent `POST /api/me/username` or `/api/auth/sign-up/email` requests that both passed the `SELECT` pre-check surfaced as a 500 or 422 instead of `"taken"` / `409 USERNAME_IS_ALREADY_TAKEN` — `isUniqueConstraintError` (`worker/db.js`) maps the `UPDATE` race in `worker/routes/me.js` to `400 { error: "taken" }`, and `hooks.after` in `worker/auth.js` maps the `FAILED_TO_CREATE_USER` race to `409 USERNAME_IS_ALREADY_TAKEN` (and preserves `ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL` on `better-auth` 1.7's `account_not_linked` redirect); (2) `POST /api/matchmake/join` (`worker/routes/matchmake.js`) left `device_id` length unbounded before keying `MATCHMAKING_LIMIT` — it now rejects lengths above `MAX_DEVICE_ID_LENGTH` with `400 invalid_device_id`; (3) an unexpected room WebSocket close left the lobby showing stale active controls — `createRoomClient.onClose` (`public/src/room-client.js`) notifies `attachLobby` (`public/src/lobby.js`) to disable controls and display `"Connection lost — reconnecting…"` until reconnect; (4) `attachLobby.detach()` now removes its `document` Escape listener and clears its toast timer, `lobby.js` reads `MAX_PLAYERS` from `auto-start.js`, `recent-finishes.js` delegates `formatPpm` to `fmtPpm`, `titleCase` and `createSelectionTicket` live once in `public/src/race-format.js`, and `.car` animates compositor-only `translate` over `100cqi` instead of `left`. | WI-12 PR (SHA assigned at merge) | `worker/routes/me.test.js` ("maps a racing UNIQUE constraint violation on user.username to 400 taken"), `worker/auth.test.js` ("maps a racing UNIQUE constraint violation on user.username during email signup to 409 CONFLICT"), `worker/routes/matchmake.test.js` ("rejects device_id exceeding MAX_DEVICE_ID_LENGTH"), `public/src/room-client.test.js` ("unexpected socket close notifications"), `public/src/lobby-handoff.test.js` ("lobby disconnect feedback and detach cleanup") | GUARDED |
| 40 | **Unproven `device_id` claim/read IDOR and `better-auth` workerd defaults**: knowing a raw `device_id` allowed reading `GET /api/stats/by-device/:id` without auth or claiming its recent anonymous races on signup/first-username-set; `NODE_ENV` being undefined in workerd also left better-auth's built-in rate limiter off and allowed a missing `BETTER_AUTH_SECRET` to fall back to a public default secret. `worker/device-proof.js` + `POST /api/device-proof` now bind a fresh `device_id` (zero recorded races in D1) to an `HttpOnly; SameSite=Lax` signed cookie (`ar_device_bind`, also set on first `POST /api/race-result`/`POST /api/matchmake/join`) and mint a short-lived (10 min) `claimProof` tied to `(deviceId, bindId)`. Both claim paths (`worker/auth.js`, `worker/routes/me.js`) require both the cookie and the `claimProof`; `GET /api/stats/by-device/:id` requires the matching cookie (401 otherwise); `worker/logger.js` structurally redacts `device_id`/`deviceId`/`racerId`/`claimProof` from log contexts; and `getAuth()` (`worker/auth.js`) fails closed on missing/short `BETTER_AUTH_SECRET` (<32 chars) and explicitly enables `rateLimit` keyed on `cf-connecting-ip`. | `inf/require-server-minted-proof-for-anonymous-device-ab5f` (this PR; SHA assigned at merge) | `worker/device-proof.test.js`, `worker/claim.test.js`, `worker/routes/me.test.js`, `worker/logger.test.js`, `worker/auth.test.js`, `public/src/stats-api.test.js` | GUARDED |
| 41 | **Workers Observability `redact_query_string` reset to `false` on deploy**: `wrangler.jsonc` omitted `observability.redact_query_string` because older Wrangler (4.88/4.105) did not accept it, so every Cloudflare Workers Builds or manual Wrangler deploy overwrote the out-of-band API setting back to `false` and stored `?token=`, `?admission=`, and `?room=` query strings in Workers Observability. Upgraded `wrangler` to `^4.176.0` (4.176.0 in `package-lock.json`) and declared `"redact_query_string": true` in both top-level `observability` and `env.preview.observability` in `wrangler.jsonc`. | `inf/restore-prod-workers-observability-query-string-1881` (this PR; SHA assigned at merge) | `scripts/wrangler-config.test.mjs` | GUARDED |

## 5. End-to-end and UI tests

There is no automated browser/E2E layer in this project today — no Playwright, no
Puppeteer, no headless-Chrome suite. The closest thing is three vitest files that drive a
flow end-to-end at the HTTP/WebSocket/DO level — real routing, real sockets, real D1, no
browser: the two named `*-e2e.test.js` (`worker/routes/matchmake-e2e.test.js`,
`server/room-captcha-e2e.test.js`) and `server/private-room-ten-players.test.js`, which holds
ten concurrent sockets through a whole private race (§7).

All *browser* coverage is manual (§6) — the DOM-level exceptions are the race screen, touch
numeric keypad, verification banner, stale-client reload banner, and the lobby's race-handoff
gate, Quick Match refusal, and protocol-mismatch handling, which `public/src/ui.test.js`,
`public/src/keypad.test.js`, `public/src/captcha-ui.test.js`,
`public/src/stale-client-banner.test.js`, `public/src/lobby-handoff.test.js`,
`public/src/lobby-refusal.test.js`, and `public/src/lobby-protocol.test.js` drive over DOM
stubs under `node --test` (§2). The manual runs go against:
- **Browsers**: any two modern Chromium/Firefox/Safari windows, or one regular + one
  incognito window of the same browser (distinct `localStorage` is what matters — see §6's
  note on `racerId` isolation).
- **Devices**: no device lab; `AGENTS.md`/`docs/testing.md` history references "iOS Safari
  label" fixes (b460915, 255d720) as evidence real-device testing has happened ad hoc, not
  as a standing matrix.
- **Simulators**: none used or required — this is a web app with no native shell.

Adding a real browser-driven E2E suite (Playwright against `wrangler dev`) is the single
highest-leverage gap this plan identifies; see §11 item P1.

## 6. Manual and exploratory test plan

The full manual test matrix below is unchanged from the prior version of this document,
with one addition: a new **Quick Match** section.

### Local dev

```bash
npm run dev   # wrangler dev — serves Worker + static assets on :8787
```

For browser tests open `http://localhost:8787` in two different browsers (or one regular
window + one incognito) so each has its own `localStorage` and therefore its own `racerId`.
Same-browser tabs share storage and look like the same player to the server.

### Quickplay smoke (no server-side state)

1. Open `http://localhost:8787/`.
2. Pick a difficulty.
3. Click **Quickplay**.
4. Expect:
   - Race screen with **5 lanes** (you + 4 bots).
   - Your handle reads `<Name> (Guest)` on lane 1; bots have no `(Guest)` suffix.
   - Countdown 3 → 2 → 1 → GO.
   - 10 problems in the queue; score chip starts `0 / 10`.
5. Type answers correctly. Verify:
   - Your car moves on Enter (no perceptible delay).
   - Bot cars advance over time on their own.
   - Wrong answer shakes the input (red flash, no score change).

### Quick Match (public room) manual section

Covers the queued item: the **Find a Match** entry point, the auto-start deadline, bot
backfill of empty lanes, the "Searching…" pill, and the bot-disclosure hint — plus a
two-browser probe for humans landing in the same match. Automated coverage that exists
today: `server/public-room.test.js` (secrecy — see regression #1/#13 in §4),
`public/src/auto-start.test.js` (the deadline math in isolation), `server/lobby-router.test.js`
(routing into a public room), `server/room-lobby-release.test.js` (router release retry and
dead-room refusal — §4 #30), `server/room-post-finish-cleanup.test.js` (post-finish eviction
and DO storage reclamation — §4 #35), `public/src/lobby-refusal.test.js` (the refused player's screen),
`worker/routes/matchmake.test.js` + `matchmake-e2e.test.js` (matchmaking). What's left to
check by hand:

| # | Step | Expected |
|---|---|---|
| Q1 | On `/`, under **Find a Match**, pick a difficulty radio and click **Find Match** (`#btn-find-match`, distinct from **Quickplay** and **Create Private Room**) | Button disables and `#match-status` reads `Searching…` while the request is in flight; on success the tab navigates to `/?room=<slug>&mode=public&difficulty=<diff>` — the slug is in the URL but never shown in the UI (per c0f9a4c, "hide room slug") |
| Q2 | Land in the Quick Match lobby (`isPublic` mode) | Header reads **Quick Match**, not the room slug; there is no **Start Race** or **Invite** button — races auto-start, there is nothing to invite a link into |
| Q3 | Watch the lobby with only you present | A **Searching… 1 / 6 humans** pill sits where the start button would be in a private room (`lobby.js`'s `searchingPill`, counts only `!p.isBot` players) |
| Q4 | You are the first human in an otherwise-empty room | Auto-start deadline is set 5s out (`LONE_TIMEOUT_MS`); if nobody else joins, the race auto-starts alone (backfilled to 6 with bots) roughly 5s after you land in the lobby |
| Q5 | A second human joins before that 5s elapses | The deadline resets to 5s from the *second* join (`GATHER_WINDOW_MS`) — confirm the race does not fire at the original ~5s mark, giving the pair a fresh gather window |
| Q6 | 3rd/4th/5th humans join during the gather window | Deadline is unchanged by each of these joins — only the 1st and 2nd joins move it (`computeAutoStartDeadline` in `public/src/auto-start.js`) |
| Q7 | A 6th human joins (`MAX_PLAYERS`) | Race starts immediately, no waiting out the remaining gather window |
| Q8 | Room has fewer than 6 human players when the auto-start deadline fires | Bots backfill every remaining lane (`runAutoStart` in `server/public-room.js`) so the race is always full |
| Q9 | Bot-backfilled lanes, once the race starts | Carry the `(Guest)` badge, same as a human guest — the badge encodes "no account," not "human," so this is not a privacy leak (see `AGENTS.md`/§8) |
| Q10 | Read the lobby hint text while in the `lobby` state (public mode) | Reads exactly `Any lane no human takes gets a practice bot.` — the bot-disclosure hint (regression #4, f0dd57e); confirm it's legible body copy, not hidden in a tooltip |
| Q11 | Two browsers (or one regular + one incognito) both click **Find Match** with the same difficulty within a few seconds of each other | Both land in the *same* room (`?room=` matches in both tabs' URLs); each sees the other in the player list, both counted in the `Searching… 2 / 6 humans` pill, and the shared auto-start deadline follows Q4/Q5 above |
| Q12 | Race finishes in a Quick Match room | Row(s) written to `race_results` with `room_id` set (see §6 D1 checks below); eligible for recent-finishes/leaderboards per `AGENTS.md`'s eligibility rules |
| Q13 | Leave a Quick Match room open past a temporarily-lowered `PRIVATE_ROOM_IDLE_MS`, and separately leave its results screen open past `POST_FINISH_CLEANUP_MS` (10 min, or temporarily lowered under `wrangler dev`) | `PRIVATE_ROOM_IDLE_MS` never winds down a public room (`expiresWhenIdle() === false`; regression #2). Once a race finishes, however, leaving the results screen open past `POST_FINISH_CLEANUP_MS` evicts the socket to the expired screen offering **Find Another Match** and reclaims DO storage (`AGENTS.md` "Room lifecycle"; regression #35) |
| Q14 | Two separate Quick Match attempts from two browsers, far enough apart (or at different difficulties) that they land in different rooms | Neither can see or guess the other's private-room-style invite link — there isn't one; matchmaking is server-driven |
| Q15 | Hard-refresh mid-race in a Quick Match room, a few problems in | Same live race screen as row 14 of the two-browser smoke below, plus the bots: each bot car sits where its timeline has it by now and keeps moving, never back at the line. Bot progress only exists on the client (the room holds every bot row at score 0 until the race ends), so this is the case that catches a lost timeline — a bot still at 0 hands you a place you did not earn |

### Multiplayer two-browser smoke

| # | Step | Expected |
|---|---|---|
| 1 | Browser A clicks **Create Private Room** | URL becomes `/?room=<slug>&admission=<pass>`; lobby-room screen; invite modal pops automatically. |
| 2 | Copy URL → paste into Browser B | B joins the lobby; A sees B in the player list. |
| 3 | Each row in lobby player list | Shows `<handle>`, `(you)`, `(host)`, `(Guest)` badges as appropriate. |
| 4 | Non-creator (B) clicks their own handle inline | Edits to a new handle; both browsers reflect the new name. |
| 5 | Creator (A) changes difficulty in the lobby | Both browsers' difficulty buttons reflect the new pressed state. |
| 5b | Creator (A) changes difficulty **after a race**, on the post-race lobby-room screen | Controls are enabled (not greyed out); B sees a "Host set the race to …" toast; the next **Race Again** → **Start Race** uses the new difficulty. Regression guard for the frozen-difficulty bug (§4 #6). |
| 6 | Creator clicks **Start Race** with only themselves in the room | Button is disabled; server rejects with `NEED_MORE_PLAYERS` if forced via DevTools. |
| 7 | Creator clicks **Start Race** with B present | Both see countdown 3 → 2 → 1 → GO, then the race screen. |
| 8 | Both type correct answers | Each car advances on both browsers (own car moves on Enter; opponent moves on next server tick). |
| 9 | Type a wrong answer | Only the typing browser's input shakes; other browser unaffected. |
| 10 | Click **Quit race** mid-race | Quitter is sent back to lobby-room; lane shows dropped (desaturated); race continues for the other player. |
| 11 | First player crosses the finish line | Finish banner shows; race **does not** end until the slower player also finishes — or until the grace that first finish arms runs out (`raceGraceMs()`, 6s per problem, so ~60s for a standard race), which ends the race with whoever is still answering marked `dnf`. |
| 12 | Slower player completes their last problem | Both see the results screen with rankings sorted by `finishMs`. |
| 13 | Creator clicks **Race Again** (results / lobby-room) | Both return to lobby in state `lobby`; new problem sequence generated on next Start. |
| 14 | Hard-refresh one tab mid-race | Player rejoins automatically with the same `playerId`; score, finishMs, dropped state all preserved. The refreshed tab lands back on a *live* race screen — answer input enabled and typeable, the score and every car where the race has actually got to, an opponent the room already dropped still greyed — not a frozen start line (regression #19 in §4). |
| 14b | Take one tab offline mid-race (DevTools → Network → Offline) *without* reloading, stay offline until the race ends (the other player finishes, or row 11's grace runs out), then come back online | The tab does not sit on a frozen race screen: the reconnect's `finished` snapshot settles the race on the already-mounted screen and the results screen appears with the room's own rankings (this player marked `dnf`). Come back *before* the end instead and that same screen is corrected from the snapshot rather than left on whatever it last painted — the room's score and finish for every seat, a seat it dropped while you were away greyed out (regression #19 in §4). |
| 14c | Take one tab offline mid-race, type several answers (a wrong one among them), then come back online before the race ends | While offline the input keeps working and the car moves on each correct answer. On reconnect a **Catching up…** pill briefly shows and the input is disabled until the room has graded the batch; the tab then resumes from the room's position with every offline answer counted, and the other browser sees that car jump forward once (regression #29 in §4). |
| 15 | Close last tab, wait 5 minutes, revisit the URL | Treated as a brand-new empty room (state was reset by the idle-cleanup alarm). The 30-minute idle clock keeps running underneath — the reset does not restart it. |
| 15b | Leave a private room untouched past its idle window, then look at the open tab | Both tabs land on the **Room expired** screen. Fastest way to see it without waiting 30 minutes: drop `PRIVATE_ROOM_IDLE_MS` in `server/room.js` to ~30s against `wrangler dev`. |
| 15c | From that screen, click **Back to Home** / **Create a New Room** | Home clears `?room=` from the URL; Create navigates to a fresh `?room=<slug>` that opens as a working lobby (not "expired" again). |
| 15d | Revisit the expired room's URL in a new tab | Straight to the expired screen — no lobby, no spinner, and the socket does not sit there reconnecting. It reads **Invite expired** even while the link's pass is still within its 10-minute window (the lowered-window shortcut in 15b), because an incarnation-bound pass cannot revive a wound-down room's tombstone. |
| 15e | Quick Match a room under 15b's lowered `PRIVATE_ROOM_IDLE_MS`, then finish and leave the results tab open past `POST_FINISH_CLEANUP_MS` | `PRIVATE_ROOM_IDLE_MS` does not wind down the public room while racing or inside the post-finish window; once `POST_FINISH_CLEANUP_MS` (10 min) elapses after finish, the open tab lands on the expired screen with **Find Another Match** and does not reconnect in a loop (regression #35 in §4). |
| 16 | Visit `/` with no `?room=` param | Quickplay lobby appears — no regression from multiplayer changes. |
| 17 | While inside a private room (lobby, mid-race, or results), sign in with email/password via the header (or rename your username on Profile and click **← Back**) | The room socket reconnects: the player list (and countdown/mid-race lane label or `#podium` on results) re-renders with your username as your handle (inline handle editing disabled) and without the `(Guest)` badge on your row, and a race in progress carries on from the snapshot on the same race screen (input enabled, scores intact). Sign out again in the room → your guest handle and `(Guest)` badge return. Neither moves you off the screen you were on (Profile returns to the room screen you opened it from rather than `#lobby`, results stay up, and the host's invite modal does not reopen). Regression guard for #28 and #33 in §4. |
| 18 | While inside a private room, sign in with Google | The round trip lands back on `/?room=<slug>`, not the bare lobby: the lobby-room screen returns with your seat reclaimed under your username (once picked) and the `(Guest)` badge gone. Regression guard for #27 and #33 in §4. |

### Things to watch for during regression sweeps

- **Animation jank.** Cars should glide; the problem queue should slide. If you see stutter, suspect: a new CSS transition on a layout-triggering property (`left`, `width`, `font-size`), or a new high-frequency state broadcast on the server.
- **Optimistic update divergence.** Local car moves before the server confirms. If your car gets *ahead* of the server's view (e.g. local says 5, server says 3), the server's later state will yank you back. Should not happen in practice — both validate against the same `problemSequence`. If it does, look at any change in `submitAnswer` or `validateAnswer`.
- **(Guest) badge dropping off.** Should appear on: lobby rows (as a badge), race lanes (inline), podium (inline). Quickplay's local player too. Quickplay's local bots have no badge; Quick Match's server-side bots do carry it — the badge only encodes "no account", and bots have none. Bot backfill is disclosed in the Quick Match copy, so it is not a leak.
- **Solo Quickplay regression.** `?room=` routing in `main.js` is gated; the no-param path should still hit the bot race exactly as before.

### WebSocket protocol probes (server-side regression)

Quick Node-based probes useful when changing `server/room.js`. Examples are in `/tmp/ws-*.mjs` from the Phase 6 build; the pattern is:

```js
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

// A new seat needs the room's admission pass, so create the room the way the browser does.
const { roomId, admissionPass } = await (await fetch('http://localhost:8787/api/rooms', { method: 'POST' })).json();
const ws = new WebSocket(`ws://localhost:8787/parties/race-room/${roomId}?admission=${encodeURIComponent(admissionPass)}`);
ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', playerId: randomUUID(), handle: null })));
ws.on('message', (d) => console.log(JSON.parse(d.toString())));
```

Useful scenarios to probe:
- Solo `start-race` → expect `error: NEED_MORE_PLAYERS`.
- Two players, one finishes fast, other takes 10+ seconds → both should finish with `finishMs`, no DNF.
- Disconnect mid-race, reconnect within 30 seconds → score preserved.
- Disconnect, wait 35 seconds → treated as a brand-new player on next hello.
- During racing, count `type: 'state'` messages received — should stay low (~1–2 per race, only on state transitions).

### Room races → race_results persistence

These verify that each room race writes one row per player to `race_results`. Run against `npx wrangler dev`. Inspect with:

```bash
npx wrangler d1 execute arithmetic-racer --local --command="SELECT id, user_id, device_id, finished, finish_time_ms, points, room_id, played_at FROM race_results ORDER BY played_at DESC LIMIT 10"
```

| # | Scenario | Expected |
|---|---|---|
| R1 | Two anon browsers, both finish a 10-problem race | Two rows; both `user_id NULL`, `room_id = <slug>`, `finished = 1`, distinct `device_id`s |
| R2 | Two logged-in browsers (different accounts), both finish | Two rows; both `user_id` set to the respective account ids, `room_id = <slug>` |
| R3a | Two players racing; one clicks **Quit race** mid-race | Two rows; quitter has `finished = 0`, `finish_time_ms = NULL` |
| R3b | Two players racing; one closes their tab and waits past the 30s reconnect grace | Two rows; the disconnected player has `finished = 0`, `finish_time_ms = NULL` (covers the `removePlayer` path, distinct from R3a's `handleQuit` path — regression #11 in §4, now also guarded by `server/room-race-deadline.test.js`) |
| R4 | One logged-in + one anon, both finish | Two rows; logged-in player's row has `user_id` set, anon has `user_id NULL` |
| R5 | After R2, the logged-in player visits Profile | Their **Race History** table includes the just-finished room race |
| R6 | Solo Quickplay race (regression check) | Finished: one row written via the route; `room_id = NULL`; existing solo stats behavior unchanged. Quit: no row, and no request is sent |
| R7 | Any finished race (solo or room) | Row has non-NULL `points`; a quit room race (R3a/R3b) has `points NULL` |
| R8 | After R7, the logged-in player visits Profile | Headline shows a PPM figure for that difficulty only — the other two tiers are unchanged — and the race's row shows its own PPM and Points |

### Superhuman-pace verification (Cloudflare Turnstile)

A standard ten-problem room race finished at or faster than `CAPTCHA_TRIGGER_MS_PER_PROBLEM` (650 ms/problem, inclusive `<=`, closing the old >=5,000 ms bypass — see `worker/plausibility.js` for the evidence; other race lengths are never challenged) is held: the server sends that one client a `captcha` message (`provider: "turnstile"`, `siteKey`, `challengeId`, `action`, `remainingMs`) with 60s (`CAPTCHA_TIMEOUT_MS`) to complete Cloudflare Turnstile and submit a `captcha-token`. Pass (verified via Cloudflare `siteverify`) → the row inserts through `assessPlausibility` as usual (clean when ≥200 ms/problem; still `suspect = 1` / `impossibly_fast` when under the 200 ms/problem passive floor, in which case `captcha-result` includes `counts: false, reason: "impossibly_fast"` so the banner does not promise the race counts); rejected token, the deadline, a newer challenge replacing it, or missing Turnstile keys → the row records with `suspect = 1` / `captcha_failed` | `captcha_timeout` | `captcha_superseded` | `captcha_unconfigured` and is excluded from leaderboards and the lobby strip. Never a ban.

The challenge belongs to the racer, not the race: it opens the moment *that* racer finishes (so the clock does not start while they wait on a straggler), only their own token submission, their own deadline, or their own next challenge settle it, and the banner is a room-lifetime overlay that survives the results screen and a page reload. Automated coverage: `server/captcha.test.js`, `server/room-captcha.test.js`, `public/src/captcha-session.test.js`, `public/src/captcha-ui.test.js`, `worker/routes/captcha-exclusion.test.js`, and `server/room-captcha-e2e.test.js` — the last drives the whole flow over a real WebSocket (`POST /api/rooms` → the partyserver upgrade → the same wire messages the browser sends) and reads the outcome back from D1 and `/api/recent-finishes`, so it also covers the seams the direct-handler suites stub out: partyserver routing and the real `getConnections()` iterator behind `sendToSeat`. It is the automated form of the manual checks below.

Triggering one by hand is easiest with the WS probe above, answering all 10 problems within 2–6.5 seconds of `race-start` (paste the answers from the `race-start` sequence — you are simulating a bot, after all):

- Two probe clients in a fresh room, both `hello`, host `start-race` → at `race-start`, send all 10 correct answers for one client inside the 2s–6.5s trigger window (200–650 ms/problem, including 5,000 ms), and none for the other → expect a targeted `captcha` message on that socket only, while the room is still `racing`, carrying `provider: "turnstile"`, `siteKey`, `challengeId`, `action`, and `remainingMs`.
- Complete the Turnstile widget (`captcha-token`) → `captcha-result {verified: true}`; D1 row for that device has `suspect = 0` and appears in `/api/leaderboard` (for a canonical 10-problem race) and `/api/recent-finishes`. (If the 10 answers were sent in under 2s total — below the 200 ms/problem passive floor — passing instead returns `captcha-result {verified: true, counts: false, reason: "impossibly_fast"}` and stores `suspect = 1`, `suspect_reason = "impossibly_fast"`.)
- Repeat, but submit an invalid token → `captcha-result {verified: false, reason: "captcha_failed"}`; D1 row has `suspect = 1`, `suspect_reason = "captcha_failed"`, and the row is absent from both surfaces.
- Repeat, but send nothing after the `captcha` message → after ~60s expect `captcha-result {verified: false, reason: "captcha_timeout"}` and the `captcha_timeout` row.
- While a challenge is pending, send `captcha-token` from the *other* client → nothing happens (no result message, the challenge is unaffected).

| # | Scenario | Expected |
|---|---|---|
| C1 | A human-paced race (>6.5s for 10 problems) | No `captcha` message; rows write immediately as before |
| C1b | A private room set to 5 problems, finished as fast as you can | No `captcha` message — the trigger is scoped to the standard 10-problem race |
| C2 | The captcha banner is showing and the tab disconnects, then reconnects | The banner re-offers the Turnstile check on the new socket, counting down what is left of the original 60s |
| C2b | The captcha banner is showing and the tab is fully reloaded (F5) | The banner comes back over the room lobby with the Turnstile widget; completing it there still verifies the race |
| C3 | Host hits Play Again then Race Again while another player's challenge is pending | The challenged player keeps their banner and their remaining time; verifying still records a clean row |
| C4 | DevTools → Network, during the banner | No broadcast `state` message contains `captchaChallenges` or `TURNSTILE_SECRET_KEY` |
| C5 | A fast racer finishes while a slow one is still going | The banner appears immediately, over the race screen, and its countdown does not restart when the race ends |
| C6 | The challenged player submits a token, then the socket drops before the verdict | The banner clears itself a couple of seconds after the deadline saying verification could not be confirmed — never "failed" |
| C7 | Verify (or ignore) the captcha while the other racer is still going, then let them finish | Exactly one `race_results` row for the challenged device, carrying the verdict — a second, clean row would be an unverified finish on the board |

### Lobby "who's racing" strip

Automated coverage: `worker/routes/recent-finishes.test.js` (eligibility, suspect exclusion, ordering, limit, the missing-`points` fallback, and that the route is actually mounted) and `public/src/recent-finishes.test.js` (relative-time labels, Guest labelling, poll gating). What is left to check by hand is the browser behavior.

| # | Scenario | Expected |
|---|---|---|
| F1 | Load `/` after finishing a room race | The strip lists that finish: name (or `Guest`), `finished <difficulty>`, PPM, points, `just now` |
| F2 | Leave the tab open | The relative label ticks up on its own (`just now` → `12s ago` → `1m ago`) with no page reload; DevTools Network shows one `/api/recent-finishes` request roughly every 20s, not one every tick |
| F3 | Switch to another browser tab, wait a minute, come back | No requests while hidden; one immediately on return |
| F4 | Enter a room or start a race | Polling stops while the lobby is off-screen and resumes on returning to it |
| F5 | Finish a **Solo vs Bots** race | It does **not** appear — only room races are eligible (`worker/routes/recent-finishes.js`) |
| F6 | Empty database (or no finishes within the last 7 days) | The `#recent-finishes` section stays hidden rather than showing an empty strip or stale history |
| F7 | Block `/api/recent-finishes` in DevTools, reload | The whole section is hidden; the lobby is otherwise unaffected and nothing throws |
| F8 | After F7, unblock the request and wait for the next poll (~20s) | The section comes back with rows — a strip hidden by a failed load is recoverable, not gone for the page session |
| F9 | Sit on the lobby with a screen reader running | The strip is announced when a finish appears or a label ticks over, not on every 5s redraw |

### Lobby leaderboards

Automated coverage: `worker/routes/leaderboard.test.js` (eligibility, silo, ranking, period
boundaries), `public/src/leaderboard-period.test.js` (UTC windows), and
`public/src/leaderboard.test.js` (row rendering and escaping, plus the mount-order rules — clearing
the table before a cache-miss fetch, the live-region summary, and dropping a cached board whose UTC
window has rolled). What follows is the part the automated suite cannot see: that the boards reach
the lobby correctly.

Seed local D1 first (the endpoint reads only what `migrations/` defines, so apply them to the
local database before `npx wrangler dev` — the same `wrangler d1 execute … --local` invocation as
the query above, with `--file=migrations/<file>.sql` in place of `--command`).

```bash
curl -s "http://localhost:8787/api/leaderboard?difficulty=medium&period=day"
```

| # | Scenario | Expected |
|---|---|---|
| L1 | Load `/` with no `?room=` | Leaderboards card appears under **Solo vs Bots**; **Medium** and **All-time** tabs are selected |
| L2 | Click each difficulty tab | Board reloads for that tier alone; a racer fast on Easy never shows on the Hard board |
| L3 | Click each period tab | Caption under the tabs reads `Since <date> UTC.` for the four bounded windows, and `Every race, since the beginning.` for All-time |
| L4 | Finish a **standard 10-problem** room race while signed in, then navigate to `/` with **no** `?room=` | Your username appears on the matching difficulty's board (may need a period tab that covers now). Allow up to the `s-maxage` window (30s) — under `wrangler dev` the Miniflare Cache API *is* functional, so the board you get may predate your race |
| L5 | Finish a **Solo vs Bots** race while signed in | Nothing changes on any board — solo results are never eligible |
| L6 | Finish a **standard 10-problem** room race while signed out, then navigate to `/` with **no** `?room=` | Nothing changes — anonymous races are never listed. (The length matters: at any other length the row is ineligible anyway, so the row would pass without testing the anonymous rule) |
| L7 | Load `/?room=<slug>` directly | No leaderboard request is issued (Network tab); the card is not mounted on the room route |
| L8 | Board with no qualifying races | All-time empty board leaves the status line blank (hidden); bounded windows explain nobody has posted in that window yet; no spinner left behind |
| L9 | Create a private room, set the race length to something other than 10 (5 is the minimum), finish it while signed in, then navigate to `/` | Nothing appears on any board. PPM is not comparable across race lengths, so only the standard 10-problem race is ranked |

L4 and L6 say *navigate to `/`* rather than "click Play again" on purpose. Entering a room
sets `?room=` (`enterRoom` does a `replaceState`), and the leaderboard is deliberately not
mounted on that route — so after a **private** room race Play again returns to `lobby-room`,
where there is no board to look at. (After a Quick Match it does reach `/`, because that
room is one-shot; the instruction is written to be right for both.)

### Profile race history

Automated coverage: `worker/routes/me.test.js` ("GET /api/me/races": empty, exactly one page,
a short last page, the `before` cursor and its rejections, the difficulty filter with and without
matches, and that `/api/me`'s `recent` is still the first ten-row page) and
`public/src/profile.test.js` (row rendering and escaping, the per-filter empty line, and the
client-side cursor derived from `recent`). What follows is the part the suite cannot see: that
the table on the profile pages and filters.

Sign in and finish more than ten races first, across at least two difficulties. Any mode
counts — the history is the racer's own log, so solo races are listed, unlike the leaderboards.

| # | Scenario | Expected |
|---|---|---|
| H1 | Open **Profile** from the header dropdown | **Race History** lists the newest ten races, newest first, with **All** pressed; a **Load older races** button sits under the table when you have more than ten (Network tab: one `/api/me` request, no `/api/me/races`) |
| H2 | Click **Load older races** | Up to 20 older races append below the existing rows with no duplicate or skipped `Race #`; the button disappears once `#1` is on screen |
| H3 | Click a difficulty filter | Table shows that tier only, newest first; the `Race #` column keeps each race's original number, so gaps are expected |
| H4 | Filter to a difficulty you have never raced | Table empties and the line reads `No <difficulty> races yet.`; no **Load older races** button |
| H5 | Click **All** | The full history comes back, newest first |
| H6 | Finish a race, then reopen the profile | The new race is `#N+1` at the top; every older number is unchanged |
| H7 | Sign out while the profile is open | Table clears to the empty line; **Load older races** is hidden |

### Profile skill and experience bands

Automated coverage: `public/src/levels.test.js` (the per-difficulty skill ladders, their anchoring
on `HUMAN_AVG_PPM` and the captcha trigger, the experience milestones, and the progress lines)
and `public/src/profile.test.js` (the badge helpers and what `mountProfile` paints). The bands are
pure presentation over `/api/me`'s `avg_ppm` and `races_played` — nothing is stored — so the
manual pass is only about layout.

| # | Scenario | Expected |
|---|---|---|
| B1 | Open **Profile** with races on some tiers | Each tier's raw PPM is unchanged, with a band pill under its `<Tier> PPM` label; an **EXP** pill and an `N races to <next band>` line sit under the email. Hovering a pill names the tier, the raw PPM or race count, and the gap to the next band |
| B2 | Open **Profile** for an account with no races | Every pill reads `—` and the experience line reads `1 race to Rookie` |
| B3 | Repeat B1 at a phone width (≤600px) | Pills centre with the headline and wrap without horizontal scrolling |

## 7. Performance and load

### Ten-player private-room capability

`npx vitest run server/private-room-ten-players.test.js` creates a private room
through the Worker and holds ten real WebSockets through hello, lobby, countdown,
concurrent answer rounds, finish, and D1 persistence. It checks every client's
complete standings, ten distinct result rows (including the tenth seat's wrong
answer statistics), and reverse-join-order finishes.

The same file covers the cap (`PRIVATE_ROOM_MAX_PLAYERS` in `server/room.js`): an
11th new racer gets `ROOM_FULL` in the lobby and finished states while a seated
racerId still reconnects; a seat that left mid-race keeps counting toward the cap
(its racer may reconnect), so a replacement is refused until a rematch prunes it,
and the room never exceeds ten seats across departure, finish, reconnect and rematch.

The test also asserts this ten-problem race delivers 100 progress messages and
just one terminal state snapshot per client, so an accidental per-answer roster
broadcast fails it. `public/src/lobby-handoff.test.js` and `public/src/ui.test.js`
cover the ten-row lobby, complete handoff, ten lanes, full standings, and
tenth-place banner. Public quickmatch's six-player cap and timing are outside this
test's scope.

#### Ten-lane visual layout — outstanding manual check

The automated coverage stops at the DOM. The client tests assert that ten lanes
exist and that all ten podium rows render with the right text; they assert no
geometry at all — no element height, no overflow, no scroll position. Ten-lane
layout is therefore **unverified**, and the steps below are the check to run, not
a record of one that passed.

Run `npx wrangler dev`, create a private room, and fill it to ten seats. On the race
screen, `style-a.css` switches layout at `max-width: 640px` (with tighter vertical sizing
at `max-width: 640px` and `max-height: 740px`, plus the custom 4×3 numeric keypad under
`@media (pointer: coarse)`). Above 640px, `.lane` is 48px tall with an 8rem handle gutter
inside a `.track` that sets no `overflow`, so ten lanes (~590px of track before the HUD,
problem queue, and input) run past the fold with the page itself providing the scroll. At
≤640px, `body:has(#race:not(.hidden))` locks the race screen to `100dvh` (`overflow: hidden`)
and switches `#race .lane` to 28px tall (24px at `max-height: 740px`) with a 5.4rem handle
gutter inside a vertically scrolling `#track` (`overflow-y: auto`), keeping the header, HUD,
problem card, answer input, and touch keypad inside the viewport.

| # | Scenario | Expected |
|---|---|---|
| T1 | Desktop 1280×800 (> 640px), racing with ten lanes | All ten lanes render at 48px tall with the 8rem handle gutter and every one is reachable by page scroll; `.track` neither scrolls nor clips a lane |
| T2 | Mobile 390×844 (≤ 640px portrait, coarse pointer), same race | Race screen stays inside `100dvh` with no outer page scroll; `#track` scrolls vertically through all ten 28px lanes (24px on short phones ≤ 740px tall) with the 5.4rem handle gutter; a longest allowed handle ellipsizes before its car, no car starts under a handle, the compact header fits without clipping, and the pinned 4×3 keypad stays usable with no horizontal scrollbar |
| T3 | Either width, after the race ends | `#race` hides (releasing the mobile `100dvh` lock) and all ten `#podium` rows are reachable by page scroll, in finish order, with the local racer's row marked `(you)` |
| T4 | Resize across 640px mid-race | Race layout switches cleanly between desktop (`8rem` gutter, 48px lanes, page scroll) and mobile portrait (`5.4rem` gutter, 28px lanes, internally scrolling `#track`); lane gutter, car start position, and problem-queue row alignment update together with no lane reflow, car overlap, or lost lane at the boundary |

Other performance checks:

- **WS state-message frequency** (§6's WebSocket probes section): manual probes
  supplement the automated ten-player snapshot-count assertion above.
- **Leaderboard cache**: `s-maxage` (30s) via the Miniflare/Cloudflare Cache API, exercised
  manually in §6 L4 but not asserted as a timing budget by any test.
- **Animation jank**: called out as a manual regression-sweep item (§6), with no frame-timing
  assertion.

Beyond the ten-player single-room regression above, there is no concurrent-room
load test or D1 latency benchmark. `server/socket-limit.test.js` tests limit logic,
not performance near the cap. These remain gaps (§11).

## 8. Security and privacy checks

- **Room-identity secrecy** (§4 #1): `racerId`, `deviceId`, `userId` must never reach the
  wire; `publicPlayer()` is the single strip point (`AGENTS.md`). Guarded by
  `server/room-identity.test.js` and `server/public-room.test.js`.
- **Public `race_results` eligibility**: a row is only shown to someone other than its owner
  when `room_id IS NOT NULL AND suspect = 0 AND finished = 1 AND finish_time_ms > 0`;
  anything *comparative* additionally joins `"user".username` rather than exposing
  `device_id` (`AGENTS.md` "Public views of race_results share two rules"). Guarded by
  `worker/routes/leaderboard.test.js` and `worker/routes/recent-finishes.test.js`.
- **Abuse/plausibility limits**: `worker/plausibility.js` bounds self-reported solo race
  results; `worker/rate-limit.js` throttles request volume — both have dedicated test files
  (`worker/plausibility.test.js`, `worker/rate-limit.test.js`), including the fail-open
  regression (§4 #7).
- **Auth**: better-auth handles email/password, Google OAuth, and optional Sign in with Apple,
  with both cookie and `Authorization: Bearer` sessions and self-service account deletion
  (`POST /api/auth/delete-user`) (`worker/auth.js`, `worker/session.js`). `worker/auth.test.js`
  covers Google sign-in (an unverified Google email cannot create a user), account linking (never
  into an unverified user) and password reset (verifies the email, detaches OAuth identities an
  unverified user carried, ends every session) (§4 #26); `worker/mobile-auth.test.js` covers
  bearer token auth across HTTP and room WebSocket upgrades (preserving web cookie CSRF/Origin
  checks), self-service account deletion (D1 reference unlinking/purge and best-effort Apple
  refresh-token revocation), and conditional Sign in with Apple configuration; the rest of the
  auth flow is exercised only incidentally via `worker/routes/me.test.js`, and the signup claim
  hook that `worker/claim.test.js` drives through the real sign-up endpoint (§4 #24) — flagged
  as a gap (§11).
- **Secrets**: no secrets are committed; `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` live
  in GitHub Actions repo secrets and are required (not optional) by `schema-drift.yml`'s
  "Require Cloudflare credentials" step — a missing secret fails loud rather than
  soft-passing.
- **Data at rest**: D1 stores `race_results`, `user`, `contact_messages`, `history_claims`. No
  field-level encryption; the privacy posture is *what gets collected*, not encryption —
  see `AGENTS.md`'s note that the bug-report form was deliberately built "privacy-first, no
  account_id disclosure" (per project memory).

## 9. Accessibility

Coverage exists for two specific widgets, not the app broadly:

- **Recent-finishes strip**: F9 in §6 — the live region announces on finish/label-change,
  not on every 5s redraw. Automated: `public/src/recent-finishes.test.js` covers poll
  gating; the live-region *announcement* behavior itself is exercised by
  `public/src/leaderboard.test.js`'s equivalent pattern (see next bullet) more than by the
  recent-finishes test file directly.
- **Leaderboards**: `public/src/leaderboard.test.js` explicitly covers the live-region
  summary and row-rendering/escaping.
- **`aria-pressed`/`aria-live` fixes**: referenced in project history (captain memory: "aria-
  pressed/live" fixed for difficulty/period tab state and dynamic content regions) but no
  standing automated a11y audit (no axe-core, no Lighthouse CI) exists.

No Dynamic Type equivalent applies (this is a web app, not iOS), but responsive text sizing,
contrast, and keyboard-only navigation of the lobby/room screens have no automated coverage
and no standing manual checklist — gap (§11).

## 10. Release checklist

| Item | Automated or manual | Command / steps |
| --- | --- | --- |
| Full test suite | **Automated, but not run in CI** — no workflow runs `npm test` today; the only workflow (`schema-drift.yml`) checks migrations, not tests, and even that is `workflow_dispatch`-only pending Cloudflare secrets | `npm test` locally before pushing (§12) |
| Schema drift vs live databases | **Manual/dispatch-only** — `check-schema-drift.mjs` is real automation, but nothing triggers it automatically today | `npm run check:schema` (needs `sqlite3` on PATH and a wrangler login), or trigger `schema-drift.yml` via `workflow_dispatch` once the repo secrets exist |
| New migration applied to both databases | Manual, procedural | `npm run migrate:prod -- --file=…` and `npm run migrate:preview -- --file=…`, then `npm run check:schema` — see `migrations/README.md` |
| Lockfile has all platform entries (82+) | Manual sanity check | `npm ci` on the newest Node available, not only `.nvmrc`'s — see `AGENTS.md` "Dependencies and the lockfile" |
| Quickplay smoke | Manual | §6 Quickplay smoke |
| Quick Match manual flow | Manual | §6 Quick Match section |
| Multiplayer two-browser matrix | Manual | §6 Multiplayer two-browser smoke |
| Room-identity secrecy spot-check | Automated (part of `npm test`) | Covered by `server/room-identity.test.js` / `server/public-room.test.js` — no separate manual step needed once `npm test` is green |
| Private room-name allocation (no collision handed back) | Automated (part of `npm test`) | `server/room-allocation.test.js` — forced collisions, an exhausted budget, the ordinary single-draw path, and the short hold on any room nobody joins (reservation or bare GET) |
| Idle winddown / post-finish cleanup / room-expired screen | Automated + manual | `server/room-winddown.test.js` and `server/room-post-finish-cleanup.test.js` automated; §6 15b–15e for the visible behavior |
| D1 persistence spot-check | Manual | §6 "Room races → race_results persistence" |
| Recent-finishes / leaderboard browser checks | Manual (logic is automated) | §6 F1–F9, L1–L9 |
| Deploy | Manual command, no gate before it today | `npx wrangler deploy --env=""` (production) — see the deploy section below |

**What CI actually runs today, in full:** `schema-drift.yml`, `workflow_dispatch`-only,
requires `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` secrets that (per the workflow's own
comments) do not yet exist in this repo, so the workflow currently fails by design if
triggered. **`npm test` is not wired into any workflow** — the entire automated suite is a
local, pre-push discipline, not a merge gate. This is the largest release-process
gap this plan surfaces (§11 P0).

### Deploy

```bash
# from this worktree, production (live URL — affects users)
npx wrangler deploy --env=""
```

This deploys to the `arithmetic-racer` Worker, live at `https://arithmeticracer.com`. The `arithmetic-racer-preview` Worker is connected in Cloudflare Workers Builds and deploys every branch (`wrangler deploy --env preview`); its dedicated D1 database and the rest of `env.preview` are configured in `wrangler.jsonc`. Its schema must stay in lockstep with production — see [`migrations/README.md`](../migrations/README.md).

#### Why `.nvmrc` pins Node 22

Workers Builds runs `npm clean-install` before the deploy command, and on 2026-07-30 Cloudflare moved its default Node from 22 to 24.18.0. What rejects an incomplete lockfile is the npm major version, not Node itself: npm 10.9.2 tolerates optional-dependency edges that have no lock entry, while npm 11 treats them as out of sync and refuses with `Missing: … from lock file`. Node 22 bundles npm 10.9.2 and Node 24 bundles npm 11, which is the only reason the Node version looked like the trigger.

`package-lock.json` used to carry only the `darwin-arm64` optional binaries, leaving every other platform's edge dangling. It no longer does — the lock now records all multi-platform optional packages (`@esbuild/*`, `lightningcss-*`, `@rolldown/binding-*`, `@img/sharp-*`, `@cloudflare/workerd-*`, `fsevents`, 82+ entries across top-level and nested toolchains) with every optional-dependency edge resolved. The original lockfile repair needed only `npm install --package-lock-only` under npm 11 or newer. Avoid deleting `package-lock.json` for a clean re-resolve, which ignores currently pinned versions across transitive packages; upgrade targeted packages with `npm install --package-lock-only` instead. See the "Dependencies and the lockfile" notes in `AGENTS.md` for how to refresh it.

`.nvmrc` pins `22.23.2`, which the build image preinstalls. It is no longer what stands between the repo and the `npm ci` failure — the lock itself is correct now, and `npm ci` passes under both npm majors. The pin stays as reproducibility insurance: pinning Node pins the npm that ships with it, so the build environment cannot drift under us again.

## 11. Gaps and prioritized backlog

Risk-ordered; effort is rough (S = under an hour, M = a session, L = multi-session).

| Priority | Gap | Risk if unaddressed | Effort |
| --- | --- | --- | --- |
| P0 | `npm test` is not wired into any CI workflow — a red suite can merge to `main` silently. | Any regression (including every one cataloged in §4) can ship unnoticed; this is the single biggest gap in the whole plan. | S — add a GitHub Actions workflow running `npm test` on `pull_request` and `push: main`, mirroring `schema-drift.yml`'s Node setup. |
| P1 | No browser-driven E2E suite (Playwright or similar) against `wrangler dev`. | Every UI regression (§4 #4, #12, #15) depends entirely on a human running §6 by hand before release; easy to skip under time pressure. | L — stand up Playwright against `npm run dev`, start with the Quickplay smoke (§6) as the first scripted flow. |
| P1 | Quick Match bot-backfill disclosure copy (§4 #4) has no automated assertion. | The copy could regress to "undisclosed" again with no test catching it. | S — a `public/src/*.test.js` assertion on the disclosure string being present in the relevant template/module. |
| P2 | No WebSocket message-shape contract test. | A field rename/removal in `hello`/`youAre`/`state` breaks the client with no test signal until manual §6 catches it. | M — a small schema/shape assertion layered onto existing `server/*.test.js` DO tests. |
| P2 | No multi-room load test or latency benchmark; the ten-player private-room test (§7) covers one room's behavior. | Unknown behavior under realistic concurrent-room load; a single-room capability regression does not establish service capacity. | M — synthetic multi-room, multi-socket vitest scenario, or a scripted load probe against `wrangler dev`. |
| P2 | Auth-flow coverage covers Google sign-in, account linking and password reset (`worker/auth.test.js`) plus bearer sessions, self-service account deletion and optional Sign in with Apple (`worker/mobile-auth.test.js`), but email/password sign-up validation and session expiry have only incidental route coverage. | An auth regression in those paths could ship without any test failing. | M — extend `worker/auth.test.js` over those paths. |
| P3 | No standing accessibility audit (axe-core/Lighthouse CI) beyond the two widgets called out in §9. | Contrast/keyboard-nav/ARIA regressions elsewhere in the app (lobby, race screen, results) go uncaught. | M — add axe-core as a dev dependency and a scripted check against key screens, gated manual for now via §6-style checklist as an interim step. |
| P3 | No automated timing assertion (§7); the ten-player test bounds message counts only. | Animation jank or slow delivery can escape the functional and message-count checks. | M — add frame-timing and delivery-latency measurements. |

## 12. Running everything headlessly

Single command for the full suite:

```bash
npm test
```

That is the `node --test` layer followed by `vitest run --passWithNoTests`; the `test` script
in `package.json` is the authoritative command (which files each runner claims, and which
flags the layer needs), and its output is the authoritative test count.

Individual pieces:

```bash
# node --test layer only. --experimental-test-module-mocks is not optional: without it
# lobby-handoff.test.js, which stubs partysocket via mock.module, fails rather than skips.
node --experimental-test-module-mocks --test public/src/*.test.js server/room-stats.test.js server/captcha.test.js migrations/*.test.js scripts/*.test.mjs

# vitest layer only (Worker routes + Durable Object logic, real D1 bindings)
npx vitest run

# a single test file, either runner (keep the flag for public/src — see above)
node --test server/room-stats.test.js
node --experimental-test-module-mocks --test public/src/ui.test.js
npx vitest run server/room-identity.test.js

# schema-drift check against live prod/preview D1 (needs sqlite3 + wrangler login)
npm run check:schema
npm run check:schema -- --db prod
npm run check:schema -- --db preview
```

Nothing above requires a browser, simulator, or GUI — every command runs in a plain
terminal. The only things this plan documents that are *not* headless are the manual
scenarios in §6 (they need a real browser) and `npx wrangler deploy` (a live-traffic-
affecting action, never run as part of routine test verification).

# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Add durable project-specific notes here as they are discovered through real work.

## Room identity: two ids, only one of them public

A room player carries two identifiers, and conflating them is a takeover bug:

- `player.racerId` — the client's `localStorage` racerId, sent only in `hello`. It is
  the **reconnect credential**: presenting it is the sole proof that a socket owns an
  existing seat. Server-side only; `publicPlayer()` strips it, alongside `deviceId`/`userId`.
- `player.id` — an ephemeral `p-<n>` id minted per room (`nextBroadcastId`). This is the
  wire identity: `youAre`, every `playerId` field, `disconnectDeadlines` keys, and the
  client's lane keying (`laneId` in the runner events and `lane.dataset.laneId`, named so
  that nothing client-side reuses the credential's name) all use it. Non-UUID on purpose,
  so `handleHello`'s UUID gate makes a broadcast id unusable as a credential.

A seat also records `player.connId`, the socket that most recently claimed it. The
racerId says *which* seat a socket may act on; `connId` says which socket's close is
that seat's departure. Without it, two sockets holding the same racerId (second tab,
auto-reconnect beating the old close) both resolve, and the stale one's `onClose`
schedules an eviction against a live player. `ownsSeat()` gates only the eviction path
— never seat resolution — and demands a real owner *and* a real `connection.id`, so two
unknowns never match. Any new server-only seat field must be added to `publicPlayer()`'s
destructured strip list; it rides `...rest` onto the wire otherwise.

A broadcast id is only unique within one incarnation of `state`: its counter (`nextPid`)
is reset by `freshState()` on idle cleanup, so `p-1` is handed out again to a later
arrival while a long-lived socket may still hold it. Connection state therefore carries
*both* halves, and `playerFor()` — the chokepoint every handler and `onClose` go through —
requires both to match. Never resolve a socket to a seat by broadcast id alone.

Anything a room broadcasts reaches sockets that have not said `hello` yet (`onConnect`
pushes `publicState`), so every new broadcast must go through `publicPlayer()`.
`server/room-identity.test.js` and the hygiene tests in `server/public-room.test.js` fail
if a secret reaches the wire.

## `device_id` is a secret, paired with a server-minted browser proof

`device_id` sits in `localStorage` for anonymous race attribution, so possession of the raw
UUID alone is not treated as authority to read stats or claim history:

- **Browser binding + short-lived claim proof** (`worker/device-proof.js`,
  `POST /api/device-proof`): the server mints a 7-day `HttpOnly; SameSite=Lax` signed cookie
  (`ar_device_bind`) binding `device_id` to an opaque `bindId` (only when the browser already
  holds that cookie or `device_id` has zero rows in `race_results` yet — also set on a fresh
  device's first `POST /api/race-result` or `POST /api/matchmake/join`). Before claiming on
  email signup (`worker/auth.js`) or OAuth first-username-set (`worker/routes/me.js`), the
  client fetches a 10-minute `claimProof` bound to `(deviceId, bindId)`, and both claim paths
  require both the short-lived `claimProof` and the matching `ar_device_bind` cookie.
- **`GET /api/stats/by-device/:id`** requires a valid `ar_device_bind` cookie for that
  `device_id` (401 otherwise) and responds with `Cache-Control: private, no-store`.
- **Log redaction**: `worker/logger.js` structurally redacts `device_id`, `deviceId`,
  `racerId`, `racer_id`, `claimProof`, and `claim_proof` in structured log contexts so none
  reach Workers Observability (`head_sampling_rate: 1`).

## Room lifecycle: private rooms wind down, public ones do not

Every timer a room owns shares one DO alarm slot, coalesced by
`scheduleNextAlarm()` — add a deadline there or it never fires. In a room that
expires when idle it rewrites the alarm only when the new deadline is earlier,
or later by more than `ALARM_SLOP_MS`; the idle clock moves on every client
frame, and paying a durable `setAlarm` for each one is what that skip avoids.
An alarm firing up to a slop window early costs a wake-up, nothing more —
`onAlarm()` re-derives its deadlines and reschedules. Rooms without an idle
clock (public) keep writing every changed deadline exactly, since they only
move one a few times per match. Several timers now run side by side, and they
are deliberately different mechanisms:

- **Reconnect grace** (30s) and **empty-room cleanup** (5 min) — unchanged, and
  the cleanup still re-mints state, which is what resets `nextPid`.
- **Idle winddown** (30 min, private only) — `PRIVATE_ROOM_IDLE_MS`. Driven by
  `state.lastActivityAt`, which `touchActivity()` bumps on connect, close, and
  any *recognized* client message. Alarm ticks are not activity, so a race
  nobody is answering is idle. It ends in `expireRoom()`: state becomes an
  `EXPIRED_ROOM_STATE` tombstone, the alarm is dropped (kept only while the
  result outbox still owes rows, until they settle or expire), and everyone
  attached gets `room-expired` and a closed socket. The same winddown runs on
  the much shorter `UNJOINED_ROOM_IDLE_MS` while nobody has joined the room at
  all — see "A room name is reserved, never merely drawn".
- **Race deadline** — `raceDeadlineAt()`, both rooms. `isRaceComplete()` alone
  never ends a race a connected racer refuses to finish, so two bounds back it:
  the grace the *first* finisher arms (`armRaceGrace()`, value `raceGraceMs()`)
  and a ceiling on the race as a whole (`RACE_MAX_MS_PER_PROBLEM`) for the race
  nobody finishes at all. Either fires `finishRace()` — the ordinary ending,
  dnf included — so there is no separate timeout path to keep in step.

Traps this arrangement sets:

- **A seat that carries a `finishMs` owns its result from that moment.** The
  race end is now routinely minutes after a racer crosses the line, and quitting
  or closing the tab in between must not rewrite their row: `dropRacer()` is the
  only place `dropped` is set and refuses a finisher, and both rooms'
  `removePlayer` hold every seat that departs mid-race (through `dropRacer()`)
  instead of splicing it, so `finishRace()` can still build its payload — a
  finish, or a dnf row for a straggler. The hold is what makes Quick Match's
  `players.length === 0` cleanup gates lie, so `finishRace()` prunes `departed`
  seats alongside the bots; `handleHello` clears the flag when the seat is
  claimed again. Coverage: `server/room-race-deadline.test.js`.

- **The alarm time is durable; the timestamp behind it is not.** Bumping
  `lastActivityAt` without persisting means a DO evicted before its alarm wakes
  with a stale clock and winds a live room down early. `flushActivity()` exists
  for the handlers that reply without persisting; keep new ones behind it. It
  is the idle clock's write and not a handler's, though: it returns early on
  `expiresWhenIdle()`, so a public room never flushes at all and every handler
  that mutates race state has to `persist()` for itself. Coverage:
  `server/room-answer-persistence.test.js`.
- **`PublicRaceRoom.expiresWhenIdle()` returns false**, and everything winddown
  reads that hook. Quickmatch rooms are single-shot and unlinkable, so
  auto-start, idle cleanup, and post-finish cleanup (`POST_FINISH_CLEANUP_MS`,
  enforced via `cleanupAfterFinish()` even while sockets remain attached)
  reclaim them. A refused or post-finish-evicted socket still
  lands a Quick Match player on the expired screen, which is why
  `expiredScreen()` picks its copy and exit by mode. Gate any new lifecycle
  behavior on the same hook. It is also why the race deadline above is not
  gated on it: quickmatch has no winddown to fall back on, so it is the only
  thing bounding a public race.
- **The race grace is not the solo game's `GRACE_PERIOD_MS`** (5s, in
  `public/src/runner.js`). That one is armed by the human's own finish, so the
  racers it cuts off are always bots; in a room they are people, and
  `raceGraceMs()` is scaled to the race length instead. Keep them separate.
  Arming is driven by a graded answer (`handleAnswer`, or `gradeCatchUp` for a
  reconnect batch), so bots — which never answer — neither arm nor are held by
  the window, matching `isRaceComplete()`'s human-only view in public rooms.
  Coverage: `server/room-race-deadline.test.js`.

For a private room the 5-minute cleanup no longer deletes DO storage — it
re-mints state and persists it, carrying the idle clock forward — so an expired
private room leaves a small storage row behind for good. Nothing wakes the DO
to collect it; it is cleared lazily, by `reserveRoomName()` when the name is
drawn again or by the `EXPIRED_ROOM_TTL_MS` check in `onStart()` if someone
connects after 24h. That unbounded-but-tiny growth was accepted deliberately:
it is the price of the expired screen, and a collector alarm would cost more
than the row.

The tombstone answers for the room name for `EXPIRED_ROOM_TTL_MS`, because room
ids are three words from a ~13k-combination list and a new room really can draw
an expired one's name. `POST /api/rooms` clears it via the `reserveRoomName()`
RPC — which runs *before* `onStart()`, so it reads storage itself rather than
trusting `this.state`, and writes partyserver's `__ps_name` itself: a bare RPC
skips the initialization that records it, and without it the alarm it arms
wakes with no `this.name`. Any new RPC that arms an alarm needs the same. Coverage: `server/room-winddown.test.js` (server) and
`public/src/room-expiry.test.js` (the client contract in `room-expiry.js`).

## A room name is reserved, never merely drawn

The 13,248-name list (`public/src/handles.js` × `server/room-id.js`) is small
enough that collisions are a birthday problem in the number of *live* rooms, not
a rarity: the chance some pair among 50 allocated names collides is ~8.8%, and
~31.2% at 100. So `POST /api/rooms` allocates through
`allocateRoomId()` (`server/room-id.js`), which draws up to `ROOM_ID_ATTEMPTS`
names and keeps the first whose `reserveRoomName()` says yes. Three things about
that hold it together:

- **The reservation is the DO's read-then-write, and it has to stay there.** A
  Durable Object is single-threaded per name and its input gate stays shut
  across those storage awaits, so two creations that drew the same name
  serialize inside the RPC and only the first finds it free. The same check
  hoisted into the Worker — "ask, then return the name" — is not a reservation:
  both callers see free and both get the name.
- **A live room is any state that is not a tombstone, occupancy irrelevant.** A
  room created a moment ago has no players yet, so anything keyed on
  `players.length` would hand its name to the next caller.
- **Live state with nobody in it must always carry a fuse, whichever path
  minted it.** Because a live row is what makes a name unreservable, an unjoined
  room that nothing will ever wake spends its name permanently. So the two
  places such state is born both mark `state.unjoined` and arm the alarm:
  `reserveRoomName()`, and `onStart()` on a fresh mint. The second one is not
  optional — partyserver runs `onStart` before it looks at the `Upgrade` header,
  so a plain `GET /parties/race-room/<name>` carrying an unexpired nonceless pass
  persists a lobby and then 404s, and unmarked those rows would 503 every real
  creation for good.
  An unjoined room winds down after `UNJOINED_ROOM_IDLE_MS` (2 min) instead of
  `PRIVATE_ROOM_IDLE_MS`, because `POST /api/rooms` is unauthenticated and
  metered only by a coarse per-IP ceiling: at a 30-minute hold, a few requests
  a second would take all 13,248 names. Two minutes is generous for the only
  client that legitimately holds a name it has not joined — the creator's
  socket is opening while the `POST` response is still in flight. The flag is
  dropped by the first seat `handleHello()` creates, so the short clock can
  never shorten a room somebody is in, nor one that emptied out after having
  someone (the idle-cleanup re-mint carries the clock forward and never
  re-marks it). The cost accepted in exchange is that every created room —
  joined or not — leaves a storage row, on the same reasoning as the tombstone
  row above.

Exhausting the attempts is a `503`, never a fallback to the last name drawn;
`public/main.js`'s create-room button already surfaces a non-ok response. A
throwing reservation counts as taken for the same reason — an unproven claim is
not a name we own. Coverage: `server/room-allocation.test.js`.

Private rooms are **unlisted, not account-controlled**, and that is a deliberate
product decision rather than a gap to close: the room name is still cheap to
enumerate, but a *new* seat needs a server-signed admission pass for that room,
mode, and (for private rooms) reserved incarnation. It rides in the invite link;
the Worker checks it on every `/parties/*` request (and caps those per IP) and
hands the room its verdict and verified incarnation nonce. A seat is its own
admission: a `hello` presenting a seated racerId reconnects with or without a
pass, so open pages survive a deploy. The pass's 10-minute expiry bounds only
creating or reviving unreserved/public room state — `RaceRoom.fetch` refuses,
before `onStart` can mint anything, anything other than a fresh nonceless pass
when the room has no live state, any pass whose incarnation does not match a
live room's, and a pass-less request when it has no human seat. Reserving fixes
who *creates* a room, while the pass stops a guessed name or earlier incarnation
from minting room state, entering a stranger's reused room, or seating a bot. Do
not add a join capability, invite code or account admission check without a
fresh decision.

## Every one-shot room broadcast needs a snapshot equivalent

A reconnecting or reloading client gets a `state` snapshot, never a replay, so
any message the room sends exactly once at a transition has to be reconstructible
from `publicState()`. `race-start` and `bot-timelines` are both sent once at the
countdown→racing edge, and `createRemoteRunner` rebuilds both from a `racing`
snapshot (`public/src/remote-runner.js`) — without that the race screen stays on
its initial paint: input disabled, every car at the line, score 0.

A snapshot has to reconcile an *already mounted* runner too, and that is the
harder half: a PartySocket auto-reconnect reuses the existing runner, so
`beginRace()` no-ops and only the snapshot's own corrections are news. Applying
them silently leaves the screen painted from the last event it saw. Worse, the
snapshot is allowed to *contradict* this client — an answer whose frame died
with the socket leaves an optimistic finish the room never recorded — so
`reconcilePlayers()` takes the server's score and finish verbatim, including a
`null` that revokes a finish, and `announce()` emits what moved. There are two
exceptions. Bots: the room parks them at 0, so their progress is client-owned.
And this client's own row while its reconnect `catch-up` batch drains in a
`racing` room: that snapshot is from before the batch was graded, so the
`catch-up-ack` supplies the room's position instead.

The terminal transition needs the same treatment. `finish` is sent once, and a
race now ends on a deadline rather than only when everyone finishes, so a socket
that was away misses it and reconnects into a `finished` snapshot instead.
`settleRace()` is that one-time transition however it is learned. It ranks from
the local `racers`, never from the snapshot's player list: `PublicRaceRoom`
strips bots and departed seats from `state.players` as it ends the race, so that
list is not the podium.

Bots are the sharpest case of that rebuild, because they have no snapshot state
until the race ends: `PublicRaceRoom` holds every bot row at `score: 0,
finishMs: null` until `finishRace()` finalizes it, so mid-race bot progress
exists only on the client,
derived from the timelines. The replay therefore catches them up from
`botTimelines` before it emits anything — the race screen ranks the local player
against whatever `runner.racers` says at that moment, and a bot still on the
start line is a first place the player did not earn.

The client's own handoff order is the trap, twice over.

`main.js`'s `handleRoomRaceStart` — reached through `attachLobby`'s `onRaceStart`
callback — constructs the runner and only then hands it to `attachRaceUI`, so
a start derived at construction has no listeners yet; the runner holds it and
delivers it on first `on()` — and only the *first*, so nothing may subscribe
ahead of the race screen. Anything new that bootstraps from the initial snapshot
has to do the same, and has to replay every field the screen paints from events
rather than from `runner.racers`: `advance` for score and car position, `drop`
for a greyed lane. `dropped` is the one that also gates the start, because the
room keeps a dropped seat in `state.players` (for the DNF row) and ignores its
answers — enabling its input hands back a box where typing does nothing.

And a snapshot says what the room is doing before it can say who *you* are:
`onConnect` pushes `state` ahead of `hello`, so the first one a reloading player
receives is `racing` with `youAre: null`. Without a seat id nothing is aliased to
`'player'` and `attachRaceUI` throws reading that racer's score — before it
subscribes, so the runner's owed start is never collected and the latched
`raceStartHandled` cannot be retried. The seat id is therefore part of the
handoff condition in `lobby.js`, not a value it merely forwards.

A replay also breaks assumptions the live path made for free. `showFinishBanner`
counted every finisher to get a place, which is only yours while you are the
newest one; reloading after someone passed you made it count them too. It now
takes the place off `rankRacers` — the one ranking, which the podium under it
draws and the server sorts by — so the screen cannot contradict itself. Suspect
any race-screen arithmetic that reads "right now" state. `public/src/ui.test.js`
drives the race screen over a DOM stub for exactly these, and
`public/src/lobby-handoff.test.js` covers the gate itself — the real
`attachLobby` over a stubbed PartySocket, DOM and localStorage.

## Dependencies and the lockfile

For npm 12 installs, `package.json`'s `allowScripts` is the reviewed install-script
policy; setup and approval maintenance are in `docs/testing.md` under "Clean install
with npm 12". A successful `npm ci` alone does not prove native test bindings work:
always follow it with the full `npm test` when changing that policy.

The Cloudflare Workers build runs `npm ci`, which hard-fails unless `package-lock.json`
records the optional platform packages for *every* platform (`@esbuild/*`,
`lightningcss-*`, `@rolldown/binding-*`, `@img/sharp-*`, `@cloudflare/workerd-*`,
`fsevents`) — not just the `darwin-arm64` ones a Mac install needs. npm 10.x tolerates a
lockfile missing them; npm 11.x rejects it. `.nvmrc` pins the build's Node (and therefore
its bundled npm), so treat that pin as build configuration, not a local preference.

When changing dependencies:

- Refresh the lockfile with **npm 11 or newer** — run `npx npm@11 install --package-lock-only`,
  which works without leaving `.nvmrc`'s Node 22 (it bundles npm 10, and npm 10 will not add
  the foreign-platform entries back, nor will CI on Node 22 notice they are gone).
- **Never** delete `package-lock.json` to regenerate it from scratch. A clean resolve
  ignores currently pinned versions across transitive packages; upgrade targeted packages
  with `npm install --package-lock-only` instead.
- Sanity check before committing: the lockfile should record all multi-platform optional
  entries (82+ across `@esbuild/*`, `@cloudflare/workerd-*`, `lightningcss-*`, etc.), and
  `npm ci` should pass on the newest Node you have, not only on `.nvmrc`'s.

## Tests run under two runners

`npm test` runs `node --test` (pure logic in `public/src/`, plus the migration
tests) and then `vitest run` (Worker routes and Durable Objects, against real
bindings via `@cloudflare/vitest-pool-workers`). A test file's directory decides
which runner claims it — see `vitest.config.js` `include`/`exclude` and
`docs/testing.md`; pure-helper files under `server/` (`room-stats.test.js`,
`captcha.test.js`) are claimed by `node --test` via the explicit list in
`package.json` and must stay in vitest's `exclude`. Each Worker test file gets
its own ephemeral D1, built from `migrations/` — see below.

The client race runners are tested under `node:test`'s `mock.timers`
(`public/src/runner.test.js`, `remote-runner.test.js`). One trap: `tick(ms)`
fires only the timers already due when it is called, not a timer a callback
chains after itself, so a countdown or bot schedule has to be walked one tick
at a time. `requestAnimationFrame` does not exist under Node; both runner tests
install a queue-and-flush shim on `globalThis` for the bot-timeline ticker.

`getConnections()` is an **iterator**, not an array — partyserver walks the
hibernating sockets lazily — so array methods on it throw at runtime. Room test
stubs must return one (`connectionIterator()` in `server/room-captcha.test.js`);
a stub that hands back the array itself makes `.find`/`.filter` look fine in CI
and break in production.

Room tests answer with zero typing delay, which finishes races in single-digit
milliseconds — under the captcha trigger (below) whenever the race is the
standard ten problems. Suites that assert on persisted rows from a ten-problem
race backdate `state.raceStartedAt` after the countdown to a human pace
(`server/room-captcha.test.js` shows the pattern).

## Active verification: the superhuman-pace captcha

The captain's chosen anti-cheat direction (Option B) keeps instant local answer
checking during races and uses Cloudflare Turnstile for active verification:
the flat 200 ms passive floor stays, and a server-timed finish at or faster
than `CAPTCHA_TRIGGER_MS_PER_PROBLEM` (650 ms/problem, inclusive `<=`, closing
the old >=5,000 ms bypass; evidence in `worker/plausibility.js`) makes the room
hold that racer's row and send a targeted `captcha` message
(`provider: 'turnstile'`, `siteKey`, `challengeId`, `action`, `remainingMs`)
with `CAPTCHA_TIMEOUT_MS` (60 s) to submit a Turnstile token via
`captcha-token`. Only the standard ten-problem race is ever challenged —
`needsCaptchaTrigger` gates on `CANONICAL_RACE_LENGTH`, because that rate is
what the evidence covers and what a leaderboard ranks; a five-problem private
room is fast for honest reasons and has no board to reach. Pass (via
Cloudflare `siteverify`) → the row inserts normally; rejected/invalid token,
deadline, supersede, or missing Turnstile keys (`captcha_unconfigured`, fail
closed) → `insertRaceResult` is called with a plausibility override storing
`suspect=1`/`captcha_*`, which excludes the row from leaderboards and
recent-finishes through the existing `suspect = 0` predicates. Never a ban.

**A challenge belongs to the racer who earned it, not to the race.** That is the
whole shape of the lifecycle, and every part of it follows:

- It is issued the moment that racer's `finishMs` is stamped — in
  `handleAnswer` for a live finish, in `gradeCatchUp` for a reconnect batch —
  so the budget runs from *their* finish. Issuing at race end would aim the
  clock at whoever waited longest for the stragglers — which is always the fast
  racer the feature exists to check.
- Only their own token submission, their own deadline, or their own next
  challenge (settled as `captcha_superseded`) settle it. `handleRematch`,
  `removePlayer` and a room reset all leave it alone; `resetForRace` explicitly
  does not clear `captchaChallenges`. A host must not be able to fail a guest's
  verification by clicking Race Again.
- It is self-contained: the challenge carries the `challengeId`, `action`, and
  the row payload itself, so nothing the room does later can change what it
  verifies or stores.
- **Issuing it transfers ownership of that race's row, permanently.**
  `issueCaptchaChallenge` sets `player.resultHeld`, and `queueRaceResults`
  skips on that flag — never on "a challenge is still open". Because the
  challenge opens at the racer's own finish, it normally settles (and deletes
  itself) *before* `finishRace()` runs, so a guard
  that reads the live challenge map lets the race end write a second row — and
  on the timeout path that second row goes through `assessPlausibility`, comes
  out `suspect = 0`, and puts an unverified finish straight onto the board.
  `resetForRace` clears the flag with the other per-race player fields, and
  `publicPlayer()` strips it.
- Client-side it is a room-lifetime overlay (`captcha-ui.js` over
  `captcha-session.js`), attached in `enterRoom` and mounted on `document.body`,
  never inside the race screen. It lazy-loads the Turnstile script only when a
  challenge arrives. `handleHello` re-offers a pending challenge on every
  reconnect, and that is only useful if the listener survives a full page
  reload onto the room lobby.

Other invariants that are easy to break:

- `TURNSTILE_SECRET_KEY` never leaves the DO; only the public `TURNSTILE_SITE_KEY`
  rides the `captcha` wire message. When either key is missing from `env`,
  `issueCaptchaChallenge` fails closed (`captcha_unconfigured`).
- `handleCaptchaToken` sets `challenge.verifying = true` before awaiting
  `verifyTurnstileToken` (an outbound `fetch`, across which the DO input gate
  is open) so concurrent token frames or alarm ticks cannot race settlement.
- `state.captchaChallenges` is server-only: `publicState()` strips it like the
  player fields.
- A challenge is keyed to its seat (resolved through `playerFor`) and
  single-use (`resolveCaptchaChallenge` deletes it).
- Bots never verify: `issueCaptchaChallenge` skips them, which matters because
  quickmatch bot timelines can sit inside the trigger zone.
- The `captcha` message carries `remainingMs`, not the absolute deadline: the
  client's clock is not the DO's, and a re-offer has to show what is left of the
  original budget rather than restarting it.
- The plausibility override is a named third argument to `insertRaceResult`, and
  the room's race time (`played_at`) a named fourth; neither is a payload field.
  `payload` is built from a request body on the solo path, so an override read
  off it would be one `{...body}` away from letting a client clear its own
  suspect flag.

## `public/` has no build step

Static assets are served byte-for-byte by wrangler's ASSETS binding, so there is
nowhere to substitute a build-time constant into client code. The Worker *is*
bundled by esbuild, so build-time values are read there and sent to the client
(or stamped server-side) rather than injected into the page — `worker/version.js`
is the worked example. Deploy identity comes from the `version_metadata` binding
rather than `package.json`, whose version is hand-bumped and stale.

## `wrangler.jsonc` bindings never reach `env.preview`

Wrangler splits config into keys a named env inherits from the top level
(`compatibility_date`, `compatibility_flags`, `main` — which is why they are
declared once) and keys it does not. Every binding is in the second group:
`d1_databases`, `kv_namespaces`, `durable_objects`, `ratelimits`,
`version_metadata`, `vars` and friends must be repeated inside `env.preview` or
preview silently deploys without them. Adding a binding is therefore always a
two-place edit.

## Database schema

Two D1 databases must stay in lockstep: `arithmetic-racer` (prod) and
`arithmetic-racer-preview` (every PR preview build). Read `migrations/README.md`
before touching anything schema-shaped — it has the apply procedure and the
renumbering history.

Two sharp edges it documents, worth knowing before you read it:

- **Never run `wrangler d1 migrations apply`.** Migrations go on with
  `npm run migrate:prod` / `migrate:preview` (`wrangler d1 execute --file`).
  The `d1_migrations` ledger in prod is a fossil listing only `0001`/`0002`;
  preview's is empty. `apply` would replay non-idempotent DDL over
  databases already at head.
- **`npm run check:schema` is the authority on what is applied**, not the
  ledger. It replays `migrations/` into scratch SQLite and diffs against both
  live databases. Run it after any migration.

Changing a `CHECK` constraint or dropping a column requires a full table rebuild
in SQLite, which silently discards the table's indexes and foreign keys unless
they are recreated; `migrations/migrations.test.js` exists to catch exactly that.
A migration that *rewrites data* carries the other kind of risk, and gets its own
test file — `migrations/points-backfill.test.js` is the pattern. A wrong one-shot
backfill can only be undone by another migration.

Worker tests build their D1 from `migrations/` via `applyD1Migrations`
(`worker/test-setup.js`, wired in `vitest.config.js`), so filename order is
executable — a migration must sort after whatever it depends on. Do not
reintroduce hand-written DDL in test files; that drift is what this replaced.
The one legitimate exception is a deliberately *older* shape: `admin.test.js`
and `contact.test.js` rebuild `contact_messages` as `0006` left it, to exercise
the missing-column fallback a migration-lagging deploy hits.

## The admin dashboard is the real delivery path for contact messages

`/admin/?token=…` is where contact messages and bug reports are actually read.
The notification email in `worker/routes/contact.js` has never fired in
production — `CONTACT_EMAIL` is not configured
on the Worker — so treat that path as decoration and the D1 row plus the
dashboard as the delivery guarantee.

## Scoring is siloed per difficulty

`race_results.points` and the PPM derived from it are per-difficulty pools that are never
weighted, summed, or ranked against each other — easy/medium/hard are three separate
games. Anything aggregating them must `GROUP BY difficulty`. Rationale and formula:
`worker/race-score.js` and `migrations/0009_race_results_points.sql`.

## Public views of `race_results` share two rules

`race_results` holds two populations that look identical in the table and are not
interchangeable. A row with `room_id IS NOT NULL` was *counted by the server*: the Durable
Object validated each answer against its own problem sequence and stamped `finishMs` from
its own clock. A row with `room_id IS NULL` is *self-reported* — `POST /api/race-result`
stores what the browser sent, bounded only by `worker/plausibility.js`.

So any endpoint that shows race results to somebody other than their owner — a feed, a
board, anything new of that shape — has to settle both of these, and the answers are
already written down:

- **Eligibility.** `room_id IS NOT NULL AND suspect = 0 AND finished = 1 AND
  finish_time_ms > 0`. Only server-counted rows belong in a public claim. Anything
  *comparative* (the leaderboards; anything ranking racers against each other later) must
  additionally join `"user".username` rather than listing anonymous rows — `device_id` is a
  private identifier that never goes on the wire. Private, self-directed views (the profile
  screen, admin) deliberately do not filter at all: your own history should include your own
  solo races. The reasoning in full, including where an *activity* feed legitimately diverges
  from a *ranking* (anonymous racers), is the header comment of
  `worker/routes/recent-finishes.js`; `worker/routes/leaderboard.js` carries the ranking side
  of the argument, and `public/src/leaderboard-period.js` owns the UTC calendar windows every
  board uses — it sits under `public/` because the lobby needs it too and only that import
  direction resolves (see its header).
- **Reading `points` can 500 the page.** The column arrives in migration 0009, migrations
  are applied by hand while the Worker deploys from a push, so a live build can be one
  migration ahead of the database. New readers of a recently-migrated column should go
  through `withColumnFallback` in `worker/db.js` — pass two compiled forms and it retries
  the column-free one only on `isMissingColumnError` — rather than hand-rolling the
  try/catch a fourth time. PPM is derivable from older columns, so only points need the
  fallback. `worker/routes/recent-finishes.js` and `worker/routes/me.js` are worked
  examples, and their tests drop the column to prove the fallback.

Provenance is not the only axis. A rate is only comparable against races of the
same length, and length is caller-chosen: Quick Match is fixed at ten problems but
a private-room host may set anything in [5, 50] (`server/room.js`), which
`room-stats.js` writes to `problems_total`. Five problems in 2.5s is 120 PPM
without anyone going faster, so a public ranking must also filter
`problems_total = 10` — the standard race, which is `freshState().raceLength` in
`server/room.js`. That is the constant to keep in step: it is what every
board-eligible row's `problems_total` is copied from, and a leaderboard test
asserts the two are equal so a drift empties every board loudly rather than
silently. (`RACE_LENGTH` in `public/src/runner.js` is the *solo* race — same
number, but those rows never reach a board.) Same reasoning as the difficulty
silo, different column.

Both of those columns — and the `finished` flag under them — are stamped by
`buildRaceResultPayload` from `state.lastRace`, the snapshot `finishRace()` pins
of the race that just ran, never from live `difficulty`/`raceLength`. `finished`
is a configurable state and a D1 insert is a subrequest rather than a storage
operation, so the input gate stays open across the per-player insert loop and a
host's `set-config` or `rematch` lands in the middle of it. Every payload is
therefore built before the first insert. Anything new that writes a race row
belongs on the same side of that line; `server/room-config.test.js` drives both
interleavings.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

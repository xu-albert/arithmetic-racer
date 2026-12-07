# Phase 6: Private Rooms — Architecture & Onboarding Summary

> **Plan retired:** Private multiplayer rooms shipped on `main` and have since evolved substantially (identity split, room name reservation and admission passes, idle winddown, scaled race deadlines, active verification, and `race_results` persistence). The original step-by-step implementation plan (Tasks 1–10, pre-launch wire sketches, and obsolete 5s-grace / storage-deletion rules) has been removed; use git history if you need the historical plan.

## Architecture overview

Private rooms run on Cloudflare Workers + Durable Objects via PartyServer (see [hosting-comparison.md](./hosting-comparison.md) for the hosting decision):

- **Worker entry (`server/server.js`):**
  - `POST /api/rooms` (`worker/routes/rooms.js`) reserves a three-word room slug via `allocateRoomId()` (`server/room-id.js`) and returns the room id and signed admission pass.
  - `/parties/*` requests (including WebSocket upgrades) are rate-limited per IP, checked for admission passes (`server/admission-pass.js`), stamped with cookie-authenticated user headers for race rooms, and routed to the room Durable Object via `routePartykitRequest` (`partyserver`).
  - Requests that do not match an API, admin, or party route fall through to `env.ASSETS` (`public/` has no build step).
- **Durable Object (`server/room.js`, `RaceRoom`):**
  - One hibernating Durable Object per private room, persisting state in `ctx.storage`.
  - Coalesces all room timers (countdown, race deadline, reconnect grace, empty-room cleanup, idle winddown, captcha deadline, result outbox retries) onto the single DO `alarm()` slot via `scheduleNextAlarm()`.
  - `PublicRaceRoom` (`server/public-room.js`) extends `RaceRoom` for public Quick Match.
- **Shared pure ES modules:** `public/src/game.js`, `public/src/handles.js`, `public/src/room-config-rules.js`, `public/src/room-expiry.js`, `public/src/catch-up-rules.js`, and `public/src/protocol.js` have no browser dependencies and are imported directly by both the client and the Worker/DO.
- **Frontend room stack (`public/`):**
  - `public/main.js` handles `?room=<slug>` routing and wires room creation.
  - `public/src/identity.js` manages the browser's `localStorage` identities (`racerId`, `deviceId`, and guest handles).
  - `public/src/room-client.js` wraps `partysocket` for connection, `hello` handshake, and reconnect.
  - `public/src/lobby.js` drives the pre- and post-race lobby UI (player list, host config, invite modal).
  - `public/src/remote-runner.js` adapts room WebSocket events and `state` snapshots to the same runner interface as `public/src/runner.js`, so `public/src/ui.js` (`attachRaceUI`) renders solo and multiplayer races identically.

## Authoritative references

Do not rely on historical Phase 6 assumptions; read the current docs and code:

- **[`AGENTS.md`](../AGENTS.md)** — canonical reference for room invariants and post-launch behavior:
  - *Room identity*: `player.racerId` (private reconnect credential) vs. ephemeral `player.id` (wire identity), `connId` ownership, and `publicPlayer()` stripping.
  - *Room lifecycle*: DO alarm coalescing, private idle winddown and tombstones, unjoined-room fuse, scaled race deadline and whole-race ceiling (distinct from solo `GRACE_PERIOD_MS`), reconnect grace, and empty-room cleanup.
  - *Room name reservation & admission*: `allocateRoomId()` / `reserveRoomName()` and server-signed admission passes.
  - *Snapshots & handoff*: reconstructing transitions from `publicState()`, `reconcilePlayers()`, `settleRace()`, and `attachLobby` → `attachRaceUI` handoff order.
  - *Active verification & persistence*: superhuman-pace captcha lifecycle and pinning `state.lastRace` for `race_results` writes.
- **[`docs/testing.md`](./testing.md)** — automated test suites (`npm test`) and the current manual multiplayer test matrix.
- **[`docs/hosting-comparison.md`](./hosting-comparison.md)** — why Cloudflare Durable Objects + PartyServer was chosen.
- **[`README.md`](../README.md)** — local development (`npm run dev`), required `.dev.vars`, and stack overview.

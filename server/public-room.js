// PublicRaceRoom — public quickmatch race room.
// Extends RaceRoom and overrides behavior per docs/superpowers/specs/2026-06-04-matchmaking-design.md §4.2.
//
// Key differences vs RaceRoom:
//   - No "creator" concept; manual start, set-config, and rematch are all disabled.
//   - Difficulty locks at first hello; mismatched difficulty on later hellos is rejected.
//   - Auto-start timer fires the race after a configurable countdown.
//   - Remaining seats filled with bots; bot timelines are precomputed (no per-tick alarms).

import {
  RaceRoom, freshState as baseFreshState, IDLE_CLEANUP_MS, COUNTDOWN_SECONDS,
  rankPlayers, publicPlayer, finalHumanRows, expiredMessage,
} from './room.js';
import { ADMISSION_PASS_TTL_MS } from './admission-pass.js';
import { EXPIRED_ROOM_STATE } from '../public/src/room-expiry.js';
import { MAX_PLAYERS, computeAutoStartDeadline } from '../public/src/auto-start.js';
import { pickBotTiers } from '../public/src/bot.js';
import { computeBotTimelines, scoreBotAt } from '../public/src/bot-timeline.js';
import { seededRng } from '../public/src/seeded-rng.js';
import { generateHandle } from '../public/src/handles.js';
import { generateSequence } from '../public/src/game.js';
import { difficultyFromRoomName } from './lobby-router.js';
import { logError, KINDS } from '../worker/logger.js';

// A failed releaseLobby() RPC leaves the router's pointer naming this room, so
// every pick for the difficulty routes here — the wedged-lane failure. The
// release is retried on the room's shared alarm at this cadence, up to
// LOBBY_RELEASE_MAX_ATTEMPTS in all; past that the router has been unreachable
// for most of a minute and handleHello (plus onConnect on an expired outbox
// stub) is the backstop (every arrival past the lobby re-attempts the release).
export const LOBBY_RELEASE_RETRY_MS = 10 * 1000;
export const LOBBY_RELEASE_MAX_ATTEMPTS = 5;

// How long a finished Quick Match stays alive for players viewing the results
// screen before still-attached sockets are evicted and DO storage is reclaimed.
// Matches ADMISSION_PASS_TTL_MS (10 min): every seated player's pass was
// minted before the race began, so by the time storage is deleted their
// nonceless pass is guaranteed stale and cannot re-mint a lobby on reload or
// wake-from-sleep.
export const POST_FINISH_CLEANUP_MS = ADMISSION_PASS_TTL_MS;

export class PublicRaceRoom extends RaceRoom {
  static options = { hibernate: true };

  freshState(id) {
    return publicFreshState(id);
  }

  async onStart() {
    await super.onStart();
    // A finished public room persisted before post-finish cleanup shipped has
    // no deadline; arm one now so a waking room still reclaims its storage.
    if (this.state.state === 'finished' && this.state.postFinishCleanupAt == null) {
      this.state.postFinishCleanupAt = Date.now() + POST_FINISH_CLEANUP_MS;
      await this.persist();
      await this.scheduleNextAlarm();
    }
  }

  /**
   * Unpin LobbyRouter when a fresh-pass joiner hits an EXPIRED_ROOM_STATE
   * outbox stub: RaceRoom.onConnect closes the socket before handleHello can
   * run its backstop, which would otherwise leave the difficulty lane wedged on
   * this stub for up to RESULT_OUTBOX_TTL_MS. If reclaimRoom() cleared the stub
   * while awaiting the router RPC, still send room-expired and close the socket
   * rather than admitting it into a fresh lobby.
   */
  async onConnect(connection, ctx) {
    if (this.state.state === EXPIRED_ROOM_STATE) {
      if (this.state.difficulty) await this.releaseLobbyFromHello();
      if (this.state.state === EXPIRED_ROOM_STATE) {
        await super.onConnect(connection, ctx);
      } else {
        try {
          connection.send(expiredMessage(this.name));
        } catch {
          /* already closed */
        }
        try {
          connection.close(1000, 'room expired');
        } catch {
          /* already closed */
        }
      }
      return;
    }
    await super.onConnect(connection, ctx);
  }

  /**
   * Quickmatch rooms do not wind down on idleness. They are single-shot and
   * unlinkable — nobody holds a URL to come back to — so auto-start, empty-room
   * idle cleanup, and post-finish cleanup reclaim them instead. A refused or
   * post-finish-evicted socket lands on the expired screen with "Find Another
   * Match" (expiredScreen in public/src/room-expiry.js).
   */
  expiresWhenIdle() {
    return false;
  }

  /** No host in a Quick Match: auto-start, fixed config, no rematch. */
  assignsHost() {
    return false;
  }

  async handleHello(connection, msg) {
    // Check explicit client protocol version before any room-state gate or
    // difficulty lock so stale clients always receive PROTOCOL_MISMATCH.
    if (this.rejectIncompatibleProtocol(connection, msg)) return;

    // Source of truth for difficulty is the room name (prefixed by LobbyRouter).
    // The client's msg.difficulty is sanity-checked but never used to write state.
    // This closes the difficulty-hijack vector where any direct WS connection
    // could permanently lock a fresh room to an arbitrary difficulty.
    const roomDifficulty = difficultyFromRoomName(this.name);
    if (roomDifficulty == null) {
      return this.sendError(connection, 'BAD_ROOM_ID',
        'Public room name is missing a difficulty prefix; reconnect via Find Match.');
    }
    if (this.state.difficulty == null) {
      this.state.difficulty = roomDifficulty;
    }
    if (msg?.difficulty != null && msg.difficulty !== roomDifficulty) {
      return this.sendError(connection, 'BAD_DIFFICULTY',
        `This room is locked to difficulty=${roomDifficulty}`);
    }

    // Track whether this is a reconnect — reconnects must not reset the
    // auto-start timer (see bug_002). Matched on the racerId reconnect secret,
    // the same proof the base handler requires; msg.playerId is never a
    // broadcast id, so a stranger who read one off the wire lands here as a
    // new joiner and is subject to the gates below.
    const isReconnect = !!this.state.players.find((p) => !p.isBot && p.racerId === msg?.playerId);

    // A new joiner only ever belongs in a lobby: public rooms are single-shot,
    // so countdown/racing/finished are all dead ends for matchmaking — there
    // is no rematch to wait for and no spectating. Turn the joiner away with
    // MATCH_OVER. Any hello here re-attempts the router release: the pointer
    // may have outlived the release that was supposed to clear it, and a
    // matchmade player holding a seat lands back in it, so this is the
    // backstop that lets the next pick mint a fresh room. Reconnects bypass
    // the gate — a finisher reloading the page keeps their seat and the
    // scoreboard — and do not wait on the router before their hello-ack.
    if (this.state.state !== 'lobby') {
      if (isReconnect) {
        this.releaseLobbyFromHello().catch((e) => {
          logError(KINDS.LOBBY_RELEASE_FAILED, e, { roomId: this.name, difficulty: this.state.difficulty });
        });
      } else {
        if (this.state.difficulty) await this.releaseLobbyFromHello();
        return this.sendError(connection, 'MATCH_OVER',
          this.state.state === 'finished'
            ? 'This match has ended; find a new match.'
            : 'This race already started; find a new match.');
      }
    }

    if (!isReconnect) {
      // Hard cap before delegating — the base handler seats up to
      // PRIVATE_ROOM_MAX_PLAYERS. The 6-player release fires on
      // strict-equality at 6, so a concurrent 7th hello inside the same alarm
      // tick can otherwise slip past releaseLobby().
      const humans = this.state.players.filter((p) => !p.isBot).length;
      if (humans >= MAX_PLAYERS) {
        // Full rooms are another dead end the router must stop naming — the
        // 6th join's release is what should have cleared the pointer, so a
        // rejected 7th hello means it never landed. Idempotent if it did.
        if (this.state.difficulty) await this.releaseLobbyFromHello();
        return this.sendError(connection, 'ROOM_FULL',
          `This room is full (${MAX_PLAYERS}/${MAX_PLAYERS}); requeue for a fresh room.`);
      }
    }

    // Delegate to base: handle generation, player insertion, broadcast, persist.
    await super.handleHello(connection, msg);

    // Public rooms have no host concept (manual start / config / rematch are
    // all disabled): assignsHost() keeps the base handler from marking the
    // first joiner isCreator. deviceId/userId are NOT re-stamped here: the
    // base handler already sets a validated deviceId from the message and
    // userId from connection state (session-derived, unspoofable). Reading
    // msg.userId would let any client attribute results to another account.
    const player = this.state.players.find((p) => !p.isBot && p.racerId === msg.playerId);
    // Every path `super` accepts leaves a seat carrying this racerId — a new
    // join pushes one, a reconnect resolves one — so no seat here means the
    // hello was rejected. Stop before the bookkeeping below: otherwise a
    // rejected hello still resets the auto-start deadline, and a client
    // repeating one holds a lone player in the lobby forever (bug_002).
    if (!player) return;

    if (this.state.state !== 'lobby') return;

    // Reconnects must not reset the auto-start timer — otherwise a flaky
    // network or a malicious client can extend the pre-race wait indefinitely
    // (bug_002). Only new joiners drive the timer rule.
    if (!isReconnect) {
      const { deadline, gatherTriggered } = computeAutoStartDeadline({
        playerCount: this.state.players.length,
        gatherTriggered: this.state.gatherTriggered,
        now: Date.now(),
      });
      if (deadline != null) {
        this.state.autoStartDeadline = deadline;
        this.state.gatherTriggered = gatherTriggered;
      }
    }

    if (this.state.players.length === MAX_PLAYERS) {
      await this.releaseLobby();
    }

    await this.persist();
    await this.scheduleNextAlarm();
  }

  async onAlarm() {
    const now = Date.now();

    // A lobby release that failed when it was first attempted retries here,
    // woken by the deadline extraAlarmDeadlines() coalesces into the alarm —
    // but only while the room is still empty or a dead end. A lobby that
    // refilled in the meantime is where the router should keep sending
    // joiners, so the release it no longer owes is dropped instead.
    if (this.state.pendingLobbyRelease && this.state.pendingLobbyRelease.nextAttemptAt <= now) {
      const humans = this.state.players.filter((p) => !p.isBot).length;
      if (this.state.state !== 'lobby' || humans >= MAX_PLAYERS || this.state.players.length === 0) {
        await this.releaseLobby();
      } else {
        this.state.pendingLobbyRelease = null;
        await this.persist();
      }
    }

    const wasLobby = this.state.state === 'lobby';

    // 1) Auto-start sequence: fire if deadline elapsed in lobby.
    if (wasLobby && this.state.autoStartDeadline != null && this.state.autoStartDeadline <= now) {
      await this.runAutoStart();
      // Fall through to base onAlarm so countdown ticks can begin firing.
    }

    // 2) A room can be persisted 'racing' with no bot timelines: an older build
    //    computed them in a second write after the racing snapshot, and a DO
    //    reset in that window — or a restart between the two writes — lost them
    //    for good, because the old gate required this same wake-up to have
    //    crossed the countdown→racing line. finishRace reads the timelines, so
    //    the heal has to run BEFORE super.onAlarm()'s race-deadline branch, and
    //    it is idempotent because computeBotTimelines is deterministic in
    //    botSeed. The normal path never reaches this: onRaceStarted() fills the
    //    timelines inside the transition itself.
    if (this.ensureBotTimelines()) await this.persist();

    await super.onAlarm();
  }

  /**
   * Compute and broadcast the bot timelines for a running race that lacks
   * them; true if they were (re)derived. Called from onRaceStarted() on the
   * transition and from onAlarm() as crash recovery. Deterministic in botSeed,
   * so re-deriving after a lost write reproduces exactly the lost timelines.
   */
  ensureBotTimelines() {
    if (this.state.state !== 'racing') return false;
    if (this.state.botSeed == null) return false;
    // A full six-human race has no bots: empty timelines are its final state,
    // not a lost write — without this check the recovery gate would recompute
    // and rebroadcast nothing on every alarm for the whole race.
    if (this.state.botTiers.length === 0) return false;
    if (this.state.botTimelines.length > 0) return false;
    this.state.botTimelines = computeBotTimelines({
      botSeed: this.state.botSeed,
      botTiers: this.state.botTiers,
      difficulty: this.state.difficulty,
      raceLength: this.state.raceLength,
    });
    // Send bot timeline data so clients can animate bots without per-tick messages.
    this.broadcast(JSON.stringify({
      type: 'bot-timelines',
      botSeed: this.state.botSeed,
      botTiers: this.state.botTiers,
      botTimelines: this.state.botTimelines,
      raceStartedAt: this.state.raceStartedAt,
      serverNow: Date.now(),
    }));
    return true;
  }

  onRaceStarted() {
    // Runs inside the base onAlarm's countdown→racing branch, so the timelines
    // ride the same persist as the racing snapshot — no two-write window for a
    // restart to strand an empty-timelines race in.
    this.ensureBotTimelines();
  }

  async runAutoStart() {
    // Idempotent router release.
    if (this.state.difficulty) await this.releaseLobby();

    const humanCount = this.state.players.length;
    const botCount = Math.max(0, MAX_PLAYERS - humanCount);
    this.state.botSeed = (Math.random() * 0xFFFFFFFF) >>> 0;
    this.state.botTiers = pickBotTiers(this.state.difficulty, botCount, seededRng(this.state.botSeed));

    // Bots draw handles from the same pool as guests so the roster reads
    // naturally (different seed stream than tiers). Cosmetic, not concealment:
    // `isBot`/`tier` stay in the broadcast and the UI copy discloses backfill.
    const nameRng = seededRng((this.state.botSeed ^ 0x9e3779b9) >>> 0);
    const taken = new Set(this.state.players.map((p) => p.handle));
    for (let i = 0; i < botCount; i++) {
      const tier = this.state.botTiers[i];
      const handle = generateHandle(nameRng, taken);
      taken.add(handle);
      this.state.players.push({
        id: `bot-${i + 1}`,
        handle,
        isCreator: false,
        isBot: true,
        tier,
        joinedAt: Date.now(),
        score: 0,
        finishMs: null,
        dropped: false,
        dnf: false,
      });
    }

    // Transition to countdown — mirrors base handleStartRace's tail.
    const seed = (Date.now() & 0xffffffff) >>> 0;
    this.state.problemSequence = generateSequence(this.state.difficulty, this.state.raceLength, seed);
    this.state.state = 'countdown';
    this.state.countdownN = COUNTDOWN_SECONDS;
    this.state.countdownAt = Date.now();
    this.state.autoStartDeadline = null;
    this.state.gatherTriggered = false;

    await this.persist();
    this.broadcastState();
  }

  finishRace(raceEndOffsetMs) {
    if (this.state.state === 'finished') return;

    const now = Date.now();
    const raceEnd = Math.max(0, raceEndOffsetMs ?? (this.state.raceStartedAt != null ? now - this.state.raceStartedAt : 0));

    // Finalize bot scores from timelines.
    const bots = this.state.players.filter((p) => p.isBot);
    for (let i = 0; i < bots.length; i++) {
      const tl = this.state.botTimelines[i];
      if (!tl) continue;
      const score = scoreBotAt(tl, raceEnd);
      bots[i].score = score;
      if (score >= this.state.raceLength) {
        bots[i].finishMs = tl[this.state.raceLength - 1];
        bots[i].dnf = false;
      } else {
        bots[i].finishMs = null;
        bots[i].dnf = true;
      }
    }

    // Mark unfinished humans as DNF (mirror base finishRace semantics).
    for (const p of this.state.players) {
      if (!p.isBot && !p.dropped && p.finishMs == null) p.dnf = true;
    }

    this.state.state = 'finished';
    this.state.graceDeadline = null;
    this.state.raceEndOffsetMs = raceEnd;
    // Quick Match is single-shot: bound how long finished room state can sit in
    // storage even if idle sockets never disconnect (and players.length > 0).
    this.state.postFinishCleanupAt = now + POST_FINISH_CLEANUP_MS;
    // Same pin as the base room: what this race actually was, taken before the
    // `finish` broadcast. Config is locked here, but queueRaceResults reads the
    // pin like every other writer rather than trusting live state.
    this.state.lastRace = {
      difficulty: this.state.difficulty,
      raceLength: this.state.raceLength,
      // Authoritative ms offset from raceStartedAt when the race ended, so a
      // reconnecting client can truncate local practice-bot timelines at the
      // exact race end even if its disconnect ticker overshot.
      raceEndOffsetMs: raceEnd,
      // The bots' final rows, as `finish` ranks them. The bots leave
      // `state.players` below, so a socket that missed `finish` and reconnects
      // into the `finished` snapshot would otherwise have only its own replay
      // of the timelines to put them on the podium with.
      botRows: bots.map(publicPlayer),
      // The seats removePlayer held past their departure leave the same way,
      // and every human's row rides here for that reason (see finalHumanRows).
      humanRows: finalHumanRows(this.state.players),
    };
    const rankings = rankPlayers(this.state.players);
    // Mirror the base RaceRoom: strip identity (deviceId/userId, and the
    // racerId reconnect secret) plus server-only counters before the rankings
    // reach the other players in the room.
    this.broadcast(JSON.stringify({
      type: 'finish',
      rankings: rankings.map(publicPlayer),
      raceEndOffsetMs: raceEnd,
    }));

    // Queue this race's rows into the durable outbox now, while the full
    // roster is still present — the bots and departed seats are stripped
    // below, and their payloads are built from it.
    this.queueRaceResults(now);

    // Strip bots from state.players so the human-count gates in onAlarm
    // (idle cleanup, 24h max-age) can actually fire once humans leave.
    // Without this, bots remain in players forever and the room's DO storage
    // never gets reclaimed (bug_004). The seats removePlayer held past their
    // socket's departure go the same way and for the same reason: their
    // payloads are queued above, so nothing needs them any more, and a seat
    // with nobody behind it would hold this room's storage open just as well.
    this.state.players = this.state.players.filter((p) => !p.isBot && !p.departed);

    // If no humans remain at finish time (rare: everyone DNF'd via disconnect),
    // schedule empty-room cleanup now — earlier than POST_FINISH_CLEANUP_MS —
    // before persistResults writes the post-strip state.
    if (this.state.players.length === 0) {
      this.state.idleCleanupAt = now + IDLE_CLEANUP_MS;
    }

    // Settle the outbox off the broadcast path — a D1 outage must not block
    // the `finish` broadcast, and a failed write is retried from the alarm
    // rather than lost. Deliberately after the strip: the persist inside
    // captures the post-strip state, so a crash-replay never revives bots
    // that would hold this room's storage open.
    this.persistResults().catch((e) => logError(KINDS.RACE_RESULT_DB, e, { roomId: this.name, phase: 'persist_results' }));
  }

  async persistResults() {
    // Public quickmatch uses the same race-result-store as private rooms via
    // the shared buildRaceResultPayload helper. attempts/longestStreak are
    // tracked by the base RaceRoom on each answer, so accuracy_pct here is
    // genuine — no more 0/100 approximation.
    // finishRace already queued every owed row before stripping the roster,
    // so what remains here is the settle: persist, then drain what is due.
    await this.flushRaceResults();
  }

  isRaceComplete() {
    const humans = this.state.players.filter((p) => !p.isBot);
    if (humans.length === 0) return true;
    return humans.every((p) => p.dropped || p.score >= this.state.raceLength);
  }

  async handleStartRace(connection) {
    return this.sendError(connection, 'BAD_STATE', 'Public races auto-start; manual start not allowed');
  }

  async handleSetConfig(connection /* , msg */) {
    return this.sendError(connection, 'BAD_STATE', 'Public room config is locked');
  }

  async handleRematch(connection) {
    return this.sendError(connection, 'BAD_STATE', 'Public rooms are single-shot; queue again for a new match');
  }

  async removePlayer(playerId) {
    const idx = this.state.players.findIndex((p) => p.id === playerId);
    if (idx < 0) return false;
    const player = this.state.players[idx];
    delete this.state.disconnectDeadlines[playerId];

    // Mid-race, every seat owns a row in the race in flight: the finish of a
    // racer who already crossed the line, or a DNF for one still answering.
    // Splicing it out here would delete that row before finishRace could write
    // it — with a race deadline in play the race end is routinely minutes
    // away. Hold the seat as the base room does; dropRacer refuses a finisher
    // and tells everyone else a straggler's lane is out. finishRace prunes the
    // seat once its row is built, so the empty-room gates below still see a
    // real headcount.
    if (this.state.state === 'racing') {
      player.departed = true;
      this.dropRacer(player);
      if (this.isRaceComplete()) this.finishRace();
      return true;
    }

    this.state.players.splice(idx, 1);
    this.cancelAbandonedCountdown();
    this.broadcast(JSON.stringify({ type: 'player-left', playerId }));

    // If we emptied the lobby, release the router slot.
    if (this.state.players.length === 0 && this.state.state === 'lobby') {
      this.state.autoStartDeadline = null;
      this.state.gatherTriggered = false;
      if (this.state.difficulty) await this.releaseLobby();
    }

    // Schedule idle cleanup whenever the room is empty of humans — finishRace
    // strips bots, so .length is a real headcount.
    if (this.state.players.length === 0) {
      this.state.idleCleanupAt = Date.now() + IDLE_CLEANUP_MS;
    }

    return true;
  }

  /**
   * When a finished Quick Match evicts idle sockets and reclaims storage, or
   * null outside `'finished'`. Held back until any open captcha challenge
   * settles so an active verification is never cut off or its held row dropped.
   */
  postFinishCleanupDeadline() {
    if (this.state.state !== 'finished') return null;
    if (!Number.isFinite(this.state.postFinishCleanupAt)) return null;
    const captchaDeadlines = Object.values(this.state.captchaChallenges ?? {})
      .map((ch) => ch.deadline)
      .filter(Number.isFinite);
    return captchaDeadlines.length > 0
      ? Math.max(this.state.postFinishCleanupAt, ...captchaDeadlines)
      : this.state.postFinishCleanupAt;
  }

  /**
   * Reclaim a finished Quick Match once its results-viewing window closes,
   * even when idle sockets stay attached. Returns true if teardown ran.
   */
  async cleanupAfterFinish(now) {
    const deadline = this.postFinishCleanupDeadline();
    if (deadline == null || deadline > now) return false;

    // Best-effort router release before teardown in case the start-of-race
    // release exhausted retries and nothing else unpinned the lane.
    if (this.state.difficulty) await this.releaseLobby();
    if (this.state.state !== 'finished') return false;

    // Tell still-attached sockets before closing so PartySocket's expiry latch
    // closes client-side instead of reconnecting in a loop.
    this.broadcast(expiredMessage(this.name));
    await this.reclaimRoom(now);
    return true;
  }

  extraAlarmDeadlines() {
    return [
      this.state.autoStartDeadline,
      this.state.pendingLobbyRelease?.nextAttemptAt,
      this.postFinishCleanupDeadline(),
    ];
  }

  /**
   * The backstop release a hello (or an expired-stub onConnect) triggers. Any
   * socket can send hellos, so it reaches the difficulty's router at most once
   * per LOBBY_RELEASE_RETRY_MS per room: a release started inside that window
   * has already cleared the pointer, is still clearing it, or armed the
   * alarm's retry. The one release that does none of those — the attempt that
   * exhausts the retries — lifts the window (see releaseLobby), so the next
   * refused hello is the backstop at once. In memory on purpose — an evicted
   * room forgetting it costs one extra call.
   */
  async releaseLobbyFromHello() {
    const now = Date.now();
    if (this.lastHelloReleaseAt != null && now - this.lastHelloReleaseAt < LOBBY_RELEASE_RETRY_MS) return;
    this.lastHelloReleaseAt = now;
    await this.releaseLobby();
  }

  /**
   * Clear the router's pointer to this room. Idempotent on the router side
   * (release is a no-op when the pointer has moved), so every caller may
   * attempt it unconditionally. A failed RPC used to be log-and-forget, which
   * wedged the difficulty's lane on this room's name; it now records a
   * pending release in state — persisted, so a DO restart replays it — and
   * the alarm retries it up to LOBBY_RELEASE_MAX_ATTEMPTS times. Past the cap
   * the retry disarms: the dead-end gate in handleHello (and onConnect for an
   * EXPIRED_ROOM_STATE outbox stub) re-attempts the release the next time
   * matchmaking routes a joiner here, which is also fresh evidence the lane is
   * in use.
   */
  async releaseLobby() {
    // Capture the state reference before awaiting the cross-DO RPC: the DO
    // input gate opens across stub.release(), so reclaimRoom() may replace
    // this.state mid-await. Bailing out if it changed prevents re-persisting
    // deleted storage.
    const state = this.state;
    try {
      const stub = this.env.LobbyRouter.get(this.env.LobbyRouter.idFromName(state.difficulty));
      await stub.release(this.name);
    } catch (e) {
      logError(KINDS.LOBBY_RELEASE_FAILED, e, { roomId: this.name, difficulty: state.difficulty });
      if (this.state !== state) return;
      const attempts = (this.state.pendingLobbyRelease?.attempts ?? 0) + 1;
      if (attempts >= LOBBY_RELEASE_MAX_ATTEMPTS) {
        logError(KINDS.LOBBY_RELEASE_FAILED, 'lobby release retries exhausted', {
          roomId: this.name, difficulty: this.state.difficulty, phase: 'release_give_up',
        });
        // Nothing is armed now, so a hello throttled behind this attempt
        // would reach neither the router nor the alarm.
        this.lastHelloReleaseAt = null;
        if (this.state.pendingLobbyRelease) {
          this.state.pendingLobbyRelease = null;
          await this.persist();
          await this.scheduleNextAlarm();
        }
        return;
      }
      this.state.pendingLobbyRelease = { attempts, nextAttemptAt: Date.now() + LOBBY_RELEASE_RETRY_MS };
      await this.persist();
      await this.scheduleNextAlarm();
      return;
    }
    if (this.state !== state) return;
    if (this.state.pendingLobbyRelease) {
      this.state.pendingLobbyRelease = null;
      await this.persist();
      await this.scheduleNextAlarm();
    }
  }
}

export function publicFreshState(id) {
  return {
    ...baseFreshState(id),
    mode: 'public',
    maxPlayers: MAX_PLAYERS,
    // Derived from the room name's prefix (e/m/h); null only if the room
    // was reached via a non-router URL with a malformed name.
    difficulty: difficultyFromRoomName(id),
    autoStartDeadline: null,
    gatherTriggered: false,
    botSeed: null,
    botTiers: [],
    botTimelines: [],
    // A router release this room still owes, retried by the alarm; see
    // releaseLobby(). Server-only — publicState() strips it.
    pendingLobbyRelease: null,
    // Deadline to evict still-attached sockets and reclaim DO storage after
    // finishRace(). Server-only — publicState() strips it.
    postFinishCleanupAt: null,
  };
}

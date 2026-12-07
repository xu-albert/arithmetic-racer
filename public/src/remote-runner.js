// Mirrors public/src/runner.js so attachRaceUI works unchanged.
// The local player's id is aliased to 'player' so ui.js's `.id === 'player'` checks Just Work.
// The `laneId` carried by these events (and written to `lane.dataset.laneId` in ui.js) is
// that lane key — the server's ephemeral broadcast id, or the 'player' alias — never the
// localStorage racerId, which is the reconnect secret and leaves this browser only inside
// `hello` (see identity.js).

import { validateAnswer } from './game.js';
import { scoreBotAt, truncateBotTimeline } from './bot-timeline.js';
import { rankRacers } from './rankings.js';
import { CATCHUP_MAX_ENTRIES_PER_PROBLEM } from './catch-up-rules.js';
import { ROOM_EXPIRED_TYPE } from './room-expiry.js';
import { checkServerProtocolMessage } from './protocol.js';

const PLAYER_ALIAS = 'player';

const WS_OPEN = 1;

function aliasId(id, youAre) {
  return id === youAre ? PLAYER_ALIAS : id;
}

// Append the guest marker inline so it shows up on race lanes + podium without
// modifying ui.js. The server broadcasts isGuest (no account); the badge only
// encodes account status, so bots carry it too — bot backfill is disclosed in
// the lobby copy, not hidden on the wire (isBot/tier stay in the payload).
function displayHandle(rawHandle, isGuest) {
  return isGuest ? `${rawHandle} (Guest)` : rawHandle;
}

// One wire player → one local racer, in the shape ui.js and rankings.js read.
function toRacer(p, youAre) {
  return {
    id: aliasId(p.id, youAre),
    handle: displayHandle(p.handle, !!p.isGuest),
    isBot: !!p.isBot,
    tier: p.tier ?? null,
    score: p.score ?? 0,
    finishMs: p.finishMs ?? null,
    dropped: !!p.dropped,
    dnf: !!p.dnf,
  };
}

function buildRacers(players, youAre) {
  return players.map((p) => toRacer(p, youAre));
}

/**
 * @param {object} opts
 * @param {object} opts.roomClient - room-client.js's shape: `on`, `onOpen`, `send` and `readyState`.
 */
export function createRemoteRunner({ roomClient, initialState, youAre, onLocalQuit }) {
  const raceLength = initialState.raceLength;
  // Mutated in place and never reassigned: ui.js keeps a reference to it.
  const racers = buildRacers(initialState.players, youAre);
  let sequence = initialState.problemSequence ?? [];
  const listeners = new Set();
  let stopped = false;
  // `raceStarted` is this runner's view of the race being live. It is normally
  // set by the `race-start` push, which listeners are always attached for. The
  // exception is a reconnect: the runner is constructed from an already-`racing`
  // snapshot, before attachRaceUI has subscribed, so the start is owed at that
  // point and paid out on the first `on()` — `startDelivered` keeps it to one.
  let raceStarted = false;
  let startDelivered = false;
  let raceSettled = false;
  let raceStartedAtMs = initialState.raceStartedAt ?? null;
  let lastCountdownN = null;

  // The per-race outbox and unacknowledged live-send buffer.
  //
  // Every in-race answer is assigned a strictly increasing `seq`:
  // - When the socket looks OPEN, the answer is sent live AND retained in
  //   `pendingLive` (`{ index, value, seq, correct }`) until the room
  //   acknowledges it (`advance` / `state` moving past `index`, or `wrong`
  //   echoing `seq` / FIFO wrong). If the TCP connection was silently
  //   half-open, those unacknowledged entries survive the eventual drop and are
  //   folded ahead of offline answers into the reconnect `catch-up` batch in
  //   submission order.
  // - When the socket is already down, answers land directly in `outbox`
  //   (`{ index, value, seq }`).
  // - On reconnect (`onOpen`, right after room-client sends `hello`),
  //   `pendingLive` and `outbox` fold into one ordered `catch-up` message under
  //   one `outboxBatchId`. Cleared only by `catch-up-ack` (or race settle /
  //   reset / quit / expiry). Until the ack lands, `submitAnswer` is ignored
  //   (matching ui.js's `catchup-start` input lock) and a second drop replays
  //   the exact same batch under the same id, which the room grades at most
  //   once.
  const pendingLive = [];
  const outbox = [];
  let outboxBatchId = null;
  let outboxSent = false;
  let awaitingCatchUpAck = false;
  // Strictly increasing within this runner, and seeded from the clock so a
  // runner rebuilt by a reload mid-race never reissues an id or answer seq the
  // room has already recorded for this seat.
  let lastBatchId = 0;
  function nextBatchId() {
    lastBatchId = Math.max(lastBatchId + 1, Date.now());
    return lastBatchId;
  }
  let lastAnswerSeq = 0;
  function nextAnswerSeq() {
    lastAnswerSeq = Math.max(lastAnswerSeq + 1, Date.now());
    return lastAnswerSeq;
  }
  // The room's own cap, so an honest client never sends a batch it rejects.
  const outboxMax = CATCHUP_MAX_ENTRIES_PER_PROBLEM * raceLength;

  function socketOnline() {
    return roomClient.readyState === WS_OPEN;
  }

  function catchUpInFlight() {
    return outbox.length > 0 || awaitingCatchUpAck;
  }

  function pendingTotal() {
    return pendingLive.length + outbox.length;
  }

  function clearPending() {
    pendingLive.length = 0;
    outbox.length = 0;
    outboxBatchId = null;
    outboxSent = false;
    awaitingCatchUpAck = false;
  }

  function prunePendingByScore(score) {
    if (!Number.isInteger(score)) return;
    for (let i = pendingLive.length - 1; i >= 0; i--) {
      if (pendingLive[i].index < score) pendingLive.splice(i, 1);
    }
    if (!outboxSent && !awaitingCatchUpAck) {
      for (let i = outbox.length - 1; i >= 0; i--) {
        if (outbox[i].index < score) outbox.splice(i, 1);
      }
      if (outbox.length === 0) outboxBatchId = null;
    }
  }

  function acknowledgePendingWrong(seq) {
    if (Number.isSafeInteger(seq)) {
      const idx = pendingLive.findIndex((e) => e.seq === seq);
      if (idx >= 0) pendingLive.splice(idx, 1);
      return;
    }
    // Older servers that do not echo `seq` on `wrong` still process frames in
    // FIFO order, so acknowledge the earliest unacked wrong submission.
    const idx = pendingLive.findIndex((e) => !e.correct);
    if (idx >= 0) pendingLive.splice(idx, 1);
  }

  function foldPendingIntoOutbox() {
    if (pendingLive.length === 0 || outboxSent) return;
    const combined = [...pendingLive, ...outbox].sort((a, b) => a.seq - b.seq);
    outbox.length = 0;
    for (let i = 0; i < combined.length && i < outboxMax; i++) {
      outbox.push(combined[i]);
    }
    pendingLive.length = 0;
  }

  // After hello (the room-client's own open handler runs first, so the seat
  // is already resolved when this arrives). The input pauses on
  // 'catchup-start' until the ack — a snapshot mid-drain still carries the
  // pre-outage scores, and anything typed against it would grade wrong.
  function flushOutbox() {
    if (awaitingCatchUpAck || stopped) return;
    if (!raceStarted || raceSettled) {
      clearPending();
      return;
    }
    foldPendingIntoOutbox();
    if (outbox.length === 0) return;
    if (outboxBatchId == null) outboxBatchId = nextBatchId();
    awaitingCatchUpAck = true;
    outboxSent = true;
    const entries = outbox.map(({ index, value, seq }) => ({ index, value, seq }));
    roomClient.send({ type: 'catch-up', batchId: outboxBatchId, raceStartedAt: raceStartedAtMs, entries });
    emit('catchup-start', { pending: entries.length });
  }

  const offOpen = roomClient.onOpen(() => {
    // A fresh socket means the batch that was in flight went down with the
    // old one; if it arrived it has been graded, and the replay's batch id
    // tells the room not to grade it again.
    awaitingCatchUpAck = false;
    flushOutbox();
  });

  // How far the room's clock is ahead of this browser's. Every race time on
  // the wire — `raceStartedAt`, the bot timelines, the finish the room stamps
  // — is on the room's clock, so a device whose own clock is a minute fast
  // would otherwise read the bot timelines a minute ahead and see every bot
  // finish at once. The room stamps `serverNow` on each message the runner
  // takes race time from. A stamp left the server a network hop before it
  // arrived, so each sample undershoots by that hop: the largest is the best
  // estimate, and one late delivery cannot drag the bots backwards.
  let clockOffsetMs = null;
  function observeServerClock(serverNow) {
    if (!Number.isFinite(serverNow)) return;
    const sample = serverNow - Date.now();
    if (clockOffsetMs == null || sample > clockOffsetMs) clockOffsetMs = sample;
  }
  observeServerClock(initialState.serverNow);

  // Time since the race started, on the room's clock as best this browser
  // can tell. Callers check `raceStartedAtMs` first.
  function raceElapsedMs() {
    return Date.now() + (clockOffsetMs ?? 0) - raceStartedAtMs;
  }

  // Bot timeline state (public mode only)
  let botTimelines = null;
  let botRafId = null;

  // Move every bot to where its timeline puts it at `elapsed` and hand back the
  // ones that moved. Mutating and announcing are separate because a bot's
  // progress only exists on the client: the room keeps every bot row at score 0
  // until it finalizes them, so a snapshot replay has to catch them up from the
  // timelines before it paints anything that ranks the racers against them.
  function catchUpBots(elapsed) {
    const moved = [];
    if (!botTimelines) return moved;
    for (let i = 0; i < botTimelines.length; i++) {
      const bot = racers.find((r) => r.id === `bot-${i + 1}`);
      if (!bot || bot.finishMs != null || bot.dropped || bot.dnf) continue;
      const newScore = scoreBotAt(botTimelines[i], elapsed);
      if (newScore === bot.score) continue;
      bot.score = newScore;
      if (newScore >= raceLength) bot.finishMs = botTimelines[i][raceLength - 1];
      moved.push(bot);
    }
    return moved;
  }

  function botStillRunning() {
    return botTimelines.some((_, i) => {
      const bot = racers.find((r) => r.id === `bot-${i + 1}`);
      return bot && bot.finishMs == null && !bot.dropped && !bot.dnf;
    });
  }

  function tickBots() {
    if (!botTimelines || stopped || raceSettled) return;
    for (const bot of catchUpBots(raceElapsedMs())) {
      emit('advance', { laneId: bot.id, score: bot.score, finishMs: bot.finishMs });
    }
    if (botStillRunning() && !stopped && !raceSettled) {
      botRafId = requestAnimationFrame(tickBots);
    }
  }

  function emit(event, data) {
    if (stopped) return;
    for (const l of listeners) l(event, data);
  }

  function currentProblemFor(laneId) {
    const r = racers.find((x) => x.id === laneId);
    return r ? sequence[r.score] ?? null : null;
  }

  // `bot-timelines` is sent once, so a client that arrives afterwards only ever
  // learns them from a snapshot. First set wins: the local ticker is already
  // driving the bot scores off it.
  function adoptBotTimelines(timelines) {
    if (!timelines?.length || botTimelines) return;
    botTimelines = timelines;
    if (botRafId) cancelAnimationFrame(botRafId);
    botRafId = requestAnimationFrame(tickBots);
  }

  // The race screen opens with input disabled, every car at 0 and the score at
  // 0/N; 'start' is what unlocks it and 'advance' is what moves a car. A racer
  // who reloads mid-race therefore needs both replayed from the snapshot, or
  // they land on a live race they cannot type into with everyone at the line.
  // Bots are part of that world and are not in the snapshot at all, so they are
  // caught up first and then replayed alongside everyone else.
  //
  // `dropped` has to be replayed too, and it is the one field that gates the
  // start: a seat the room dropped (reconnect grace expired, or they quit) is
  // kept in `state.players` so the race can still record a DNF, and both
  // `submitAnswer` and the server ignore its answers. Enabling the input for
  // one would hand back a box where typing does nothing at all.
  function deliverStart() {
    if (startDelivered) return;
    startDelivered = true;
    if (raceStartedAtMs != null) catchUpBots(raceElapsedMs());
    const me = racers.find((r) => r.id === PLAYER_ALIAS);
    if (!me?.dropped) emit('start', { problem: currentProblemFor(PLAYER_ALIAS) });
    for (const r of racers) {
      if (r.score > 0 || r.finishMs != null) {
        emit('advance', { laneId: r.id, score: r.score, finishMs: r.finishMs });
      }
      if (r.dropped) emit('drop', { laneId: r.id });
    }
  }

  // Idempotent: whichever arrives first — the one-shot `race-start` push or a
  // snapshot that already says `racing` — starts the race exactly once.
  function beginRace() {
    if (raceStarted) return;
    raceStarted = true;
    deliverStart();
  }

  // Apply an authoritative snapshot to the local racers and hand back the ones
  // whose painted state moved. The server is allowed to contradict us: a score
  // it never received rolls back, and a finish it never acknowledged is revoked
  // by a null. Two exceptions: bots — the room parks them at 0 until it
  // finalizes them, so their progress lives only here — and this client's own
  // row while a catch-up batch drains in a `racing` room (see below).
  function reconcilePlayers(players, roomState, roomMode) {
    // Additions to the roster stop when the room stops gathering players for a
    // race this runner has not begun. Past that — a race in flight, a `finished`
    // snapshot carrying somebody who took the invite link after the race ended
    // — an unknown seat has no lane and no car on the mounted screen, and
    // rankRacers would tier it above the player's own dnf row on the podium it
    // draws.
    const rosterCanAdd = !raceStarted && roomState === 'lobby';
    const rosterCanPrune = roomState === 'racing'
      ? !raceSettled
      : !raceStarted && (roomState === 'lobby' || roomState === 'countdown');
    const changed = [];
    for (const p of players ?? []) {
      const aliased = aliasId(p.id, youAre);
      const existing = racers.find((r) => r.id === aliased);
      if (!existing) {
        if (rosterCanAdd) racers.push(toRacer(p, youAre));
        continue;
      }
      const before = {
        score: existing.score,
        finishMs: existing.finishMs,
        dropped: existing.dropped,
        handle: existing.handle,
      };
      existing.handle = displayHandle(p.handle, !!p.isGuest);
      if (existing.isBot) {
        if (p.finishMs != null) existing.finishMs = p.finishMs;
      } else if (aliased === PLAYER_ALIAS && roomState === 'racing' && catchUpInFlight()) {
        // The snapshot mid-drain still shows the pre-outage score; taking it
        // verbatim would roll back answers the catch-up batch is about to
        // have graded. The ack applies the room's final position instead.
        // A `finished` snapshot is final — the room grades no batch against
        // it — so that one is taken verbatim like any other seat's.
      } else {
        if (p.score != null) existing.score = p.score;
        existing.finishMs = p.finishMs ?? null;
      }
      existing.dropped = !!p.dropped;
      existing.dnf = !!p.dnf;
      if (
        existing.score !== before.score
        || existing.finishMs !== before.finishMs
        || existing.dropped !== before.dropped
      ) changed.push(existing);
      if (existing.handle !== before.handle) {
        emit('rename', { laneId: existing.id, handle: existing.handle });
      }
    }

    // A seat the snapshot leaves out means something different by phase.
    // Before the race it has left the room. So it has in a `racing` snapshot:
    // both rooms hold every seat that departs mid-race, so a seat missing there
    // was removed before the race began and this socket missed its
    // `player-left`. Either way it comes off the roster (see removeSeat). A
    // `finished` snapshot leaves out bots, Quick Match seats that departed
    // mid-race — PublicRaceRoom strips both once their rows are built — and
    // anyone who left the results screen, so an absent seat keeps ranking on
    // its local row here. This socket was away across the race end, though,
    // and another racer's local row predates whatever they did meanwhile:
    // absence cannot tell a straggler from a finisher who left, nor either one
    // from a seat removed before the race. The room's own final rows, pinned
    // on `lastRace`, tell them apart right after this: a seat they carry takes
    // its pinned row (see adoptFinalRows), and one they do not never raced
    // (see removeUnracedSeats).
    // A room that predates those rows leaves only this player's own row as
    // evidence. Absent from such a Quick Match result with no finish of their
    // own, they did not finish, and the `drop` this socket missed is owed here
    // or the podium holds them as still racing. Where the pinned rows exist,
    // this player's pinned row, adopted right after, overrides the guess.
    const present = new Set((players ?? []).map((p) => aliasId(p.id, youAre)));
    for (let i = racers.length - 1; i >= 0; i--) {
      const r = racers[i];
      if (present.has(r.id)) continue;
      if (rosterCanPrune) {
        if (removeSeat(r)) changed.push(r);
      } else if (
        r.id === PLAYER_ALIAS && roomState === 'finished' && roomMode === 'public'
        && !raceSettled && r.finishMs == null && !r.dropped
      ) {
        r.dropped = true;
        changed.push(r);
      }
    }
    return changed;
  }

  // A seat the room removed before this race began owns no row in it, so it
  // comes off the roster rather than ranking as a racer still out there, and
  // the lane a countdown screen already drew greys. This player's own row
  // stays, dropped instead — deliverStart reads it to decide whether to hand
  // out a start, and the race screen holds it — so that one is the caller's
  // to paint: returns true when it newly dropped.
  function removeSeat(r) {
    if (r.id === PLAYER_ALIAS) {
      if (r.dropped) return false;
      r.dropped = true;
      return true;
    }
    racers.splice(racers.indexOf(r), 1);
    if (!r.dropped) emit('drop', { laneId: r.id });
    return false;
  }

  function readRaceEndOffsetMs(state) {
    const v = state?.raceEndOffsetMs ?? state?.lastRace?.raceEndOffsetMs;
    return Number.isFinite(v) && v >= 0 ? v : null;
  }

  // Truncate client-side practice bot timelines at the room's authoritative
  // race-end offset and recompute each bot's final score, finishMs, and dnf.
  // A client whose socket dropped mid-race keeps running its local bot ticker
  // and can advance a bot past the finish line after the race already ended;
  // truncating at `raceEndOffsetMs` rolls those overshot bots back so the
  // results screen never prints a practice opponent as a finisher.
  function truncateBotsAt(raceEndOffsetMs, fallbackTimelines) {
    const changed = [];
    if (raceEndOffsetMs == null) return changed;
    const source = botTimelines ?? fallbackTimelines;
    if (!Array.isArray(source) || source.length === 0) return changed;
    botTimelines = source.map((tl) => truncateBotTimeline(tl, raceEndOffsetMs));
    for (let i = 0; i < botTimelines.length; i++) {
      const bot = racers.find((r) => r.id === `bot-${i + 1}`);
      if (!bot) continue;
      const before = { score: bot.score, finishMs: bot.finishMs, dropped: bot.dropped };
      const tl = botTimelines[i];
      const score = scoreBotAt(tl, raceEndOffsetMs);
      bot.score = score;
      if (score >= raceLength) {
        bot.finishMs = tl[raceLength - 1];
        bot.dnf = false;
      } else {
        bot.finishMs = null;
        bot.dnf = !bot.dropped;
      }
      if (
        bot.score !== before.score
        || bot.finishMs !== before.finishMs
        || bot.dropped !== before.dropped
      ) changed.push(bot);
    }
    return changed;
  }

  function mergeChanged(target, additions) {
    for (const r of additions) {
      if (!target.includes(r)) target.push(r);
    }
  }

  // The room's own final rows, off a `finished` snapshot. They ride on
  // `lastRace` because the snapshot's player list need not hold them:
  // `botRows` for the bots, which the room strips as it ends a Quick Match,
  // and `humanRows` for every human seat, since one may have departed mid-race
  // or left the results since (see finalHumanRows in server/room.js). They
  // are what the `finish` broadcast ranked, and they replace whatever this
  // socket last knew of those seats — a bot the local ticker carried over the
  // line after the race had already ended, or a racer still on the 4/10 this
  // socket saw before both it and they went away, whose `drop` it missed.
  // Applied verbatim, as the `finish` path does. A room that predates
  // `humanRows` simply has none to offer.
  function adoptFinalRows(rows, { bots }) {
    const changed = [];
    for (const row of rows ?? []) {
      const racer = findRacer(row.id);
      if (!racer || racer.isBot !== bots) continue;
      const before = { score: racer.score, finishMs: racer.finishMs, dropped: racer.dropped };
      racer.score = row.score ?? 0;
      racer.finishMs = row.finishMs ?? null;
      racer.dropped = !!row.dropped;
      racer.dnf = !!row.dnf;
      if (
        racer.score !== before.score
        || racer.finishMs !== before.finishMs
        || racer.dropped !== before.dropped
      ) changed.push(racer);
    }
    return changed;
  }

  // `humanRows` is every human seat the race ended with, mid-race departures
  // included since both rooms hold those, so a local human seat that neither
  // it nor the snapshot's player list carries left before the race began and
  // this socket missed its `player-left`. It comes off the roster as a racing
  // snapshot takes it off (see removeSeat). A room that predates `humanRows`
  // cannot say, and leaves such a seat its local row.
  function removeUnracedSeats(players, humanRows) {
    const changed = [];
    if (!humanRows) return changed;
    const listed = new Set([...(players ?? []), ...humanRows].map((p) => aliasId(p.id, youAre)));
    for (let i = racers.length - 1; i >= 0; i--) {
      const r = racers[i];
      if (r.isBot || listed.has(r.id)) continue;
      if (removeSeat(r)) changed.push(r);
    }
    return changed;
  }

  function announce(changed) {
    for (const r of changed) {
      emit('advance', { laneId: r.id, score: r.score, finishMs: r.finishMs });
      if (r.dropped) emit('drop', { laneId: r.id });
    }
  }

  // The terminal transition, delivered exactly once however it is learned: the
  // `finish` broadcast, or a `finished` snapshot for a socket that missed it.
  // Rankings come from the local racers, never from the snapshot's player list:
  // PublicRaceRoom strips bots and departed seats from `state.players` as it
  // ends the race, so that list is not the podium. Bots are absent from it
  // entirely and their progress is client-driven, so the race end has to stop
  // them here: the ticker is cancelled, and a bot still short of the line is a
  // dnf rather than a row that keeps crossing it over the results screen.
  //
  // On the `finish` path that loop is a no-op — the payload has already said
  // so — and on the snapshot path it is too, whenever the snapshot carries the
  // room's final bot rows (see adoptFinalRows). It still matters against a
  // room that predates those rows: there a bot the local ticker carried over
  // the line while the socket was down keeps its client-side finish, because
  // nothing else here can contradict it.
  function settleRace() {
    if (raceSettled) return;
    raceSettled = true;
    raceStarted = true;
    // The race is over; any batch or unacked live answers still held belong to
    // it and the server would no-op them. A late ack is still handled
    // harmlessly below.
    clearPending();
    if (botRafId) { cancelAnimationFrame(botRafId); botRafId = null; }
    for (const r of racers) {
      if (r.isBot && r.finishMs == null && !r.dropped) r.dnf = true;
    }
    emit('finish', { rankings: getRankings() });
  }

  function findRacer(serverPlayerId) {
    const aliased = aliasId(serverPlayerId, youAre);
    return racers.find((r) => r.id === aliased);
  }

  function getRankings() {
    return rankRacers(racers);
  }

  const unsubscribe = roomClient.on((msg) => {
    if (stopped) return;
    if (checkServerProtocolMessage(msg).mismatch) {
      clearPending();
      if (botRafId) { cancelAnimationFrame(botRafId); botRafId = null; }
      return;
    }

    switch (msg.type) {
      case 'state': {
        // A snapshot is the authority on everyone the room counts. Reconcile the
        // model *and* say what changed: once the race screen is mounted it paints
        // from events, so a silent mutation leaves a stale screen — the score, the
        // cars, the lanes and the banner all keep whatever the last event said.
        // Whether the screen was already painted *before* this snapshot: if the
        // snapshot is itself what starts the race, `deliverStart` replays the
        // whole world below and announcing again would double every event.
        const wasMounted = startDelivered;
        observeServerClock(msg.state.serverNow);
        if (msg.state.state === 'lobby' || msg.state.state === 'countdown') {
          clearPending();
        } else if (msg.state.state === 'racing') {
          if (raceStartedAtMs != null && msg.state.raceStartedAt != null && msg.state.raceStartedAt !== raceStartedAtMs) {
            clearPending();
          } else {
            const serverMe = (msg.state.players ?? []).find((p) => aliasId(p.id, youAre) === PLAYER_ALIAS);
            if (serverMe) {
              if (serverMe.dropped || (serverMe.score != null && serverMe.score >= raceLength)) {
                pendingLive.length = 0;
                if (!awaitingCatchUpAck) {
                  outbox.length = 0;
                  outboxBatchId = null;
                  outboxSent = false;
                }
              } else if (serverMe.score != null) {
                prunePendingByScore(serverMe.score);
              }
            }
          }
        }
        const changed = reconcilePlayers(msg.state.players, msg.state.state, msg.state.mode);
        if (msg.state.state === 'finished' && !raceSettled) {
          mergeChanged(changed, truncateBotsAt(readRaceEndOffsetMs(msg.state), msg.state.botTimelines));
          mergeChanged(changed, adoptFinalRows(msg.state.lastRace?.botRows, { bots: true }));
          mergeChanged(changed, adoptFinalRows(msg.state.lastRace?.humanRows, { bots: false }));
          mergeChanged(changed, removeUnracedSeats(msg.state.players, msg.state.lastRace?.humanRows));
        }
        if (msg.state.problemSequence?.length) sequence = msg.state.problemSequence;
        // Replay countdown if we joined mid-countdown and haven't seen a countdown event yet.
        if (msg.state.state === 'countdown' && msg.state.countdownN != null && lastCountdownN == null) {
          lastCountdownN = msg.state.countdownN;
          emit('countdown', { n: msg.state.countdownN });
        }
        // Reconnect bootstrap. Both `race-start` and `bot-timelines` are sent
        // once, at the countdown→racing transition; a client that joins or
        // reconnects after it gets a snapshot, never a replay. So the snapshot
        // has to do their job: adopt the shared race clock, pick up the bot
        // timelines (without this all bots stay frozen at 0), and start the
        // race — which is what enables the answer input.
        if (msg.state.state === 'racing') {
          if (msg.state.raceStartedAt) raceStartedAtMs = msg.state.raceStartedAt;
          adoptBotTimelines(msg.state.botTimelines);
          beginRace();
        }
        // `beginRace` replays everything itself on its first delivery. Past that
        // the runner is already mounted — an auto-reconnect reuses it — so the
        // snapshot's own corrections are what the screen has not seen yet.
        if (wasMounted) announce(changed);
        // The room can also end while this socket is away: the one-shot `finish`
        // is not replayed, so a `finished` snapshot has to settle the race.
        if (msg.state.state === 'finished') settleRace();
        break;
      }
      case 'countdown': {
        lastCountdownN = msg.n;
        emit('countdown', { n: msg.n });
        break;
      }
      case 'race-start': {
        observeServerClock(msg.serverNow);
        if (raceStartedAtMs != null && msg.raceStartedAt != null && msg.raceStartedAt !== raceStartedAtMs) {
          clearPending();
        }
        sequence = msg.sequence;
        raceStartedAtMs = msg.raceStartedAt;
        beginRace();
        break;
      }
      case 'bot-timelines': {
        // Public-mode only: server sends this right after race-start with precomputed timelines.
        if (raceSettled) break;
        botTimelines = msg.botTimelines;
        observeServerClock(msg.serverNow);
        if (msg.raceStartedAt) raceStartedAtMs = msg.raceStartedAt;
        if (botRafId) cancelAnimationFrame(botRafId);
        botRafId = requestAnimationFrame(tickBots);
        break;
      }
      case 'advance': {
        const r = findRacer(msg.playerId);
        if (!r) break;
        // Mostly the server's echo of what submitAnswer already applied
        // optimistically, and suppressed as such. Two things still come back
        // from the server: a score it is ahead on (a dropped optimistic
        // frame), and `finishMs` — which is the only finish time here measured
        // on the room's clock. The optimistic one is only this browser's
        // estimate of that clock (see observeServerClock), a network hop out
        // at best, and it is ranked against opponents' times the room stamped
        // itself.
        if (r.id === PLAYER_ALIAS) {
          prunePendingByScore(msg.score);
          const ahead = msg.score > r.score;
          const restamped = msg.finishMs != null && msg.finishMs !== r.finishMs;
          if (!ahead && !restamped) break;
          if (ahead) r.score = msg.score;
          if (msg.finishMs != null) r.finishMs = msg.finishMs;
          emit('advance', { laneId: r.id, score: r.score, finishMs: r.finishMs });
          if (ahead) {
            const next = sequence[r.score] ?? null;
            if (next) emit('problem', { problem: next });
          }
          break;
        }
        // Opponents: update from server.
        r.score = msg.score;
        if (msg.finishMs != null) r.finishMs = msg.finishMs;
        emit('advance', { laneId: r.id, score: r.score, finishMs: r.finishMs });
        break;
      }
      case 'wrong': {
        // Local player's wrong was already shown optimistically; suppress UI
        // shake, but still acknowledge the pending live submission so it does
        // not linger in the buffer until reconnect.
        const r = findRacer(msg.playerId);
        if (r?.id === PLAYER_ALIAS) acknowledgePendingWrong(msg.seq);
        break;
      }
      case 'drop': {
        const r = findRacer(msg.playerId);
        if (!r) break;
        r.dropped = true;
        if (r.id === PLAYER_ALIAS) {
          pendingLive.length = 0;
          if (!awaitingCatchUpAck) {
            outbox.length = 0;
            outboxBatchId = null;
            outboxSent = false;
          }
        }
        emit('drop', { laneId: r.id });
        break;
      }
      case 'catch-up-ack': {
        // The batch is drained: adopt the room's position verbatim — it is the
        // authority on which entries graded (a revoked optimistic finish comes
        // back as a null finishMs here) — then lift the input pause. Not once
        // the race is settled: the row the room ended it with is final, and a
        // late ack can speak for a different seat (one re-minted after the old
        // seat's grace ran out in a finished room).
        awaitingCatchUpAck = false;
        outbox.length = 0;
        outboxBatchId = null;
        outboxSent = false;
        const me = racers.find((r) => r.id === PLAYER_ALIAS);
        if (me && !raceSettled && Number.isInteger(msg.finalScore)) {
          prunePendingByScore(msg.finalScore);
          const changed = msg.finalScore !== me.score || (msg.finishMs ?? null) !== me.finishMs;
          me.score = msg.finalScore;
          me.finishMs = msg.finishMs ?? null;
          if (changed) {
            emit('advance', { laneId: me.id, score: me.score, finishMs: me.finishMs });
            const next = sequence[me.score] ?? null;
            if (next && me.score < raceLength) emit('problem', { problem: next });
          }
        }
        if (msg.rejected === 'no-seat') pendingLive.length = 0;
        emit('catchup-end', { rejected: msg.rejected ?? null, gaps: msg.gaps ?? [] });
        break;
      }
      case ROOM_EXPIRED_TYPE: {
        clearPending();
        break;
      }
      case 'player-left': {
        // Only a departure before the race changes this roster: the room
        // splices that seat, so it comes off here rather than waiting for the
        // next snapshot to prune it. A departure mid-race arrives as `drop`,
        // and one after the race is somebody leaving the results screen, which
        // must not relabel the row they finished the race with.
        if (raceStarted) break;
        const r = findRacer(msg.playerId);
        if (r && removeSeat(r)) emit('drop', { laneId: r.id });
        break;
      }
      case 'finish': {
        if (Number.isFinite(msg.raceEndOffsetMs) && msg.raceEndOffsetMs >= 0 && botTimelines) {
          botTimelines = botTimelines.map((tl) => truncateBotTimeline(tl, msg.raceEndOffsetMs));
        }
        // Sync ranking-relevant fields from server payload.
        for (const sp of msg.rankings) {
          const r = findRacer(sp.id);
          if (!r) continue;
          r.score = sp.score;
          r.finishMs = sp.finishMs;
          r.dropped = !!sp.dropped;
          r.dnf = !!sp.dnf;
        }
        settleRace();
        break;
      }
    }
  });

  // Reconnect/mid-race join: the handoff in lobby.js builds this runner from an
  // already-`racing` snapshot, so neither `race-start` nor `bot-timelines` is
  // still coming. The race screen is attached a moment later, so the start
  // waits for it; the bot ticker does not, and its first frame is async anyway.
  if (initialState.state === 'racing') {
    raceStarted = true;
    adoptBotTimelines(initialState.botTimelines);
  }

  return {
    racers,
    // A getter, not a copy: a snapshot or `race-start` replaces the sequence
    // wholesale, and a value captured here would keep serving the one this
    // runner was built with.
    get sequence() { return sequence; },
    raceLength,
    getRankings,
    on(handler) {
      listeners.add(handler);
      // Pay a start owed from before anybody was listening (see deliverStart).
      if (raceStarted) deliverStart();
      return () => listeners.delete(handler);
    },
    start() { /* no-op; server drives countdown */ },
    submitAnswer(raw) {
      // The race is over (the room ignores answers past its own finish), or a
      // catch-up batch is in flight (ui.js pauses input until catch-up-ack,
      // and the sent batch stays immutable across replays).
      if (raceSettled || outboxSent) return { correct: true };
      const me = racers.find((r) => r.id === PLAYER_ALIAS);
      const canScore = !!(me && !me.dropped && me.score < raceLength);
      const problem = canScore ? sequence[me.score] ?? null : null;
      const isCorrect = problem ? validateAnswer(problem, raw) : false;
      if (socketOnline()) {
        if (problem) {
          const index = me.score;
          const seq = nextAnswerSeq();
          // Always relay to server; server is the source of truth. Retain
          // until the room echoes advancement/wrong/state so answers sent on a
          // half-open socket survive a drop and fold into reconnect catch-up.
          roomClient.send({ type: 'answer', value: raw, index, seq });
          if (raceStarted && pendingTotal() < outboxMax) {
            pendingLive.push({ index, value: raw, seq, correct: isCorrect });
          }
        } else {
          roomClient.send({ type: 'answer', value: raw });
        }
      } else if (problem && raceStarted && pendingTotal() < outboxMax) {
        // Socket down: hold the answer against the problem it was typed at,
        // for the catch-up batch on reconnect. Past the cap the answer is
        // simply not held — the ack's finalScore corrects the screen.
        if (outbox.length === 0 && outboxBatchId == null) outboxBatchId = nextBatchId();
        outbox.push({
          index: me.score,
          value: raw,
          seq: nextAnswerSeq(),
        });
      }
      // Optimistic local update — your own car moves on press, no waiting on
      // the server round-trip. Server's later `advance`/`wrong` for self is
      // suppressed unless server's score gets ahead of ours (rare); while the
      // outbox is draining, snapshots don't roll this back at all.
      if (!problem) return { correct: true };
      if (isCorrect) {
        me.score += 1;
        // Provisional, and only an estimate of the room's clock: the room
        // restamps it on its own the moment its `advance` echoes back.
        if (me.score >= raceLength && me.finishMs == null && raceStartedAtMs != null) {
          me.finishMs = raceElapsedMs();
        }
        emit('advance', { laneId: me.id, score: me.score, finishMs: me.finishMs });
        const next = sequence[me.score] ?? null;
        if (next) emit('problem', { problem: next });
        return { correct: true };
      }
      emit('wrong', { laneId: me.id });
      return { correct: false };
    },
    currentProblemFor,
    getState() {
      if (raceSettled) return 'finished';
      return raceStarted ? 'racing' : 'idle';
    },
    quit() {
      clearPending();
      roomClient.send({ type: 'quit' });
      if (typeof onLocalQuit === 'function') onLocalQuit();
    },
    stop() {
      stopped = true;
      clearPending();
      if (botRafId) { cancelAnimationFrame(botRafId); botRafId = null; }
      offOpen();
      unsubscribe();
    },
  };
}

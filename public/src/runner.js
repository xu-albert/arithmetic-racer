// Local "simulated server" — owns race state, drives precomputed bot timelines, exposes events.
// Same shape as remote-runner.js, so attachRaceUI works unchanged across solo and rooms.
//
// Events emitted (as (eventName, payload)):
//   countdown { n }           — n=3, 2, 1; one per second before start
//   start     { problem }     — race begins; problem is the first one for the player
//   advance   { laneId, score, finishMs? }   — a racer answered correctly; finishMs set if they finished
//   problem   { problem }     — next problem for the player after a correct answer
//   wrong     { laneId }      — player submitted a wrong answer (no penalty, just a UI ping)
//   drop      { laneId }      — player quit mid-race
//   finish    { rankings }    — race over; rankings sorted best-first, dropped at the bottom

import { generateSequence, validateAnswer } from './game.js';
import { computeBotTimelines, scoreBotAt } from './bot-timeline.js';
import { rankRacers } from './rankings.js';

export const RACE_LENGTH = 10;
export const COUNTDOWN_SECONDS = 3;
// After the player crosses the line, give close-behind bots this long to finish
// before locking in the podium. Anyone still racing at expiry is marked dnf.
export const GRACE_PERIOD_MS = 5000;

export function createRunner({ difficulty, seed, botSeed, player, bots = [], length = RACE_LENGTH }) {
  const sequence = generateSequence(difficulty, length, seed);
  // XOR decorrelates the bot RNG stream from the problem sequence when callers
  // pass only `seed`, while keeping a given seed deterministic across replays.
  const resolvedBotSeed = botSeed ?? (((seed ?? 0) ^ 0x9e3779b9) >>> 0);
  const botTimelines = computeBotTimelines({
    botSeed: resolvedBotSeed,
    botTiers: bots.map((b) => b.tier),
    difficulty,
    raceLength: length,
  });

  const racers = [
    {
      id: 'player',
      handle: player.handle,
      isBot: false,
      tier: null,
      score: 0,
      finishMs: null,
      dropped: false,
      dnf: false,
      // Stat tracking — used by main.js when POSTing the race-result.
      // Not used for ranking; bots don't track these.
      attempts: 0,
      longestStreak: 0,
      currentStreak: 0,
      problemTimings: [],
    },
    ...bots.map((b, i) => ({
      id: `bot-${i}`,
      handle: b.handle,
      isBot: true,
      tier: b.tier,
      score: 0,
      finishMs: null,
      dropped: false,
      dnf: false,
    })),
  ];

  const listeners = new Set();
  let state = 'idle';
  let startedAt = null;
  let botRafId = null;
  const timers = new Set();

  function emit(event, data) {
    for (const l of listeners) l(event, data);
  }

  function setTimer(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return t;
  }

  function clearAllTimers() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }

  function cancelBotTick() {
    if (botRafId != null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(botRafId);
      botRafId = null;
    }
  }

  function botsStillRunning() {
    return botTimelines.some((_, i) => {
      const bot = racers[i + 1];
      return bot && bot.finishMs == null && !bot.dropped && !bot.dnf;
    });
  }

  function catchUpBots(elapsed) {
    const moved = [];
    if (elapsed < 0) return moved;
    for (let i = 0; i < botTimelines.length; i++) {
      const bot = racers[i + 1];
      if (!bot || bot.finishMs != null || bot.dropped || bot.dnf) continue;
      const timeline = botTimelines[i];
      const newScore = scoreBotAt(timeline, elapsed);
      if (newScore <= bot.score) continue;
      bot.score = newScore;
      if (newScore >= length) {
        bot.finishMs = timeline[length - 1];
      }
      moved.push(bot);
    }
    return moved;
  }

  function emitBotAdvances(moved) {
    for (const bot of moved) {
      emit('advance', { laneId: bot.id, score: bot.score, finishMs: bot.finishMs });
    }
  }

  function tickBots() {
    botRafId = null;
    if (state !== 'racing') return;
    const moved = catchUpBots(Date.now() - startedAt);
    emitBotAdvances(moved);
    if (moved.length > 0) checkRaceComplete();
    if (state === 'racing' && botsStillRunning() && typeof requestAnimationFrame === 'function') {
      botRafId = requestAnimationFrame(tickBots);
    }
  }

  function advancePlayer() {
    if (state !== 'racing') return;
    const r = racers[0];
    if (!r || r.dropped || r.score >= length) return;
    const prev = !r.isBot && r.problemTimings.length > 0
      ? r.problemTimings[r.problemTimings.length - 1]
      : 0;
    const elapsed = Math.max(prev, Math.round(Date.now() - startedAt));
    r.score++;
    if (!r.isBot) {
      r.problemTimings.push(elapsed);
    }
    if (r.score >= length) {
      r.finishMs = elapsed;
    }
    emit('advance', { laneId: r.id, score: r.score, finishMs: r.finishMs });
    if (r.score >= length) {
      // Catch up bots before deciding whether to arm the grace window, so bots
      // that already crossed the line end the race immediately.
      emitBotAdvances(catchUpBots(Date.now() - startedAt));
      checkRaceComplete();
      if (state === 'racing') {
        // Give close-behind bots a short window to finish before locking the podium.
        setTimer(finishRace, GRACE_PERIOD_MS);
      }
    }
  }

  function checkRaceComplete() {
    if (state !== 'racing') return;
    const allDone = racers.every((r) => r.dropped || r.score >= length);
    if (allDone) finishRace();
  }

  function startRace() {
    state = 'racing';
    startedAt = Date.now();
    emit('start', { problem: sequence[0] });
    if (botTimelines.length > 0 && typeof requestAnimationFrame === 'function') {
      botRafId = requestAnimationFrame(tickBots);
    }
  }

  function getRankings() {
    return rankRacers(racers);
  }

  function finishRace() {
    if (state === 'finished') return;
    state = 'finished';
    cancelBotTick();
    clearAllTimers();
    if (startedAt != null) {
      emitBotAdvances(catchUpBots(Date.now() - startedAt));
    }
    for (const r of racers) {
      if (!r.dropped && r.finishMs == null) r.dnf = true;
    }
    emit('finish', { rankings: getRankings() });
  }

  return {
    racers,
    sequence,
    botTimelines,
    raceLength: length,
    getRankings,

    on(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },

    start() {
      if (state !== 'idle') return;
      state = 'countdown';
      let n = COUNTDOWN_SECONDS;
      const tick = () => {
        emit('countdown', { n });
        n--;
        if (n >= 1) setTimer(tick, 1000);
        else setTimer(startRace, 1000);
      };
      tick();
    },

    submitAnswer(input) {
      if (state !== 'racing') return { correct: false, reason: 'not-racing' };
      const player = racers.find((r) => !r.isBot);
      if (player.score >= length) return { correct: false, reason: 'finished' };
      const problem = sequence[player.score];
      player.attempts++;
      if (validateAnswer(problem, input)) {
        player.currentStreak++;
        if (player.currentStreak > player.longestStreak) {
          player.longestStreak = player.currentStreak;
        }
        advancePlayer();
        const next = sequence[player.score] ?? null;
        if (next && state === 'racing') emit('problem', { problem: next });
        return { correct: true, next };
      }
      player.currentStreak = 0;
      emit('wrong', { laneId: 'player' });
      return { correct: false };
    },

    currentProblemFor(laneId) {
      const r = racers.find((x) => x.id === laneId);
      if (!r) return null;
      return sequence[r.score] ?? null;
    },

    getState() {
      return state;
    },

    quit() {
      if (state !== 'racing') return;
      const player = racers.find((r) => !r.isBot);
      if (!player || player.dropped || player.score >= length) return;
      player.dropped = true;
      emit('drop', { laneId: player.id });
      finishRace();
    },

    stop() {
      cancelBotTick();
      clearAllTimers();
      state = 'finished';
    },
  };
}

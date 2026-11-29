import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createScreenNav, createHomeNavigator } from './screen-nav.js';

function fakeScreen(id, { hidden = true, backLink = null } = {}) {
  const classes = new Set(hidden ? ['hidden'] : []);
  return {
    id,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        const shouldHave = force === undefined ? !classes.has(c) : Boolean(force);
        if (shouldHave) classes.add(c);
        else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    querySelector: (sel) => (sel === '.profile__back' ? backLink : null),
  };
}

function makeScreens(initial = 'lobby-room') {
  const backLink = { textContent: '← Back to lobby' };
  const screens = {
    lobby: fakeScreen('lobby', { hidden: initial !== 'lobby' }),
    'lobby-room': fakeScreen('lobby-room', { hidden: initial !== 'lobby-room' }),
    race: fakeScreen('race', { hidden: initial !== 'race' }),
    results: fakeScreen('results', { hidden: initial !== 'results' }),
    profile: fakeScreen('profile', { hidden: true, backLink }),
    'room-expired': fakeScreen('room-expired', { hidden: initial !== 'room-expired' }),
  };
  return { screens, backLink };
}

describe('createScreenNav — Profile return-screen tracking', () => {
  test('opening Profile from #lobby-room (direct ?room= boot) returns to #lobby-room without unhiding #lobby', () => {
    const { screens, backLink } = makeScreens('lobby-room');
    let lobbyShownCount = 0;
    let lobbyWiredCount = 0;
    const nav = createScreenNav({
      screens,
      onLobbyShown: () => { lobbyShownCount++; },
      onEnsureLobbyWired: () => { lobbyWiredCount++; },
    });

    nav.showScreen('lobby-room');
    nav.openProfile();

    assert.equal(screens.profile.classList.contains('hidden'), false);
    assert.equal(screens['lobby-room'].classList.contains('hidden'), true);
    assert.equal(screens.lobby.classList.contains('hidden'), true);
    assert.equal(backLink.textContent, '← Back');

    nav.closeProfile();

    assert.equal(screens.profile.classList.contains('hidden'), true);
    assert.equal(screens['lobby-room'].classList.contains('hidden'), false);
    assert.equal(screens.lobby.classList.contains('hidden'), true, '#lobby must remain hidden');
    assert.equal(lobbyShownCount, 0);
    assert.equal(lobbyWiredCount, 0);
  });

  test('opening Profile from #lobby keeps "← Back to lobby" and returns to #lobby', () => {
    const { screens, backLink } = makeScreens('lobby');
    let lobbyShownCount = 0;
    let lobbyWiredCount = 0;
    const nav = createScreenNav({
      screens,
      onLobbyShown: () => { lobbyShownCount++; },
      onEnsureLobbyWired: () => { lobbyWiredCount++; },
    });

    nav.showScreen('lobby');
    assert.equal(lobbyShownCount, 1);

    nav.openProfile();
    assert.equal(backLink.textContent, '← Back to lobby');
    assert.equal(screens.lobby.classList.contains('hidden'), true);
    assert.equal(screens.profile.classList.contains('hidden'), false);

    nav.closeProfile();
    assert.equal(screens.lobby.classList.contains('hidden'), false);
    assert.equal(screens.profile.classList.contains('hidden'), true);
    assert.equal(lobbyShownCount, 2);
    assert.equal(lobbyWiredCount, 1);
  });

  test('opening Profile from #race or #results (including direct DOM toggle by ui.js) restores the active screen', () => {
    const { screens, backLink } = makeScreens('race');
    const nav = createScreenNav({ screens });
    nav.showScreen('race');

    // Open mid-race
    nav.openProfile();
    assert.equal(backLink.textContent, '← Back');
    nav.closeProfile();
    assert.equal(screens.race.classList.contains('hidden'), false);

    // Simulate ui.js transitioning race -> results directly without showScreen()
    screens.race.classList.add('hidden');
    screens.results.classList.remove('hidden');

    nav.openProfile();
    assert.equal(backLink.textContent, '← Back');
    assert.equal(screens.results.classList.contains('hidden'), true);
    nav.closeProfile();
    assert.equal(screens.results.classList.contains('hidden'), false);
    assert.equal(screens.race.classList.contains('hidden'), true);
  });

  test('re-dispatching open-profile while already on #profile preserves the original returnScreen', () => {
    const { screens } = makeScreens('lobby-room');
    const nav = createScreenNav({ screens });
    nav.showScreen('lobby-room');

    nav.openProfile();
    nav.openProfile();
    nav.closeProfile();

    assert.equal(screens['lobby-room'].classList.contains('hidden'), false);
    assert.equal(screens.lobby.classList.contains('hidden'), true);
  });

  test('opening Profile when mountProfile already unhid #profile still records a screen listed after profile in screens', () => {
    const { screens, backLink } = makeScreens('room-expired');
    const nav = createScreenNav({ screens });
    nav.showScreen('room-expired');

    // Simulate mountProfile's open-profile listener running before nav.openProfile()
    screens.profile.classList.remove('hidden');
    nav.openProfile();
    assert.equal(backLink.textContent, '← Back');
    assert.equal(nav.getReturnScreen(), 'room-expired');

    nav.closeProfile();
    assert.equal(screens['room-expired'].classList.contains('hidden'), false);
    assert.equal(screens.profile.classList.contains('hidden'), true);
  });
});

function makeCancelableEvent() {
  let defaultPrevented = false;
  return {
    get defaultPrevented() { return defaultPrevented; },
    preventDefault() { defaultPrevented = true; },
  };
}

describe('createHomeNavigator — brand link navigation', () => {
  test('returns from Profile to #lobby in-place and refreshes leaderboard', () => {
    const { screens } = makeScreens('lobby');
    let lobbyShown = 0;
    let lobbyWired = 0;
    let refreshes = 0;
    const nav = createScreenNav({
      screens,
      onLobbyShown: () => { lobbyShown++; },
      onEnsureLobbyWired: () => { lobbyWired++; },
    });
    nav.showScreen('lobby');
    nav.openProfile();
    assert.equal(screens.profile.classList.contains('hidden'), false);

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => false,
      getLobbyHandle: () => null,
      refreshLeaderboard: () => { refreshes++; },
    });

    const ev = makeCancelableEvent();
    handleHome(ev);

    assert.equal(ev.defaultPrevented, true);
    assert.equal(screens.lobby.classList.contains('hidden'), false);
    assert.equal(screens.profile.classList.contains('hidden'), true);
    assert.equal(nav.getReturnScreen(), 'lobby');
    assert.equal(lobbyWired, 1);
    assert.equal(lobbyShown, 2);
    assert.equal(refreshes, 1);
  });

  test('stays on #lobby without redundantly refreshing the leaderboard when already home', () => {
    const { screens } = makeScreens('lobby');
    let refreshes = 0;
    const nav = createScreenNav({ screens });
    nav.showScreen('lobby');

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => false,
      getLobbyHandle: () => null,
      refreshLeaderboard: () => { refreshes++; },
    });

    const ev = makeCancelableEvent();
    handleHome(ev);

    assert.equal(ev.defaultPrevented, true);
    assert.equal(screens.lobby.classList.contains('hidden'), false);
    assert.equal(refreshes, 0);
  });

  test('tears down an active solo race or results screen before showing #lobby', () => {
    const { screens } = makeScreens('race');
    let cleanups = 0;
    let refreshes = 0;
    const nav = createScreenNav({ screens });
    nav.showScreen('race');

    // Simulate ui.js transitioning race -> results directly on the DOM.
    screens.race.classList.add('hidden');
    screens.results.classList.remove('hidden');

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => false,
      getLobbyHandle: () => null,
      cleanupRace: () => { cleanups++; },
      refreshLeaderboard: () => { refreshes++; },
    });

    const ev = makeCancelableEvent();
    handleHome(ev);

    assert.equal(ev.defaultPrevented, true);
    assert.equal(cleanups, 1);
    assert.equal(screens.lobby.classList.contains('hidden'), false);
    assert.equal(screens.results.classList.contains('hidden'), true);
    assert.equal(refreshes, 1);
  });

  test('quits and detaches an active room before navigating to / and ignores repeat clicks', () => {
    const { screens } = makeScreens('lobby-room');
    const nav = createScreenNav({ screens });
    nav.showScreen('lobby-room');

    const sent = [];
    let detached = 0;
    let cleanedRace = 0;
    let cleanedCaptcha = 0;
    let hidModal = 0;
    const assigned = [];
    let pendingTimer = null;
    let lobbyHandle = {
      client: { send: (msg) => sent.push(msg) },
      detach: () => { detached++; },
    };

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => true,
      getLobbyHandle: () => lobbyHandle,
      clearLobbyHandle: () => { lobbyHandle = null; },
      cleanupRace: () => { cleanedRace++; },
      cleanupCaptcha: () => { cleanedCaptcha++; },
      hideInviteModal: () => { hidModal++; },
      assignLocation: (url) => assigned.push(url),
      schedule: (fn, ms) => { pendingTimer = { fn, ms }; },
    });

    const ev1 = makeCancelableEvent();
    handleHome(ev1);

    assert.equal(ev1.defaultPrevented, true);
    assert.equal(cleanedRace, 1);
    assert.equal(cleanedCaptcha, 1);
    assert.equal(hidModal, 1);
    assert.equal(lobbyHandle, null);
    assert.deepEqual(sent, [{ type: 'quit' }]);
    assert.equal(pendingTimer?.ms, 100);
    assert.equal(detached, 0);

    // Rapid second click during the 100ms quit flush stays canceled without double-navigating.
    const ev2 = makeCancelableEvent();
    handleHome(ev2);
    assert.equal(ev2.defaultPrevented, true);
    assert.equal(sent.length, 1);

    pendingTimer.fn();
    assert.equal(detached, 1);
    assert.deepEqual(assigned, ['/']);
  });

  test('falls through to native link navigation after the flush completes (e.g. bfcache restore)', () => {
    const { screens } = makeScreens('lobby-room');
    const nav = createScreenNav({ screens });
    nav.showScreen('lobby-room');

    let detached = 0;
    let cleanedRace = 0;
    let cleanedCaptcha = 0;
    let hidModal = 0;
    const assigned = [];
    let pendingTimer = null;
    let lobbyHandle = {
      client: { send: () => {} },
      detach: () => { detached++; },
    };

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => true,
      getLobbyHandle: () => lobbyHandle,
      clearLobbyHandle: () => { lobbyHandle = null; },
      cleanupRace: () => { cleanedRace++; },
      cleanupCaptcha: () => { cleanedCaptcha++; },
      hideInviteModal: () => { hidModal++; },
      assignLocation: (url) => assigned.push(url),
      schedule: (fn, ms) => { pendingTimer = { fn, ms }; },
    });

    const ev1 = makeCancelableEvent();
    handleHome(ev1);
    assert.equal(ev1.defaultPrevented, true);
    pendingTimer.fn();
    assert.equal(detached, 1);
    assert.deepEqual(assigned, ['/']);

    const evAfterRestore = makeCancelableEvent();
    handleHome(evAfterRestore);
    assert.equal(evAfterRestore.defaultPrevented, false);
    assert.equal(detached, 1);
    assert.deepEqual(assigned, ['/']);
    assert.equal(cleanedRace, 2);
    assert.equal(cleanedCaptcha, 2);
    assert.equal(hidModal, 2);
  });

  test('still detaches and navigates home when room client.send throws on a closed socket', () => {
    const { screens } = makeScreens('lobby-room');
    const nav = createScreenNav({ screens });
    let detached = 0;
    const assigned = [];
    let lobbyHandle = {
      client: { send: () => { throw new Error('socket closed'); } },
      detach: () => { detached++; },
    };

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => true,
      getLobbyHandle: () => lobbyHandle,
      clearLobbyHandle: () => { lobbyHandle = null; },
      assignLocation: (url) => assigned.push(url),
      schedule: (fn) => fn(),
    });

    const ev = makeCancelableEvent();
    handleHome(ev);
    assert.equal(ev.defaultPrevented, true);
    assert.equal(detached, 1);
    assert.deepEqual(assigned, ['/']);
  });

  test('allows native link navigation when ?room= is present with no active lobbyHandle (room-expired)', () => {
    const { screens } = makeScreens('room-expired');
    const nav = createScreenNav({ screens });
    nav.showScreen('room-expired');
    let cleanedRace = 0;
    let cleanedCaptcha = 0;

    const handleHome = createHomeNavigator({
      nav,
      hasRoomParam: () => true,
      getLobbyHandle: () => null,
      cleanupRace: () => { cleanedRace++; },
      cleanupCaptcha: () => { cleanedCaptcha++; },
    });

    const ev = makeCancelableEvent();
    handleHome(ev);

    assert.equal(ev.defaultPrevented, false);
    assert.equal(cleanedRace, 1);
    assert.equal(cleanedCaptcha, 1);
  });
});

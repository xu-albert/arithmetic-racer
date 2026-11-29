// Screen switching, Profile return-screen tracking, and header home navigation
// for main.js. Extracted so unit tests can exercise direct ?room= boot,
// in-room Profile open/close, results->Profile->results, and brand-link home
// navigation without a browser.

export function createScreenNav({ screens, onLobbyShown, onEnsureLobbyWired } = {}) {
  let currentScreen = null;
  let returnScreen = 'lobby';

  function showScreen(name) {
    for (const [key, el] of Object.entries(screens)) {
      el?.classList.toggle('hidden', key !== name);
    }
    currentScreen = name;
    if (name === 'lobby') onLobbyShown?.();
  }

  function activeScreen() {
    // ui.js transitions race -> results directly on screens.race/results, so
    // check which screen element is actually unhidden before falling back.
    for (const [key, el] of Object.entries(screens)) {
      if (key !== 'profile' && el && !el.classList.contains('hidden')) return key;
    }
    return currentScreen;
  }

  function openProfile() {
    const visible = activeScreen();
    if (visible && visible !== 'profile') returnScreen = visible;
    const backLink = screens.profile?.querySelector('.profile__back');
    if (backLink) {
      backLink.textContent = returnScreen === 'lobby' ? '← Back to lobby' : '← Back';
    }
    showScreen('profile');
  }

  function closeProfile() {
    const target = returnScreen || 'lobby';
    if (target === 'lobby') onEnsureLobbyWired?.();
    showScreen(target);
  }

  function goHome() {
    returnScreen = 'lobby';
    onEnsureLobbyWired?.();
    showScreen('lobby');
  }

  return {
    showScreen,
    openProfile,
    closeProfile,
    goHome,
    getActiveScreen: activeScreen,
    getCurrentScreen: () => currentScreen,
    getReturnScreen: () => returnScreen,
  };
}

/**
 * Coordinates returning to the home lobby when the header brand link fires
 * a cancelable `navigate-home` event. Handles SPA teardown (solo race/results,
 * profile) in place, cleanly quits active rooms before navigating to `/`, and
 * lets stale `?room=` pages fall through to native `<a href="/">` navigation.
 */
export function createHomeNavigator({
  nav,
  hasRoomParam,
  getLobbyHandle,
  clearLobbyHandle,
  cleanupRace,
  cleanupCaptcha,
  hideInviteModal,
  refreshLeaderboard,
  assignLocation,
  schedule = (fn, ms) => setTimeout(fn, ms),
} = {}) {
  let leavingRoom = false;

  return function handleNavigateHome(event) {
    if (leavingRoom) {
      event?.preventDefault?.();
      return;
    }

    const lobbyHandle = getLobbyHandle?.() ?? null;
    if (lobbyHandle) {
      event?.preventDefault?.();
      leavingRoom = true;
      cleanupRace?.();
      cleanupCaptcha?.();
      hideInviteModal?.();
      clearLobbyHandle?.();
      try {
        lobbyHandle.client.send({ type: 'quit' });
      } catch {
        // Socket may already be closed (e.g. refused quick match); still leave.
      }
      schedule(() => {
        leavingRoom = false;
        lobbyHandle.detach();
        assignLocation?.('/');
      }, 100);
      return;
    }

    if (hasRoomParam?.()) {
      // URL still carries ?room= (e.g. room-expired): tear down any stray
      // overlays and allow native <a href="/"> navigation to clear the URL.
      cleanupRace?.();
      cleanupCaptcha?.();
      hideInviteModal?.();
      return;
    }

    event?.preventDefault?.();
    const wasOnLobby = nav.getActiveScreen() === 'lobby';
    cleanupRace?.();
    hideInviteModal?.();
    nav.goHome();
    if (!wasOnLobby) refreshLeaderboard?.();
  };
}

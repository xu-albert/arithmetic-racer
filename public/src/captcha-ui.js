// DOM shell for the Cloudflare Turnstile verification banner. All of the
// lifecycle lives in captcha-session.js; this only paints what the session
// reports and mounts/tears down the Turnstile widget.
//
// Mounted on document.body rather than a screen, and attached for as long as
// the room is, because a challenge is not part of the race: it opens at the
// racer's own finish while others are still racing, it outlives the results
// screen, and after a reload the player is standing in the room lobby when the
// server re-offers it.

import { createCaptchaSession } from './captcha-session.js';

export const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise = null;

function defaultLoadTurnstile() {
  if (typeof window !== 'undefined' && window.turnstile && typeof window.turnstile.render === 'function') {
    return Promise.resolve(window.turnstile);
  }
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.addEventListener('load', () => {
      if (typeof window !== 'undefined' && window.turnstile && typeof window.turnstile.render === 'function') {
        resolve(window.turnstile);
      } else {
        scriptPromise = null;
        reject(new Error('Turnstile API unavailable after script load'));
      }
    });
    script.addEventListener('error', () => {
      scriptPromise = null;
      reject(new Error('Failed to load Turnstile script'));
    });
    (document.head ?? document.body).appendChild(script);
  });
  return scriptPromise;
}

export function attachCaptchaUI({ client, loadTurnstile = defaultLoadTurnstile }) {
  const banner = document.createElement('div');
  banner.id = 'captcha-banner';
  banner.className = 'hidden';
  banner.setAttribute('role', 'status');

  const textEl = document.createElement('div');
  textEl.className = 'captcha-text';
  const widgetEl = document.createElement('div');
  widgetEl.className = 'captcha-widget hidden';
  const statusEl = document.createElement('div');
  statusEl.className = 'captcha-status';
  const countdownEl = document.createElement('div');
  countdownEl.className = 'captcha-countdown';

  banner.append(textEl, widgetEl, statusEl, countdownEl);
  document.body.appendChild(banner);

  let mountedChallengeId = null;
  let widgetId = null;
  let activeTurnstile = null;
  let mountSeq = 0;
  let destroyed = false;

  function unmountWidget() {
    mountSeq += 1;
    if (widgetId != null && activeTurnstile && typeof activeTurnstile.remove === 'function') {
      try {
        activeTurnstile.remove(widgetId);
      } catch {
        /* widget already removed */
      }
    }
    widgetId = null;
    mountedChallengeId = null;
    widgetEl.textContent = '';
  }

  function mountWidget(view) {
    unmountWidget();
    mountedChallengeId = view.challengeId ?? view.siteKey;
    const seq = mountSeq;
    statusEl.textContent = 'Loading check…';

    Promise.resolve(loadTurnstile()).then((turnstile) => {
      if (destroyed || seq !== mountSeq || !session.active) return;
      activeTurnstile = turnstile;
      statusEl.textContent = '';
      widgetId = turnstile.render(widgetEl, {
        sitekey: view.siteKey,
        action: view.action,
        cData: view.challengeId ?? undefined,
        theme: 'light',
        callback: (token) => {
          if (destroyed || seq !== mountSeq) return;
          session.submitToken(token);
        },
        'error-callback': () => {
          if (destroyed || seq !== mountSeq) return;
          statusEl.textContent = 'Verification check failed to load. Retrying…';
        },
        'expired-callback': () => {
          if (destroyed || seq !== mountSeq) return;
          statusEl.textContent = 'Check expired — please complete it again.';
        },
      });
    }).catch(() => {
      if (destroyed || seq !== mountSeq) return;
      statusEl.textContent = 'Couldn\'t load the human check. Disable script blockers and try again.';
    });
  }

  const session = createCaptchaSession({
    send: (msg) => client.send(msg),
    onChange: render,
  });

  function render(view) {
    if (!view) {
      unmountWidget();
      banner.classList.add('hidden');
      widgetEl.classList.add('hidden');
      statusEl.textContent = '';
      countdownEl.textContent = '';
      return;
    }
    banner.classList.remove('hidden');
    textEl.textContent = view.title ?? view.message ?? '';
    countdownEl.textContent = view.secondsLeft == null ? '' : `${view.secondsLeft}s`;

    if (view.verifying && view.siteKey) {
      widgetEl.classList.remove('hidden');
      const key = view.challengeId ?? view.siteKey;
      if (mountedChallengeId !== key) {
        mountWidget(view);
      }
    } else {
      unmountWidget();
      widgetEl.classList.add('hidden');
      statusEl.textContent = view.status ?? '';
    }
  }

  const off = client.on((msg) => session.receive(msg));

  return () => {
    destroyed = true;
    off();
    unmountWidget();
    session.destroy();
    banner.remove();
  };
}

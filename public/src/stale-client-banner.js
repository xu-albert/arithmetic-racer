// Non-jarring reload banner shown when the room server reports an incompatible
// protocol version (stale browser tab across a breaking deploy).
//
// Reuses `#update-banner` from index.html when present, or mounts one on
// `document.body` so it works identically across every screen and in tests.

export const DEFAULT_STALE_CLIENT_MESSAGE = 'Update available — please reload to continue.';

/**
 * Show the reload banner and wire its Reload button. Idempotent: repeated calls
 * keep a single banner element and a single click listener.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.message]
 * @param {function} [opts.reload] - reload callback (defaults to location.reload)
 * @param {Document} [opts.doc] - document to render into (defaults to globalThis.document)
 * @returns {HTMLElement|null}
 */
export function showStaleClientBanner({
  message,
  reload = () => location.reload(),
  doc = globalThis.document,
} = {}) {
  if (!doc) return null;

  let banner = doc.getElementById('update-banner');
  let msgEl = doc.getElementById('update-banner-message');
  let btn = doc.getElementById('update-banner-reload');

  if (!banner) {
    banner = doc.createElement('div');
    banner.id = 'update-banner';
    banner.className = 'update-banner';
    banner.setAttribute('role', 'alert');
    banner.setAttribute('aria-live', 'assertive');

    msgEl = doc.createElement('span');
    msgEl.id = 'update-banner-message';
    msgEl.className = 'update-banner__message';

    btn = doc.createElement('button');
    btn.id = 'update-banner-reload';
    btn.type = 'button';
    btn.className = 'primary update-banner__reload';
    btn.textContent = 'Reload';

    banner.append(msgEl, btn);
    doc.body?.appendChild?.(banner);
  }

  if (msgEl) {
    msgEl.textContent = (typeof message === 'string' && message.trim())
      ? message.trim()
      : DEFAULT_STALE_CLIENT_MESSAGE;
  }

  if (btn) {
    btn._staleReload = reload;
    if (!btn._staleReloadBound) {
      btn._staleReloadBound = true;
      btn.addEventListener('click', () => btn._staleReload?.());
    }
  }

  banner.classList.remove('hidden');
  btn?.focus?.({ preventScroll: true });
  return banner;
}

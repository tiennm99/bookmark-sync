/**
 * Popup: status, last sync, "Sync now", errors, and a pointer to the
 * options page for a held mass delete. Talks to the background with
 * `UiMessage` (see `src/ext/background.js`); a reply of `{error: string}` is
 * shown as an error.
 * @module ui/popup
 */

import {
  RESULT_TEXT, builder, choosesFirstSync, clockText, countRemovals, errorText, extApi, icon, inBackoff, itemsText,
  pageHeader, restoreFocus, send, stopLead, stopText, stopTone, toneIcon,
} from './shared.js';

/** @import { StatusReply } from '../src/ext/background.js' */
/** @import { Tone } from './shared.js' */

/**
 * Renders the popup into `root`.
 * @param {HTMLElement} root
 * @returns {Promise<void>}
 */
export async function renderPopup(root) {
  const api = extApi();
  const doc = root.ownerDocument;
  const h = builder(doc);

  const bannerIcon = h('span', { class: 'banner-icon' });
  const state = h('p', { id: 'state', role: 'status' });
  const error = h('p', { id: 'error', role: 'alert' });
  const review = h('p', { id: 'review', role: 'status' });
  const banner = h('div', { 'class': 'banner', 'data-tone': 'neutral' }, bannerIcon, h('div', { class: 'banner-text' }, state, error, review));
  const last = h('p', { id: 'last' });

  const openOptions = () => void api.runtime.openOptionsPage();
  const syncNow = h('button', { type: 'button', text: 'Sync now', onclick: onSync });
  const options = h('button', { type: 'button', text: 'Options', onclick: openOptions });
  const reviewButton = h('button', { type: 'button', text: 'Review in options', hidden: true, onclick: openOptions });

  let configured = true;

  /**
   * @param {Tone} tone
   * @param {boolean} [paused]
   */
  function setTone(tone, paused = false) {
    banner.setAttribute('data-tone', tone);
    bannerIcon.replaceChildren(icon(doc, toneIcon(tone, paused)));
  }

  /**
   * Fills the button of the next step; the others are outlined.
   * @param {HTMLElement | null} primary
   */
  function fill(primary) {
    for (const el of [syncNow, options, reviewButton]) {
      if (el === primary) el.setAttribute('class', 'primary');
      else el.removeAttribute('class');
    }
  }

  /** @param {StatusReply} s */
  function draw(s) {
    const r = s.last;
    const stop = r?.status === 'stopped' ? r.stop : undefined;
    const held = s.configured ? s.needsConfirm ?? [] : [];
    configured = s.configured;
    error.textContent = '';
    review.textContent = '';
    syncNow.disabled = !s.configured;
    // Both buttons open the same page, so only one of them shows.
    options.hidden = held.length > 0;
    reviewButton.hidden = held.length === 0;

    if (!s.configured) {
      setTone('neutral');
      state.textContent = 'Not set up yet.';
      last.textContent = 'Open the options to connect a database.';
      fill(options);
      return;
    }
    if (choosesFirstSync(s)) {
      last.textContent = 'Sync now stores your bookmarks in plain text; to encrypt them, open the options first.';
    } else if (s.lastV > 0) {
      const encryption = s.encrypted === null ? '' : s.encrypted ? ' Encrypted.' : ' Not encrypted.';
      last.textContent = `Synced version ${s.lastV}.${encryption}`;
    } else {
      last.textContent = 'Not synced yet.';
    }
    const waiting = inBackoff(s);
    // Held deletions outlast a later stop for another reason, which is shown as well.
    const otherStop = r?.status === 'stopped' && stop !== 'needs-confirm';
    if (held.length) {
      review.textContent = `${otherStop ? 'An earlier sync' : 'This'} would delete ${itemsText(countRemovals(held).total)}. Nothing is deleted until you decide.`;
    }
    if (held.length && !otherStop) {
      setTone('warning', true);
      state.textContent = 'Sync paused.';
      fill(reviewButton);
    } else if (!r) {
      setTone('neutral');
      state.textContent = 'Waiting for the first sync.';
      fill(s.started ? syncNow : options);
    } else if (r.status === 'stopped') {
      const lead = stopLead(stop, s.started);
      setTone(stopTone(stop), lead === 'Sync paused');
      state.textContent = `${lead}.`;
      error.textContent = stop ? stopText(stop, s.started) : r.message || 'Open the options for details.';
      if (held.length) fill(reviewButton);
      else if (!s.started) fill(options);
      else if (stop === 'backoff') fill(null);
      else fill(!stop || stop === 'rekey-conflict' ? syncNow : options);
    } else {
      setTone(waiting ? 'warning' : 'ok');
      state.textContent = RESULT_TEXT[r.status] ?? r.status;
      fill(waiting ? null : syncNow);
    }
    if (waiting) {
      error.textContent = `${error.textContent} Sync tries again at ${clockText(/** @type {number} */ (s.backoffUntil))}.`.trim();
    }
  }

  /**
   * @param {string} text
   */
  function showError(text) {
    setTone('error');
    error.textContent = text;
  }

  /** Re-reads the status. */
  async function refresh() {
    try {
      draw(/** @type {StatusReply} */ (await send(api, { type: 'status' })));
    } catch (e) {
      state.textContent = 'Status unavailable.';
      showError(errorText(e));
      fill(null);
    }
  }

  /** Runs a sync and shows the state it leaves. */
  async function onSync() {
    const origin = /** @type {HTMLElement | null} */ (doc.activeElement);
    syncNow.disabled = true;
    setTone('neutral');
    state.textContent = 'Syncing…';
    error.textContent = '';
    review.textContent = '';
    try {
      await send(api, { type: 'sync-now' });
      await refresh();
    } catch (e) {
      await refresh();
      showError(errorText(e));
    }
    syncNow.disabled = !configured;
    restoreFocus(origin, reviewButton.hidden ? options : reviewButton);
  }

  setTone('neutral');
  state.textContent = 'Reading the status…';
  root.replaceChildren(pageHeader(h, '20'), banner, last, h('div', { class: 'actions' }, syncNow, options, reviewButton));
  await refresh();
}

// Render only in the real popup; importing the module has no side effects.
const page = globalThis.document?.querySelector?.('main[data-page="popup"]');
if (page && extApi()?.runtime?.id) {
  renderPopup(page).catch((error) => {
    page.textContent = `The popup failed to load: ${errorText(error)}`;
  });
}

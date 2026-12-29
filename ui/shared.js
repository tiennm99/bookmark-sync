/**
 * What the options page and the popup share: messages to the background, the
 * wording and tone of each sync state, icons and small DOM helpers.
 * @module ui/shared
 */

/** @import { UiMessage, StatusReply } from '../src/ext/background.js' */
/** @import { RunResult } from '../src/core/session.js' */
/** @import { StopReason } from '../src/core/protocol.js' */
/** @import { RemovalSummary } from '../src/core/guard.js' */

/** @typedef {'neutral' | 'ok' | 'warning' | 'error'} Tone */

/**
 * User-facing text for every stop reason.
 * @type {Record<StopReason, string>}
 */
export const STOP_TEXT = {
  'prefix-in-use': 'The prefix already holds data that is not from bookmark-sync. Choose another prefix under Connection.',
  'update-needed': 'The data on the server was written by a newer version. Update the extension.',
  'flushed': 'The server lost its data for this prefix, or the endpoint or prefix is wrong. Your bookmarks on this device are safe.',
  'replaced': 'The data on the server was deleted and another device started again. Nothing was changed on this device.',
  'noperm': 'The token is not allowed to run a command the extension needs. Run the commands under Access control again.',
  'auth': 'The endpoint rejected the token. Check the token under Connection.',
  'needs-passphrase': 'The profile is encrypted. Enter the passphrase under Encryption.',
  'wrong-passphrase': 'The passphrase is wrong. Enter it again under Encryption.',
  'epoch-confirm': 'Another device weakened or removed the encryption. Nothing was changed on this device. If you made this change, accept it; you can encrypt again afterwards. If you did not, do not accept it: replace the REST token first.',
  'bad-kdf': 'The server asks for key settings weaker than this extension accepts. Sync is refused.',
  'pending-rekey': 'Another device is changing the encryption. If it does not finish, enter the new passphrase.',
  'rekey-conflict': 'Two devices changed the encryption at once. Sync again to pick up the winner.',
  'foreign-slot': 'The server holds a snapshot that does not belong to this profile. Delete it to continue.',
  'invalid-snapshot': 'A snapshot on the server failed validation. Nothing was changed.',
  'invariant': 'The server data breaks a sync rule. Nothing was changed.',
  'needs-confirm': 'This sync would delete many bookmarks. Nothing is deleted until you decide under Review deletions.',
  'roots-changed': 'The browser\'s bookmark folders changed. Check Bookmark set.',
  'no-access': 'The extension is not allowed to reach the endpoint. Allow access again.',
  'backoff': 'The server is busy, rate-limited or full. You do not need to do anything.',
};

/** Replaces the `backoff` text before the first sync, when nothing is retried by itself. */
const FIRST_SYNC_BACKOFF = 'The server could not be reached, or is busy, rate-limited or full. The first sync did not finish and is not retried by itself. Start it again.';

/** Stops that a passphrase resolves: the profile on the server is encrypted. */
export const PASSPHRASE_STOPS = new Set(['needs-passphrase', 'wrong-passphrase', 'pending-rekey']);

/**
 * Text for a run that did not stop.
 * @type {Record<string, string>}
 */
export const RESULT_TEXT = {
  idle: 'Up to date.',
  pulled: 'Up to date. Changes from other devices were applied.',
  pushed: 'Up to date. Changes from this device were sent.',
};

/** Stops that wait for the user or the server, with nothing broken. */
const WARNING_STOPS = new Set(['replaced', 'needs-passphrase', 'wrong-passphrase', 'pending-rekey', 'rekey-conflict', 'needs-confirm', 'backoff']);

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  check: 'M5 8.2l2 2 4-4.4',
  alert: 'M8 4.8v4M8 11v.1',
  pause: 'M6.5 5.5v5M9.5 5.5v5',
  info: 'M8 7.2v4M8 5v.1',
};

/**
 * The extension API of the current browser.
 * @returns {typeof chrome}
 */
export function extApi() {
  return globalThis.browser ?? globalThis.chrome;
}

/**
 * Sends a message to the background and unwraps the reply.
 * @param {typeof chrome} api
 * @param {UiMessage} message
 * @returns {Promise<unknown>} The reply.
 */
export async function send(api, message) {
  const reply = await api.runtime.sendMessage(message);
  if (reply === undefined || reply === null) throw new Error('The background did not answer. Reload the extension.');
  if (typeof reply === 'object' && typeof reply.error === 'string') throw new Error(reply.error);
  return reply;
}

/**
 * Error text of any thrown value.
 * @param {unknown} error
 * @returns {string}
 */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * How a stopped run is introduced: a pause ends by itself or with the user's
 * decision, a stop needs something fixed.
 * @param {string} [stop]
 * @param {boolean} [started] False before the first sync, which is never retried by itself.
 * @returns {string}
 */
export function stopLead(stop, started = true) {
  return (stop === 'backoff' && started) || stop === 'needs-confirm' ? 'Sync paused' : 'Sync stopped';
}

/**
 * What a stop reason means for the user.
 * @param {string} stop
 * @param {boolean} [started] False before the first sync.
 * @returns {string}
 */
export function stopText(stop, started = true) {
  if (stop === 'backoff' && !started) return FIRST_SYNC_BACKOFF;
  return STOP_TEXT[/** @type {StopReason} */ (stop)] ?? stop;
}

/**
 * True while the first sync is still to be chosen, also after a failed attempt:
 * "Sync now" would then create a plain-text profile. A passphrase stop means
 * that the server already holds an encrypted one.
 * @param {StatusReply} s
 * @returns {boolean}
 */
export function choosesFirstSync(s) {
  const stop = s.last?.status === 'stopped' ? s.last.stop : undefined;
  return s.configured && !s.started && !(stop && PASSPHRASE_STOPS.has(stop));
}

/**
 * Tone of a stopped run. A stop without a reason is retried by itself.
 * @param {string} [stop]
 * @returns {Tone}
 */
export function stopTone(stop) {
  return !stop || WARNING_STOPS.has(stop) ? 'warning' : 'error';
}

/**
 * Hour and minute of an epoch-ms timestamp.
 * @param {number} ms
 * @returns {string}
 */
export function clockText(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/**
 * True while automatic syncs wait after errors. Before the first sync there are none.
 * @param {StatusReply} s
 * @returns {boolean}
 */
export function inBackoff(s) {
  return s.started && !!s.backoffUntil && s.backoffUntil > Date.now();
}

/**
 * A number of items in words.
 * @param {number} n
 * @returns {string}
 */
export function itemsText(n) {
  return `${n} item${n === 1 ? '' : 's'}`;
}

/**
 * Number of bookmarks, folders and separators in held removals, per side.
 * @param {RemovalSummary[]} summary
 * @returns {{local: number, remote: number, total: number}}
 */
export function countRemovals(summary) {
  const sum = (/** @type {string} */ side) => summary.filter((r) => r.side === side).reduce((n, r) => n + r.count, 0);
  const [local, remote] = [sum('local'), sum('remote')];
  return { local, remote, total: local + remote };
}

/**
 * An icon in the text colour, hidden from assistive technology: the text beside it carries the meaning.
 * @param {Document} doc
 * @param {keyof typeof ICON_PATHS} name
 * @returns {SVGElement}
 */
export function icon(doc, name) {
  const make = (/** @type {string} */ tag, /** @type {Record<string, string>} */ attrs) => {
    const el = doc.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  };
  const svg = make('svg', {
    'class': 'icon', 'viewBox': '0 0 16 16', 'aria-hidden': 'true', 'fill': 'none',
    'stroke': 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  });
  svg.append(make('circle', { cx: '8', cy: '8', r: '6.5' }), make('path', { d: ICON_PATHS[name] }));
  return /** @type {SVGElement} */ (svg);
}

/**
 * The icon for a tone.
 * @param {Tone} tone
 * @param {boolean} [paused]
 * @returns {keyof typeof ICON_PATHS}
 */
export function toneIcon(tone, paused = false) {
  if (paused) return 'pause';
  return tone === 'ok' ? 'check' : tone === 'neutral' ? 'info' : 'alert';
}

/**
 * Element builder bound to a document. Props: `text` sets textContent,
 * `on<event>` adds a listener, `value`/`checked`/`disabled`/`hidden` set
 * properties, anything else is an attribute (`true` gives an empty one).
 * @param {Document} doc
 * @returns {(tag: string, props?: Record<string, unknown> | null, ...children: Array<Node | string | null | undefined | false>) => HTMLElement & HTMLInputElement}
 */
export function builder(doc) {
  return (tag, props, ...children) => {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'text') el.textContent = String(value);
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (['value', 'checked', 'disabled', 'hidden'].includes(key)) el[key] = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  };
}

/**
 * The page's title row.
 * @param {ReturnType<typeof builder>} h
 * @param {string} size Icon size in pixels.
 * @returns {HTMLElement}
 */
export function pageHeader(h, size) {
  return h('header', { class: 'page-header' },
    h('img', { src: '../icons/icon-48.png', alt: '', width: size, height: size }),
    h('h1', { text: 'bookmark-sync' }));
}

/**
 * True when an element can take the focus.
 * @param {HTMLElement | null | undefined} el
 * @returns {boolean}
 */
function focusable(el) {
  return !!el && el.isConnected && !(/** @type {HTMLButtonElement} */ (el).disabled) && el.checkVisibility();
}

/**
 * Gives the focus back after a run: disabling or redrawing the control that
 * started it drops the focus to the body. A focus the user moved stays.
 * @param {HTMLElement | null} origin What had the focus when the run started.
 * @param {HTMLElement} [fallback] Used when `origin` is gone, hidden or disabled.
 */
export function restoreFocus(origin, fallback) {
  // Some browsers do not focus a button on a mouse click; then nothing was lost.
  if (!origin || origin === origin.ownerDocument.body) return;
  const doc = origin.ownerDocument;
  const now = doc.activeElement;
  if (now && now !== doc.body && now !== origin) return;
  if (focusable(origin)) origin.focus({ preventScroll: true });
  else fallback?.focus();
}

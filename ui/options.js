/**
 * Options page: endpoint and token (requests the endpoint origin through
 * `permissions.request`), prefix with validation and the ACL commands for it,
 * passphrase, device name, device list, root-set pick, poll interval, status,
 * conflict log, backup download, replace actions and the confirm screen.
 * Talks to the background with `UiMessage` (see `src/ext/background.js`).
 *
 * Replies this page expects from the background, beyond `StatusReply`:
 * - any message may answer `{error: string}` on failure;
 * - `list-devices` answers {@link DevicesReply};
 * - `backup` and `first-sync-backup` answer {@link BackupReply};
 * - the run messages answer a `RunResult`; a stopped one is reported as an error;
 * - `set-passphrase` adds `encrypted` to its `RunResult`;
 * - other success payloads are ignored; the page re-reads `status`.
 * @module ui/options
 */

import { validatePrefix } from '../src/core/keys.js';
import { ALLOWED_COMMANDS } from '../src/core/protocol.js';
import { loadSettings, saveSettings } from '../src/ext/store.js';
import {
  PASSPHRASE_STOPS, RESULT_TEXT, builder, choosesFirstSync, clockText, countRemovals, errorText, extApi, icon, inBackoff, itemsText,
  pageHeader, restoreFocus, send, stopLead, stopText, stopTone, toneIcon,
} from './shared.js';

/** @import { StatusReply, PassphraseReply } from '../src/ext/background.js' */
/** @import { RunResult } from '../src/core/session.js' */
/** @import { StopReason } from '../src/core/protocol.js' */
/** @import { DeviceEntry } from '../src/core/codec.js' */
/** @import { Conflict } from '../src/core/merge3.js' */
/** @import { RemovalSummary } from '../src/core/guard.js' */
/** @import { Settings } from '../src/ext/store.js' */
/** @import { Tone } from './shared.js' */

/**
 * Reply to `list-devices`: the registry as a plain object (a `Map` does not
 * survive `runtime.sendMessage`), and this device's id.
 * @typedef {object} DevicesReply
 * @property {string | null} self
 * @property {Record<string, DeviceEntry>} devices
 */

/**
 * Reply to `backup` (the bookmarks now) and `first-sync-backup` (the copy kept from
 * before the first sync or the last replace): the full `getTree()` JSON.
 * @typedef {object} BackupReply
 * @property {string} json
 */

const DEFAULT_ACL_USER = 'bookmark-sync';
const HOME_URL = 'https://github.com/tiennm99/bookmark-sync';
const SETUP_DOC_URL = `${HOME_URL}/blob/main/docs/setup.md`;
const ACCESS_DOC_URL = `${HOME_URL}/blob/main/docs/access-control.md`;
const KNOWN_ISSUES_URL = `${HOME_URL}/blob/main/docs/known-issues.md`;
const POLL_MIN = 1;
const POLL_MAX = 15;

/** @type {Record<'empty' | 'too-long' | 'bad-char', string>} */
const PREFIX_ERRORS = {
  'empty': 'Enter a prefix.',
  'too-long': 'The prefix can be at most 64 characters.',
  'bad-char': 'Use only letters, digits and : _ - . / { } (no spaces or * ? [ ] |).',
};

const PREFIX_WARNING =
  'The prefix does not end with ":". It still works, but other tools expect that separator.';

const FIELD_NAMES = { n: 'Title', u: 'URL', parent: 'Folder' };
const BROWSER_NAMES = { chrome: 'Chrome', firefox: 'Firefox' };

/**
 * The `ACL GENTOKEN` / `ACL SETUSER` / `ACL RESTTOKEN` commands for a prefix,
 * as the options page prints them.
 * @param {string} prefix A valid prefix; throws a `TypeError` otherwise, so no glob reaches the key pattern.
 * @param {string} [user] ACL user name, default `bookmark-sync`.
 * @returns {string[]}
 */
export function aclCommands(prefix, user = DEFAULT_ACL_USER) {
  if (!validatePrefix(prefix).ok) throw new TypeError(`invalid prefix: ${JSON.stringify(prefix)}`);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(user)) throw new TypeError(`invalid ACL user: ${JSON.stringify(user)}`);
  const allow = ALLOWED_COMMANDS.map((c) => `+${c}`).join(' ');
  return [
    `ACL GENTOKEN ${user}`,
    `ACL SETUSER ${user} on ><token> ~${prefix}* -@all ${allow}`,
    `ACL RESTTOKEN ${user} <token>`,
  ];
}

/**
 * Checks the endpoint: an https URL without credentials.
 * @param {string} endpoint
 * @returns {string | null} Error text, or null when valid.
 */
function endpointError(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return 'Enter the full REST URL, such as https://<name>.upstash.io.';
  }
  if (url.protocol !== 'https:') return 'The endpoint must use https.';
  if (url.username || url.password) return 'Put the token in the token field, not in the URL.';
  return null;
}

/**
 * Date and time of an epoch-ms timestamp.
 * @param {number} ms
 * @returns {string}
 */
function timeText(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * The filled buttons for a status: the next step, and the submit button of the
 * section it leads to. Every other button is outlined.
 * @param {StatusReply | null} s
 * @param {boolean} retry The connection was saved after a first sync failed, so the next step is to start it again.
 * @returns {string[]}
 */
function primaryFor(s, retry) {
  if (!s) return [];
  if (!s.configured) return ['save'];
  if (retry && !s.started) return ['passphrase', 'unlock'];
  const stop = s.last?.status === 'stopped' ? s.last.stop : undefined;
  if (stop && PASSPHRASE_STOPS.has(stop)) return ['passphrase', 'unlock'];
  switch (stop) {
    case 'auth': return ['token', 'save'];
    case 'noperm': return ['commands'];
    case 'flushed': return ['endpoint'];
    case 'replaced': return ['merge'];
    case 'no-access': return ['access'];
    case 'rekey-conflict': return ['sync'];
    case 'backoff':
    case undefined: break;
    default: return [];
  }
  if (!s.started) return ['passphrase', 'unlock'];
  return stop || inBackoff(s) || s.needsConfirm?.length ? [] : ['sync'];
}

/**
 * Renders the page into `root`.
 * @param {HTMLElement} root
 * @returns {Promise<void>}
 */
export async function renderOptions(root) {
  const api = extApi();
  const storage = api.storage.local;
  const doc = root.ownerDocument;
  const h = builder(doc);
  let uid = 0;
  const id = (/** @type {string} */ name) => `${name}-${++uid}`;

  /** @type {Settings} */
  let settings = await loadSettings(storage);
  /** @type {StatusReply | null} */
  let status = null;
  /** @type {string | null} Why the device list could not be read. */
  let deviceError = null;
  let busy = false;
  /** The connection was saved after a failed first sync, and nothing has run since. */
  let retryFirstSync = false;
  /** @type {HTMLElement | null} What started the last action. */
  let lastOrigin = null;

  const focused = () => /** @type {HTMLElement | null} */ (doc.activeElement);
  // A heading takes the focus when the control that had it is gone.
  const heading = (/** @type {string} */ headingId, /** @type {string} */ text) => h('h2', { id: headingId, tabindex: '-1', text });
  const link = (/** @type {string} */ href, /** @type {string} */ text) =>
    h('a', { href, target: '_blank', rel: 'noopener noreferrer', text });
  const sectionLink = (/** @type {string} */ headingId, /** @type {string} */ text) => h('a', { href: `#${headingId}`, text });
  const actionRow = (/** @type {HTMLElement[]} */ ...controls) => h('div', { class: 'actions' }, ...controls);

  /**
   * What an action does, then the control that runs it.
   * @param {string | null} title
   * @param {string | string[]} text One paragraph per string.
   * @param {HTMLElement | null} [control]
   * @returns {HTMLElement}
   */
  const choice = (title, text, control) => h('div', { class: 'choice' },
    h('div', { class: 'choice-text' },
      title ? h('strong', { text: title }) : null,
      ...[text].flat().map((t) => h('p', { text: t }))),
    control);

  // --- Messages ---------------------------------------------------------------
  const progress = h('p', { class: 'progress', role: 'status' });
  const notice = h('p', { class: 'notice', role: 'status' });
  const alertBox = h('p', { class: 'error', role: 'alert', hidden: true });
  const messageIcon = h('span', { class: 'message-icon' });
  const dismiss = h('button', {
    type: 'button',
    text: 'Dismiss',
    hidden: true,
    onclick: () => {
      progress.textContent = '';
      setOutcome(notice, '');
      setOutcome(alertBox, '');
      showMessages('empty');
      if (lastOrigin?.isConnected && lastOrigin !== doc.body && lastOrigin.checkVisibility()) lastOrigin.focus();
      else statusHeading.focus();
    },
  });
  const messages = h('div', { 'class': 'messages', 'data-state': 'empty' }, messageIcon,
    h('div', { class: 'message-text' }, progress, notice, alertBox), dismiss);

  /** @param {'empty' | 'busy' | 'done' | 'error'} state */
  function showMessages(state) {
    messages.setAttribute('data-state', state);
    dismiss.hidden = state === 'empty' || state === 'busy';
    messageIcon.replaceChildren(icon(doc, state === 'done' ? 'check' : state === 'error' ? 'alert' : 'info'));
  }

  /**
   * Sets the text of an outcome. It is a child of the live region, so that a
   * superseded text can be hidden without hiding the region itself.
   * @param {HTMLElement} region
   * @param {string} text
   */
  function setOutcome(region, text) {
    region.removeAttribute('data-superseded');
    region.replaceChildren(...(text ? [h('span', { text })] : []));
  }

  /** Hides the last outcome from everyone once a newer message shows; its text stays in place. */
  function supersedeOutcome() {
    for (const region of [notice, alertBox]) {
      region.setAttribute('data-superseded', '');
      region.children[0]?.setAttribute('aria-hidden', 'true');
    }
  }

  /**
   * Shows the outcome of an action. While another action runs, its label stays above.
   * @param {string} text
   * @param {boolean} [isError]
   */
  function tell(text, isError = false) {
    alertBox.hidden = !isError;
    setOutcome(alertBox, isError ? text : '');
    setOutcome(notice, isError ? '' : text);
    if (busy) return;
    progress.textContent = '';
    showMessages(isError ? 'error' : 'done');
  }

  /**
   * Answers a control that only reads. A running action keeps its own message.
   * @param {string} text
   * @param {boolean} [isError]
   */
  function say(text, isError = false) {
    if (busy) return;
    lastOrigin = focused();
    supersedeOutcome();
    progress.textContent = text;
    showMessages(isError ? 'error' : 'done');
  }

  /**
   * Marks a run as started (with its label) or ended (null).
   * @param {string | null} label
   */
  function setBusy(label) {
    busy = label !== null;
    if (label !== null) {
      supersedeOutcome();
      progress.textContent = label;
      showMessages('busy');
    }
    applyBusy();
  }

  /** Disables every control that starts a run while one is running. */
  function applyBusy() {
    statusSection.setAttribute('aria-busy', String(busy));
    for (const el of root.querySelectorAll('[data-run]')) /** @type {HTMLButtonElement} */ (el).disabled = busy;
    syncNow.disabled = busy || status?.configured === false;
  }

  /**
   * Runs an action, reporting its errors, then refreshes the status. A run that
   * stopped is an error too, not a success.
   * @param {string | ((reply: unknown) => string)} done Text shown on success.
   * @param {() => Promise<unknown>} fn
   * @param {string} [busyLabel] Text shown while it runs. Without one, the action only reads and locks nothing.
   * @param {HTMLElement} [home] Takes the focus when the control that started the action is gone.
   * @returns {Promise<void>}
   */
  async function act(done, fn, busyLabel, home = statusHeading) {
    if (busyLabel && busy) return;
    const origin = focused();
    lastOrigin = origin;
    if (busyLabel) {
      setBusy(busyLabel);
      retryFirstSync = false;
    }
    /** @type {() => void} */
    let report;
    try {
      const reply = await fn();
      const run = /** @type {Partial<RunResult> | null} */ (reply && typeof reply === 'object' ? reply : null);
      // Read after the status refresh: what a stop means depends on whether the profile was joined.
      if (run?.status === 'stopped') {
        report = () => tell(`${stopLead(run.stop, status?.started)}: ${run.stop ? stopText(run.stop, status?.started) : run.message ?? 'unknown error'}`, true);
      } else {
        const text = typeof done === 'function' ? done(reply) : done;
        report = () => tell(text);
      }
    } catch (error) {
      report = () => tell(errorText(error), true);
    }
    await refreshStatus();
    if (busyLabel) setBusy(null);
    report();
    restoreFocus(origin, home);
  }

  /**
   * A warning with an explicit second button. It opens with the focus on Cancel.
   * @param {object} options
   * @param {string} options.label Name of the group: the control that opens it.
   * @param {string | (() => string)} options.warning A function is read when the panel opens and again on Yes.
   * @param {string} options.yes
   * @param {boolean} [options.danger]
   * @param {() => void} options.onYes
   * @param {(confirmed: boolean) => void} options.onClose Runs before `onYes`; puts the focus back.
   * @returns {{panel: HTMLElement, open: () => void, close: () => void}}
   */
  function confirmPanel({ label, warning, yes, danger = false, onYes, onClose }) {
    const warningId = id('confirm');
    const read = () => (typeof warning === 'function' ? warning() : warning);
    const text = h('p', { id: warningId, text: read() });
    const cancel = h('button', { 'type': 'button', 'text': 'Cancel', 'aria-describedby': warningId, 'onclick': () => close(false) });
    const accept = h('button', {
      'type': 'button',
      'class': danger ? 'danger solid' : 'primary',
      'text': yes,
      'aria-describedby': warningId,
      'data-run': true,
      'onclick': () => {
        const now = read();
        if (now !== text.textContent) {
          // What was promised no longer holds: ask again.
          text.textContent = now;
          cancel.focus();
          return;
        }
        close(true);
        onYes();
      },
    });
    const panel = h('div', {
      'class': danger ? 'confirm danger' : 'confirm',
      'role': 'group',
      'aria-label': label,
      'hidden': true,
      'onkeydown': (/** @type {KeyboardEvent} */ event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        close(false);
      },
    }, text, actionRow(accept, cancel));

    /** @param {boolean} confirmed */
    function close(confirmed) {
      panel.hidden = true;
      onClose(confirmed);
    }

    return {
      panel,
      open: () => {
        text.textContent = read();
        panel.hidden = false;
        cancel.focus();
      },
      close: () => close(false),
    };
  }

  /**
   * A button that asks for a second, explicit click before running.
   * @param {string} label
   * @param {string | (() => string)} warning
   * @param {string} yes
   * @param {() => void} onYes
   * @param {object} [options]
   * @param {boolean} [options.danger] The action deletes data or weakens the encryption.
   * @param {boolean} [options.primary]
   * @param {string} [options.name] Accessible name, when the label alone is ambiguous.
   * @param {() => boolean} [options.before] Returning false keeps the panel closed; it then moves the focus itself.
   * @returns {HTMLElement}
   */
  function confirmButton(label, warning, yes, onYes, { danger = false, primary = false, name, before } = {}) {
    const trigger = h('button', {
      'type': 'button',
      'class': danger ? 'danger' : primary ? 'primary' : null,
      'text': label,
      'aria-label': name,
      'data-run': true,
      'onclick': () => {
        if (before && !before()) return;
        trigger.hidden = true;
        confirm.open();
      },
    });
    const confirm = confirmPanel({
      label: name ?? label,
      warning,
      yes,
      danger,
      onYes: () => {
        if (!before || before()) onYes();
      },
      onClose: () => {
        trigger.hidden = false;
        trigger.focus();
      },
    });
    return h('span', { class: 'confirm-wrap' }, trigger, confirm.panel);
  }

  // --- Status -----------------------------------------------------------------
  const statusHeading = heading('status-h', 'Status');
  const statusIcon = h('span', { class: 'banner-icon' });
  const statusText = h('p', { 'class': 'status-text', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const banner = h('div', { 'class': 'banner', 'data-tone': 'neutral' }, statusIcon, statusText);
  const statusDetail = h('ul', { class: 'status-detail' });
  const statusActions = h('div', { class: 'status-actions' });
  const syncNow = h('button', {
    'type': 'button',
    'text': 'Sync now',
    'data-run': true,
    'onclick': () => void act('Sync finished.', () => send(api, { type: 'sync-now' }), 'Syncing…'),
  });
  const refreshButton = h('button', {
    type: 'button',
    text: 'Refresh',
    onclick: () => void refreshStatus().then(() => (status ? say('Status updated.') : say('The status could not be read.', true))),
  });
  const syncActions = actionRow(syncNow, refreshButton);
  const statusSection = h('section', { 'aria-labelledby': 'status-h' },
    statusHeading, banner, statusDetail, statusActions, syncActions);

  /**
   * Shows the state in the banner; its first words are set in bold.
   * @param {Tone} tone
   * @param {string} text
   * @param {boolean} [paused]
   */
  function setBanner(tone, text, paused = false) {
    const lead = /^[^.:]+[.:]/.exec(text)?.[0] ?? '';
    banner.setAttribute('data-tone', tone);
    statusIcon.replaceChildren(icon(doc, toneIcon(tone, paused)));
    // An unchanged text is not announced again.
    if (statusText.textContent !== text) statusText.replaceChildren(h('strong', { text: lead }), text.slice(lead.length));
  }

  // --- Mass-delete review -------------------------------------------------------
  const reviewBody = h('div', { class: 'review-body' });
  const reviewSection = h('section', { 'aria-labelledby': 'review-h', 'class': 'review', 'hidden': true },
    heading('review-h', 'Review deletions'), reviewBody);

  /** @returns {HTMLElement} */
  function backupButton() {
    return h('button', { type: 'button', text: 'Download backup', onclick: () => void act('Backup downloaded.', () => downloadBackup('backup')) });
  }

  /** @returns {HTMLElement} */
  function replaceLocalButton() {
    return confirmButton('Replace local with remote',
      'Bookmarks on this device will become the same as the server copy. Changes that are not on the server are removed. The bookmarks here are saved first and take the place of the earlier backup.',
      'Yes, replace local',
      () => void act('Local bookmarks replaced with the server copy.', () => send(api, { type: 'replace-local' }), 'Replacing local bookmarks…'),
      { danger: true });
  }

  /** @returns {HTMLElement} */
  function replaceRemoteButton() {
    return confirmButton('Replace remote with local',
      'The server copy will become the same as this device, and every other device will apply it, including its deletions. The saved backup holds this device\'s bookmarks, not the server\'s.',
      'Yes, replace remote',
      () => void act('Server copy replaced with this device\'s bookmarks.', () => send(api, { type: 'replace-remote' }), 'Replacing the server copy…'),
      { danger: true });
  }

  // --- Connection -----------------------------------------------------------------
  /**
   * A labelled field with a hint/error line.
   * @param {string} label
   * @param {Record<string, unknown>} props Input props.
   * @param {string} [hint]
   * @param {{optional?: boolean, control?: HTMLElement}} [options] `control` is a button beside the input.
   * @returns {{wrap: HTMLElement, input: HTMLInputElement, msg: HTMLElement, line: HTMLElement, hint: string}}
   */
  function field(label, props, hint = '', { optional = false, control } = {}) {
    const inputId = id('field');
    const msgId = id('msg');
    const input = h('input', { 'id': inputId, 'aria-describedby': msgId, ...props });
    const msg = h('p', { id: msgId, class: 'hint', text: hint });
    const line = h('div', { class: 'field-message' }, msg);
    const wrap = h('div', { class: 'field' },
      h('div', { class: 'field-label' },
        h('label', { for: inputId, text: label }), optional ? h('span', { class: 'optional', text: '(optional)' }) : null),
      control ? h('div', { class: 'field-row' }, input, control) : input,
      line);
    return { wrap, input, msg, line, hint };
  }

  /**
   * Shows an error (or the hint) under a field.
   * @param {ReturnType<typeof field>} f
   * @param {string | null} error
   * @param {string} [warning]
   */
  function mark(f, error, warning) {
    if (error) f.input.setAttribute('aria-invalid', 'true');
    else f.input.removeAttribute('aria-invalid');
    const tone = error ? 'error' : warning ? 'warning' : '';
    f.line.setAttribute('class', `field-message ${tone}`.trim());
    f.msg.setAttribute('class', `hint ${tone}`.trim());
    f.msg.textContent = error ?? warning ?? f.hint;
    // The icon stays outside the message, which the input names as its description.
    f.line.replaceChildren(...(tone ? [icon(doc, 'alert')] : []), f.msg);
  }

  const endpoint = field('REST endpoint', { type: 'url', name: 'endpoint', required: true, autocomplete: 'off', spellcheck: 'false', value: settings.endpoint },
    'Upstash REST URL, or your serverless-redis-http URL. The browser asks to allow this site only.');
  const token = field('REST token', { type: 'password', name: 'token', required: true, autocomplete: 'off', spellcheck: 'false', value: settings.token },
    'Use a token for a dedicated ACL user (see Access control), not the database\'s Standard token.');
  const prefix = field('Key prefix', { type: 'text', name: 'prefix', required: true, maxlength: '64', autocomplete: 'off', spellcheck: 'false', value: settings.prefix },
    'Every key this extension writes starts with this. Use sibling prefixes (bookmarks-home:, bookmarks-work:) for separate tokens. The commands under Access control follow it.');
  const deviceName = field('Device name', { type: 'text', name: 'deviceName', maxlength: '64', autocomplete: 'off', value: settings.deviceName },
    'Shown in the device list. It is stored unencrypted, so prefer a neutral name such as "laptop".', { optional: true });
  const poll = field('Check for changes every (minutes)', { type: 'number', name: 'pollMinutes', min: String(POLL_MIN), max: String(POLL_MAX), step: '1', required: true, value: String(settings.pollMinutes) },
    `${POLL_MIN} to ${POLL_MAX} minutes. Shorter intervals use more of the database's command quota.`);

  const aclCode = h('code');
  const aclPre = h('pre', { 'class': 'acl', 'aria-label': 'ACL commands' }, aclCode);
  const aclNote = h('p', { class: 'hint' });
  const copyButton = h('button', { type: 'button', text: 'Copy commands', onclick: () => void copyCommands() });

  /** Validates the prefix field and refreshes the ACL commands for it. */
  function onPrefixInput() {
    const check = validatePrefix(prefix.input.value);
    aclPre.hidden = !check.ok;
    copyButton.hidden = !check.ok;
    if (check.ok) {
      mark(prefix, null, check.warning === 'no-trailing-colon' ? PREFIX_WARNING : undefined);
      aclCode.textContent = aclCommands(prefix.input.value).join('\n');
      aclNote.textContent = '';
    } else {
      mark(prefix, PREFIX_ERRORS[check.reason]);
      aclCode.textContent = '';
      aclNote.textContent = 'Enter a valid prefix to see the commands.';
    }
  }
  prefix.input.addEventListener('input', onPrefixInput);

  /** Copies the ACL commands. The clipboard is called inside the click, before any await. */
  async function copyCommands() {
    lastOrigin = focused();
    try {
      await globalThis.navigator.clipboard.writeText(aclCode.textContent);
      tell('Commands copied.');
    } catch {
      tell('Could not copy. Select the commands and copy them.', true);
    }
  }

  const saveButton = h('button', { 'type': 'submit', 'text': 'Save', 'data-run': true });
  const form = h('form', { 'aria-labelledby': 'conn-h', 'novalidate': true },
    endpoint.wrap, token.wrap, prefix.wrap, deviceName.wrap, poll.wrap, actionRow(saveButton));
  form.addEventListener('submit', onSave);

  /**
   * Validates the form, requests the endpoint's host permission inside the
   * user gesture (before any await), then saves.
   * @param {Event} event
   */
  function onSave(event) {
    event.preventDefault();
    if (busy) return;
    const input = {
      endpoint: endpoint.input.value.trim(),
      token: token.input.value.trim(),
      prefix: prefix.input.value,
      deviceName: deviceName.input.value.trim(),
      pollMinutes: Number(poll.input.value),
    };
    const endpointErr = endpointError(input.endpoint);
    const tokenErr = input.token === '' ? 'Enter the REST token.' : /\s/.test(input.token) ? 'The token cannot contain spaces.' : null;
    const prefixCheck = validatePrefix(input.prefix);
    const pollErr = Number.isInteger(input.pollMinutes) && input.pollMinutes >= POLL_MIN && input.pollMinutes <= POLL_MAX
      ? null : `Enter a whole number from ${POLL_MIN} to ${POLL_MAX}.`;
    mark(endpoint, endpointErr);
    mark(token, tokenErr);
    onPrefixInput();
    mark(poll, pollErr);
    const firstBad = [[endpointErr, endpoint], [tokenErr, token], [prefixCheck.ok ? null : 'x', prefix], [pollErr, poll]]
      .find(([err]) => err);
    if (firstBad) {
      firstBad[1].input.focus();
      lastOrigin = firstBad[1].input;
      tell('Fix the marked fields.', true);
      return;
    }
    const origin = `${new URL(input.endpoint).origin}/*`;
    const granted = api.permissions.request({ origins: [origin] });
    const from = focused();
    lastOrigin = from;
    setBusy('Saving…');
    void finishSave(granted, input, origin).then((saved) => {
      const now = focused();
      const moved = now && now !== doc.body && now !== from;
      // The next step, the choice of a first sync, is under Status.
      if (saved && status?.started === false && !moved) statusHeading.focus();
      else restoreFocus(from, statusHeading);
    });
  }

  /**
   * @param {Promise<boolean>} granted
   * @param {Pick<Settings, 'endpoint' | 'token' | 'prefix' | 'deviceName' | 'pollMinutes'>} input
   * @param {string} origin
   * @returns {Promise<boolean>} True when the settings were saved.
   */
  async function finishSave(granted, input, origin) {
    let saved = false;
    let text = '';
    try {
      if (!(await granted)) {
        setBusy(null);
        tell(`Access to ${origin.slice(0, -2)} was not allowed, so nothing was saved.`, true);
        return false;
      }
      // Re-read: the background may have changed other fields (rootSet) since render.
      const old = await loadSettings(storage);
      const next = { ...old, ...input };
      await saveSettings(storage, next);
      settings = next;
      if (old.endpoint && endpointError(old.endpoint) === null) {
        const oldOrigin = `${new URL(old.endpoint).origin}/*`;
        if (oldOrigin !== origin) await api.permissions.remove({ origins: [oldOrigin] }).catch(() => false);
      }
      await send(api, { type: 'settings-changed' });
      saved = true;
      retryFirstSync = true;
    } catch (error) {
      text = errorText(error);
    }
    // The device list needs the network, so the page does not wait for it.
    void refreshDevices();
    await refreshStatus();
    // The failed result stays when only the token changed, so say how to go on from it.
    const retry = status?.started === false && status.last?.status === 'stopped';
    setBusy(null);
    if (saved) tell(retry ? 'Saved. Enter the passphrase and press Unlock to try again.' : 'Saved.');
    else tell(text, true);
    return saved;
  }

  const connectionSection = h('section', { 'aria-labelledby': 'conn-h' }, heading('conn-h', 'Connection'), form);

  // --- Access control -----------------------------------------------------------
  const aclSummary = h('summary', { text: 'Commands for your prefix' });
  const aclBox = /** @type {HTMLDetailsElement} */ (/** @type {unknown} */ (h('details', { class: 'acl-box' },
    aclSummary,
    h('ol', null,
      h('li', { text: 'Open the database\'s CLI in the Upstash console. For your own server, see the guide.' }),
      h('li', { text: 'Run the commands one at a time. In the second and third, replace <token> with the output of the first.' }),
      h('li', { text: 'Paste the result of the last command into REST token under Connection.' })),
    aclPre,
    actionRow(copyButton))));
  /** @type {boolean | undefined} */
  let aclWanted;

  /**
   * Opens or closes the commands when the need for them changes; otherwise the user's own choice stays.
   * @param {boolean} wanted
   */
  function showCommands(wanted) {
    if (wanted === aclWanted) return;
    aclWanted = wanted;
    aclBox.open = wanted;
  }

  const accessSection = h('section', { 'aria-labelledby': 'acl-h' },
    heading('acl-h', 'Access control'),
    h('p', { text: 'Give the extension its own Redis user, limited to your prefix and to the commands it sends.' }),
    aclBox,
    aclNote,
    h('p', null, link(ACCESS_DOC_URL, 'Access control guide')));

  // --- Encryption -----------------------------------------------------------------
  const showPassphrase = h('button', {
    'type': 'button',
    'text': 'Show passphrase',
    'aria-pressed': 'false',
    'onclick': () => revealPassphrase(passphrase.input.getAttribute('type') === 'password'),
  });
  const passphrase = field('Passphrase', { type: 'password', name: 'passphrase', autocomplete: 'new-password', spellcheck: 'false' },
    'Never stored or sent to the server. Write it down: nobody can recover it.', { control: showPassphrase });

  /** @param {boolean} shown */
  function revealPassphrase(shown) {
    passphrase.input.setAttribute('type', shown ? 'text' : 'password');
    showPassphrase.setAttribute('aria-pressed', String(shown));
  }

  /** Empties the passphrase field and hides what is typed next. */
  function clearPassphrase() {
    passphrase.input.value = '';
    revealPassphrase(false);
  }

  /**
   * True when a passphrase is entered; otherwise marks the field and goes to it.
   * @param {string} error
   * @returns {boolean}
   */
  function requirePassphrase(error) {
    if (passphrase.input.value !== '') {
      mark(passphrase, null);
      return true;
    }
    mark(passphrase, error);
    passphrase.input.focus();
    return false;
  }

  /**
   * Reads and clears the passphrase field.
   * @returns {string | null}
   */
  function takePassphrase() {
    if (!requirePassphrase('Enter the passphrase.')) return null;
    const value = passphrase.input.value;
    clearPassphrase();
    return value;
  }

  /**
   * Success text after an epoch change, noting the old copies left on the server.
   * @param {string} text
   * @returns {string}
   */
  const encryptionChanged = (text) => `${text} The older copies stay on the server until you delete them under Status.`;

  const encryptionState = h('p', { class: 'encryption-state' });
  const unlockButton = h('button', {
    'type': 'button',
    'text': 'Unlock',
    'data-run': true,
    'onclick': () => {
      const value = takePassphrase();
      if (value !== null) {
        void act((reply) => (/** @type {PassphraseReply} */ (reply).encrypted
          ? 'Passphrase set.'
          : 'This profile is not encrypted, so the passphrase was not used. Use "Encrypt with this passphrase" to turn encryption on.'),
        () => send(api, { type: 'set-passphrase', passphrase: value }), 'Checking the passphrase…');
      }
    },
  });
  const encryptionOff = choice(null, 'Stores your bookmarks in plain text from now on.',
    confirmButton('Turn encryption off',
      'Bookmarks will be stored on the server in plain text from now on.',
      'Yes, turn it off',
      () => void act(encryptionChanged('Encryption turned off.'),
        () => send(api, { type: 'epoch-change', enc: 'none', allowWeaken: true }), 'Turning encryption off…'),
      { danger: true }));
  const encryptionChange = h('div', { class: 'group' },
    h('h3', { text: 'Change encryption' }),
    choice(null, 'Turns encryption on, or changes the passphrase. Other devices stop until they get the new one.',
      confirmButton('Encrypt with this passphrase',
        'This turns encryption on, or changes the passphrase. Every other device will stop until it gets the new passphrase.',
        'Yes, encrypt',
        () => {
          const value = takePassphrase();
          if (value !== null) {
            void act(encryptionChanged('Encryption updated.'),
              () => send(api, { type: 'epoch-change', enc: 'aes-gcm', passphrase: value }), 'Encrypting…');
          }
        },
        { before: () => requirePassphrase('Enter the passphrase.') })),
    encryptionOff);
  const encryptionSection = h('section', { 'aria-labelledby': 'enc-h' },
    heading('enc-h', 'Encryption'),
    encryptionState, passphrase.wrap, actionRow(unlockButton), encryptionChange);

  // --- Bookmark set (Chrome 134+) ---------------------------------------------------
  const rootSetName = id('rootset');
  /** @type {HTMLInputElement[]} */
  const rootRadios = [];
  /** @type {'local' | 'account'} */
  let wantedRootSet = 'local';

  /** Shows the bookmark set that is stored. */
  function drawRootSet() {
    for (const radio of rootRadios) radio.checked = radio.value === (settings.rootSet ?? 'local');
  }

  /** Applies the chosen bookmark set. */
  function pickRootSet() {
    void act('Bookmark set changed.', async () => {
      try {
        return await send(api, { type: 'pick-roots', rootSet: wantedRootSet });
      } finally {
        settings = await loadSettings(storage);
        drawRootSet();
      }
    }, 'Switching the bookmark set…');
  }

  const rootConfirm = confirmPanel({
    label: 'Switch the bookmark set',
    warning: 'This device will sync the other set of bookmarks right away. Download a backup first.',
    yes: 'Yes, switch',
    onYes: pickRootSet,
    onClose: (confirmed) => {
      if (!confirmed) drawRootSet();
      rootRadios.find((radio) => radio.checked)?.focus();
    },
  });

  /** @param {'local' | 'account'} value */
  function onRootSet(value) {
    wantedRootSet = value;
    if (value === (settings.rootSet ?? 'local')) rootConfirm.close();
    else if (status?.started === false) pickRootSet();
    else rootConfirm.open();
  }

  /**
   * @param {'local' | 'account'} value
   * @param {string} label
   * @returns {HTMLElement}
   */
  const rootRadio = (value, label) => {
    const radioId = id('radio');
    const radio = h('input', { 'type': 'radio', 'id': radioId, 'name': rootSetName, value, 'data-run': true, 'onchange': () => onRootSet(value) });
    rootRadios.push(radio);
    return h('div', { class: 'radio' }, radio, h('label', { for: radioId, text: label }));
  };
  // Only Firefox has getBrowserInfo, and it has a single set of bookmarks.
  const singleRootSet = typeof (/** @type {{getBrowserInfo?: unknown}} */ (api.runtime).getBrowserInfo) === 'function';
  const rootSection = h('section', { 'aria-labelledby': 'roots-h' },
    heading('roots-h', 'Bookmark set'),
    h('fieldset', { hidden: singleRootSet },
      h('legend', { text: 'Which bookmarks to sync when Chrome shows both sets (Chrome 134 and later)' }),
      rootRadio('local', 'Bookmarks on this device (default; does not fight Chrome Sync)'),
      rootRadio('account', 'Bookmarks in your Google account'),
      rootConfirm.panel),
    h('p', { class: 'hint', text: 'Do not let Chrome Sync or Firefox Sync sync the same folders this extension syncs.' }));
  drawRootSet();

  // --- Devices ------------------------------------------------------------------
  const devicesHeading = heading('dev-h', 'Devices');
  const deviceList = h('ul', { class: 'devices' });
  const devicesSection = h('section', { 'aria-labelledby': 'dev-h' },
    devicesHeading,
    deviceList,
    actionRow(h('button', {
      type: 'button',
      text: 'Refresh devices',
      onclick: () => void refreshDevices().then(() => (deviceError === null
        ? say('Device list updated.') : say(`Could not load devices: ${deviceError}`, true))),
    })));
  /** What the device list shows now, so that an unchanged list keeps an open confirmation. */
  let devicesShown = '';

  /**
   * Shows the device list, unless it is already there.
   * @param {string} key
   * @param {() => HTMLElement[]} items
   */
  function drawDevices(key, items) {
    if (key === devicesShown) return;
    devicesShown = key;
    deviceList.replaceChildren(...items());
    applyBusy();
  }

  /**
   * @param {string} deviceId
   * @param {DeviceEntry} entry
   * @param {boolean} self
   * @returns {HTMLElement}
   */
  function deviceRow(deviceId, entry, self) {
    const last = entry.lastCommit ? `Last change sent ${timeText(entry.lastCommit.ts)}.` : 'No changes sent yet.';
    return h('li', { class: 'device' },
      h('div', { class: 'device-text' },
        h('p', null,
          h('strong', { class: 'device-name', text: entry.name || '(unnamed)' }),
          ...(self ? [' ', h('span', { class: 'tag', text: 'This device' })] : [])),
        h('p', { class: 'hint', text: `${BROWSER_NAMES[entry.kind] ?? entry.kind}. ${last}` })),
      self ? null : confirmButton('Forget',
        `${entry.name ? `"${entry.name}"` : 'This unnamed device'} will be removed from the list. This does not block the device: it keeps its token and is added again when it next sends a change. To block it, replace the REST token.`,
        'Yes, forget it',
        () => void act('Device forgotten.', async () => {
          await send(api, { type: 'forget-device', deviceId });
          await refreshDevices();
        }, 'Removing the device…', devicesHeading),
        { danger: true, name: `Forget ${entry.name || 'unnamed device'}` }));
  }

  /** Re-reads the device registry. */
  async function refreshDevices() {
    /** @type {string | null} */
    let failure = null;
    if (!settings.endpoint) {
      drawDevices('unconfigured', () => [h('li', { text: 'Not connected yet.' })]);
    } else {
      try {
        const reply = /** @type {DevicesReply} */ (await send(api, { type: 'list-devices' }));
        const entries = Object.entries(reply.devices ?? {});
        if (entries.length === 0) drawDevices('empty', () => [h('li', { text: 'No devices registered yet.' })]);
        else drawDevices(JSON.stringify(reply), () => entries.map(([deviceId, entry]) => deviceRow(deviceId, entry, deviceId === reply.self)));
      } catch (error) {
        const text = errorText(error);
        failure = text;
        drawDevices(`error: ${text}`, () => [h('li', { class: 'error', text: `Could not load devices: ${text}` })]);
      }
    }
    deviceError = failure;
    // Only the details: redrawing the rest would close an open confirmation.
    if (status) drawDetails(status);
  }

  // --- Conflict log -----------------------------------------------------------------
  // The narrow layout changes how the table is displayed, which drops its built-in roles.
  const conflictColumns = ['Field', 'Before', 'Kept', 'Lost (this device)'];
  const conflictBody = h('tbody', { role: 'rowgroup' });
  const conflictEmpty = h('p', { class: 'muted', text: 'No conflicts.' });
  const conflictTable = h('table', { role: 'table', hidden: true },
    h('caption', { text: 'Edits made on two devices at once. The server\'s value was kept.' }),
    h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' },
      ...conflictColumns.map((text) => h('th', { scope: 'col', role: 'columnheader', text })))),
    conflictBody);
  const conflictSection = h('section', { 'aria-labelledby': 'conf-h' },
    heading('conf-h', 'Conflict log'), conflictEmpty, conflictTable);

  // --- Backup and replace -------------------------------------------------------------
  const backupSection = h('section', { 'aria-labelledby': 'backup-h' },
    heading('backup-h', 'Backup and replace'),
    h('h3', { text: 'Backup' }),
    choice(null, 'Your bookmarks as they are now.', backupButton()),
    choice(null, 'The copy saved before the first sync or the last replace.',
      h('button', {
        type: 'button',
        text: 'Download the earlier backup',
        onclick: () => void act('Earlier backup downloaded.', () => downloadBackup('first-sync-backup')),
      })),
    h('div', { class: 'group' },
      h('h3', { text: 'Replace' }),
      choice(null, 'Server to this device: bookmarks here become the server copy.', replaceLocalButton()),
      choice(null, 'This device to the server: every other device will then match this one.', replaceRemoteButton())));

  /**
   * Asks the background for a backup and saves it as a JSON file.
   * @param {'backup' | 'first-sync-backup'} type
   * @returns {Promise<void>}
   */
  async function downloadBackup(type) {
    const reply = /** @type {BackupReply} */ (await send(api, { type }));
    if (typeof reply.json !== 'string') throw new Error('The backup reply was empty.');
    const url = URL.createObjectURL(new Blob([reply.json], { type: 'application/json' }));
    const day = new Date().toISOString().slice(0, 10);
    const name = type === 'backup' ? 'backup' : 'earlier-backup';
    const file = h('a', { href: url, download: `bookmark-sync-${name}-${day}.json`, hidden: true });
    root.append(file);
    file.click();
    file.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // --- Help -------------------------------------------------------------------------
  const { version } = api.runtime.getManifest();
  const reportUrl = `${HOME_URL}/issues/new?${new URLSearchParams({
    template: 'bug_report.yml', version, browser: globalThis.navigator?.userAgent ?? '',
  })}`;
  const helpSection = h('section', { 'aria-labelledby': 'help-h' },
    heading('help-h', 'Help'),
    h('p', null, `Version ${version}. `, link(HOME_URL, 'Homepage and guide on GitHub')),
    h('p', { text: 'If something does not work:' }),
    h('ol', null,
      h('li', null, 'Look for it in the ', link(KNOWN_ISSUES_URL, 'known issues'), ' and the ', link(`${HOME_URL}/issues`, 'reported issues'), '.'),
      h('li', null, 'If it is not there, ', link(reportUrl, 'report a problem'),
        '. You need a GitHub account. The form opens with your extension and browser version filled in; no issue is created until you submit it.'),
      h('li', { text: 'Say what you did, what happened, and what Status shows.' })),
    h('p', { class: 'warning', text: 'Issues are public. Never include your REST token, REST URL, passphrase or a backup file, which holds all your bookmarks.' }));

  const nav = h('nav', { 'aria-label': 'Sections' }, h('ul', null, ...[
    ['enc-h', 'Encryption'], ['dev-h', 'Devices'], ['backup-h', 'Backup and replace'], ['conf-h', 'Conflict log'],
    ['acl-h', 'Access control'], ['conn-h', 'Connection'], ['roots-h', 'Bookmark set'], ['help-h', 'Help'],
  ].map(([target, text]) => h('li', null, sectionLink(target, text)))));

  // --- Status refresh -----------------------------------------------------------------
  /** What the status-dependent parts show now, so that an unchanged status keeps an open confirmation. */
  let statusShown = '';

  /** Re-reads the status and redraws the parts that depend on it. */
  async function refreshStatus() {
    try {
      status = /** @type {StatusReply} */ (await send(api, { type: 'status' }));
    } catch (error) {
      status = null;
      statusShown = '';
      setBanner('error', `Could not read the status: ${errorText(error)}`);
      statusDetail.replaceChildren();
      statusActions.replaceChildren();
      drawEncryption(null);
      showSections(true);
      fillButtons([]);
      applyBusy();
      return;
    }
    drawAll(status);
  }

  /** @param {StatusReply} s */
  function drawAll(s) {
    const key = JSON.stringify([s, inBackoff(s), retryFirstSync]);
    if (key === statusShown) return;
    statusShown = key;
    drawStatus(s);
    drawReview(s.needsConfirm ?? []);
    drawConflicts(s.conflicts ?? []);
    drawEncryption(s);
    showSections(s.configured);
    showCommands(!s.configured || (s.last?.status === 'stopped' && s.last.stop === 'noperm'));
    fillButtons(primaryFor(s, retryFirstSync));
    applyBusy();
  }

  /**
   * Shows only what a new user needs until the connection is saved.
   * @param {boolean} configured
   */
  function showSections(configured) {
    for (const part of [nav, encryptionSection, devicesSection, backupSection, conflictSection, rootSection, syncActions]) {
      part.hidden = !configured;
    }
  }

  /** @param {string[]} primary */
  function fillButtons(primary) {
    for (const [name, el] of /** @type {const} */ ([['sync', syncNow], ['save', saveButton], ['unlock', unlockButton]])) {
      if (primary.includes(name)) el.setAttribute('class', 'primary');
      else el.removeAttribute('class');
    }
  }

  /** @param {StatusReply} s */
  function drawStatus(s) {
    const stopped = s.last?.status === 'stopped';
    const stop = stopped ? s.last?.stop : undefined;
    const primary = primaryFor(s, retryFirstSync);
    const actions = [];
    if (!s.configured) {
      setBanner('neutral', 'Not set up yet. Follow these steps.');
      actions.push(h('ol', { class: 'steps' },
        h('li', null, 'Create a Redis database. ', link(SETUP_DOC_URL, 'Setup guide')),
        h('li', null, 'Make a limited token with the commands under ', sectionLink('acl-h', 'Access control'), '.'),
        h('li', null, 'Fill in ', sectionLink('conn-h', 'Connection'), ' and press Save.'),
        h('li', { text: 'Choose how to start the first sync.' })));
    } else if (stop) {
      const lead = stopLead(stop, s.started);
      setBanner(stopTone(stop), `${lead}: ${stopText(stop, s.started)}`, lead === 'Sync paused');
      actions.push(...stopActions(s, stop, primary));
    } else if (!s.started) {
      const choose = 'Nothing syncs until you choose: press Unlock to encrypt, or Sync now for plain text.';
      if (stopped) setBanner('warning', `Sync stopped. The first sync did not finish. ${choose}`);
      else setBanner('neutral', `Waiting for the first sync. ${choose}`);
    } else if (stopped) {
      // A stop without a reason (an aborted apply, a browser error) is retried on the next trigger.
      setBanner('warning', 'Sync stopped. It is retried on the next sync.');
    } else if (s.last) {
      setBanner(inBackoff(s) ? 'warning' : 'ok', RESULT_TEXT[s.last.status] ?? `${s.last.status}.`);
    } else {
      setBanner('neutral', 'Waiting for the first sync.');
    }
    if (choosesFirstSync(s)) {
      actions.push(
        choice('Encrypted (recommended)', 'Enter a passphrase under Encryption, then press Unlock.', passphraseButton(primary)),
        choice('Not encrypted', 'Sync now stores your bookmarks in plain text. Anyone with access to the database can read them.'));
    }
    if (s.staleVersions?.length) {
      const n = s.staleVersions.length;
      actions.push(actionRow(confirmButton(`Delete ${n} old snapshot${n === 1 ? '' : 's'} from the server`,
        'The copies stored under the previous encryption setting will be deleted from the server. The current copy is kept.',
        'Yes, delete them',
        () => void act('Old snapshots deleted.', () => send(api, { type: 'delete-stale' }), 'Deleting snapshots…'),
        { danger: true })));
    }
    drawDetails(s);
    statusActions.replaceChildren(...actions);
  }

  /**
   * The lines under the status banner. They hold no controls.
   * @param {StatusReply} s
   */
  function drawDetails(s) {
    const details = [];
    if (s.configured && s.last?.status === 'stopped' && s.last.message) details.push(s.last.message);
    if (inBackoff(s)) details.push(`Sync tries again at ${clockText(/** @type {number} */ (s.backoffUntil))}.`);
    const n = s.staleVersions?.length ?? 0;
    if (n) details.push(`${n} older cop${n === 1 ? 'y' : 'ies'} from before the encryption change remain on the server.`);
    if (s.configured && !s.started && deviceError !== null) details.push(`The device list could not be read: ${deviceError}`);
    if (s.lastV > 0) details.push(`Synced version: ${s.lastV}`);
    statusDetail.replaceChildren(...details.map((text) => h('li', { text })));
  }

  /**
   * A button that goes to the control that resolves the state.
   * @param {string} text
   * @param {boolean} primary
   * @param {() => void} go
   * @returns {HTMLElement}
   */
  function goButton(text, primary, go) {
    return h('button', { type: 'button', class: primary ? 'primary' : null, text, onclick: go });
  }

  /**
   * @param {string[]} primary
   * @returns {HTMLElement}
   */
  function passphraseButton(primary) {
    return goButton('Enter passphrase', primary.includes('passphrase'), () => passphrase.input.focus());
  }

  /**
   * Extra controls for a stop reason.
   * @param {StatusReply} s
   * @param {StopReason} stop
   * @param {string[]} primary
   * @returns {HTMLElement[]}
   */
  function stopActions(s, stop, primary) {
    switch (stop) {
      case 'auth':
        return [actionRow(goButton('Check the token', primary.includes('token'), () => token.input.focus()))];
      case 'noperm':
        return [
          actionRow(goButton('Show the commands', primary.includes('commands'), () => {
            aclBox.open = true;
            aclSummary.focus();
          })),
          h('p', null, link(ACCESS_DOC_URL, 'How to set up the ACL user')),
        ];
      case 'flushed':
        return [
          actionRow(goButton('Check the connection', primary.includes('endpoint'), () => endpoint.input.focus())),
          ...reseedChoices(s.encrypted === true),
        ];
      case 'replaced':
        return [
          choice(null, 'Combines this device\'s bookmarks with the server\'s. Nothing is deleted.',
            confirmButton('Merge with the new profile',
              'This device joins the new profile as on a first sync: its bookmarks and the server\'s are combined on every device, and nothing is deleted.',
              'Yes, merge',
              () => void act('Merged with the new profile.', () => send(api, { type: 'rejoin' }), 'Merging…'),
              { primary: primary.includes('merge') })),
          h('p', null, 'To keep only one side, use ', sectionLink('backup-h', 'Backup and replace'), '.'),
        ];
      case 'no-access':
        return [actionRow(h('button', {
          'type': 'button',
          'class': primary.includes('access') ? 'primary' : null,
          'text': 'Allow access again',
          'data-run': true,
          'onclick': () => {
            // Requested inside the click, before any await, as the browser requires.
            const origin = `${new URL(settings.endpoint).origin}/*`;
            const granted = api.permissions.request({ origins: [origin] });
            void act('Access allowed. Syncing.', async () => {
              if (!(await granted)) throw new Error(`Access to ${origin.slice(0, -2)} was not allowed.`);
              return send(api, { type: 'sync-now' });
            }, 'Syncing…');
          },
        }))];
      case 'epoch-confirm':
        return [actionRow(confirmButton('Accept the weaker encryption',
          'Another device changed the encryption so that the server copy is protected less, or not at all. Accept it only if you made that change.',
          'Yes, accept it',
          () => void act('Encryption change accepted.', () => send(api, { type: 'confirm-weaken' }), 'Accepting…'),
          { danger: true }))];
      case 'foreign-slot':
        return [actionRow(confirmButton('Delete the foreign snapshot',
          'The snapshot slot that blocks the next version will be deleted from the server.',
          'Yes, delete it',
          () => void act('Foreign snapshot deleted.', () => send(api, { type: 'delete-foreign-slot' }), 'Deleting snapshots…'),
          { danger: true }))];
      case 'needs-passphrase':
      case 'wrong-passphrase':
      case 'pending-rekey':
        return [actionRow(passphraseButton(primary))];
      default:
        return [];
    }
  }

  /**
   * Ways to store this device's bookmarks on a server that lost its data. An
   * encrypted profile is re-seeded encrypted; plain text needs its own button.
   * @param {boolean} encrypted
   * @returns {HTMLElement[]}
   */
  function reseedChoices(encrypted) {
    const reseed = confirmButton('Re-seed the server from this device',
      () => `This device's bookmarks become the server copy and start a new history. ${encrypted || passphrase.input.value !== ''
        ? 'The copy will be encrypted with the passphrase you entered.'
        : 'The copy will be stored in plain text.'}`,
      'Yes, re-seed',
      () => {
        const value = passphrase.input.value;
        mark(passphrase, null);
        clearPassphrase();
        void act('Server re-seeded.', () => send(api, value
          ? { type: 'epoch-change', enc: 'aes-gcm', passphrase: value, reseed: true }
          : { type: 'epoch-change', enc: 'none', reseed: true }), 'Re-seeding…');
      },
      { before: encrypted ? () => requirePassphrase('Enter the passphrase, then press Re-seed again.') : undefined });
    const stores = 'Stores this device\'s bookmarks on the server again.';
    if (!encrypted) return [choice(null, stores, reseed)];
    return [
      choice(null, `${stores} Enter the passphrase under Encryption first.`, reseed),
      choice(null, 'Stores them in plain text instead.', confirmButton('Re-seed without encryption',
        'This profile is encrypted. Re-seeding without encryption stores this device\'s bookmarks on the server in plain text, readable by anyone with the token.',
        'Yes, store them in plain text',
        () => void act('Server re-seeded without encryption.',
          () => send(api, { type: 'epoch-change', enc: 'none', reseed: true, allowWeaken: true }), 'Re-seeding…'),
        { danger: true })),
    ];
  }

  /** @param {StatusReply | null} s */
  function drawEncryption(s) {
    const stop = s?.last?.status === 'stopped' ? s.last.stop : undefined;
    let text = '';
    if (stop && PASSPHRASE_STOPS.has(stop)) {
      text = 'This profile is encrypted. This device needs its passphrase.';
    } else if (s?.started && stop !== 'epoch-confirm') {
      // On epoch-confirm this device and the server disagree, which Status explains.
      text = s.encrypted ? 'Encryption is on.' : 'Encryption is off. Anyone with access to the database can read your bookmarks.';
    } else if (s && !s.started) {
      text = 'Enter a passphrase and press Unlock to start with encryption.';
    }
    encryptionState.textContent = text;
    encryptionState.hidden = text === '';
    // Before joining there is nothing to change; on epoch-confirm a change is refused until the user accepts the other one.
    encryptionChange.hidden = !!s && (!s.started || stop === 'epoch-confirm');
    encryptionOff.hidden = !!s?.started && !s.encrypted && s.last?.status !== 'stopped';
  }

  /** @param {RemovalSummary[]} summary */
  function drawReview(summary) {
    reviewSection.hidden = summary.length === 0;
    if (summary.length === 0) {
      reviewBody.replaceChildren();
      return;
    }
    const { local, remote, total } = countRemovals(summary);
    const sides = [local ? `${local} on this device` : '', remote ? `${remote} from the server` : ''].filter(Boolean);
    const group = (/** @type {'local' | 'remote'} */ side, /** @type {string} */ title) => {
      const rows = summary.filter((r) => r.side === side);
      return rows.length ? [h('h3', { text: title }), h('ul', { class: 'removals' }, ...rows.map(removalRow))] : [];
    };
    const here = `${itemsText(local)} listed under "On this device"`;
    const there = `${itemsText(remote)} listed under "From the server"`;
    const still = (/** @type {number} */ n) => (n === 1 ? 'is still' : 'are still');
    reviewBody.replaceChildren(
      h('p', null, h('strong', { text: `This would delete ${itemsText(total)}: ${sides.join(', ')}.` }), ' Nothing is deleted while you decide.'),
      h('div', { 'class': 'review-list', 'tabindex': '0', 'role': 'region', 'aria-label': 'Bookmarks that would be deleted' },
        ...group('local', `On this device (${local})`), ...group('remote', `From the server (${remote})`)),
      ...(local && remote ? [h('p', { text: 'Neither replace keeps both groups. Download a backup first.' })] : []),
      actionRow(backupButton()),
      choice('Keep the server copy', [
        ...(remote ? [`Brings back the ${there}.`] : []),
        ...(local ? [`The ${here} ${still(local)} deleted here.`] : []),
        'Other changes made here since the last sync are lost.',
      ], replaceLocalButton()),
      choice('Keep this device\'s bookmarks', [
        ...(local ? [`Keeps the ${here}.`] : []),
        ...(remote ? [`The ${there} ${still(remote)} deleted everywhere.`] : []),
        'Other devices will match this one.',
      ], replaceRemoteButton()),
      choice('Delete everything listed', 'Applies to every synced device.',
        confirmButton('Approve these deletions', 'The listed bookmarks will be deleted on every synced device.', 'Yes, delete them',
          () => void act('Deletions approved. Syncing.', () => send(api, { type: 'approve' }), 'Deleting…'),
          { danger: true })));
  }

  /**
   * @param {RemovalSummary} r
   * @returns {HTMLElement}
   */
  function removalRow(r) {
    const kind = r.t === 'f' ? 'Folder' : r.t === 's' ? 'Separator' : 'Bookmark';
    // The count of a folder includes the folder itself.
    const inside = r.t === 'f' && r.count > 1 ? ` and ${itemsText(r.count - 1)} inside` : null;
    return h('li', null,
      h('strong', { text: `${kind}: ` }), h('span', { class: 'title', text: r.n || '(untitled)' }), inside,
      r.u ? h('span', { class: 'url', text: r.u }) : null);
  }

  /** @param {Conflict[]} conflicts */
  function drawConflicts(conflicts) {
    conflictEmpty.hidden = conflicts.length > 0;
    conflictTable.hidden = conflicts.length === 0;
    conflictBody.replaceChildren(...conflicts.map((c) => h('tr', { role: 'row' },
      ...[FIELD_NAMES[c.field] ?? c.field, c.base ?? '(none)', c.remote, c.local]
        .map((text, i) => h('td', { 'role': 'cell', 'data-label': conflictColumns[i], text })))));
  }

  root.replaceChildren(
    pageHeader(h, '24'), nav, messages,
    statusSection, reviewSection, encryptionSection, devicesSection, backupSection, conflictSection,
    accessSection, connectionSection, rootSection, helpSection);
  onPrefixInput();
  // Until the background answers, the saved settings tell a new user from a returning one.
  setBanner('neutral', 'Reading the status…');
  showSections(!!(settings.endpoint && settings.token));
  await Promise.all([refreshStatus(), refreshDevices()]);
}

// Render only on the real options page; importing the module (tests, the
// contract check) has no side effects.
const page = globalThis.document?.querySelector?.('main[data-page="options"]');
if (page && extApi()?.runtime?.id) {
  renderOptions(page).catch((error) => {
    page.textContent = `The options page failed to load: ${errorText(error)}`;
  });
}

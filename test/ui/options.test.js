import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { byId, button, createRoot, findAll, flush, hasButton, isShown, makeEvent, type } from './fake-dom.js';
import { createFakeExt, statusReply } from './fake-ext.js';

// store.js belongs to another module; the page only needs load/save.
const store = vi.hoisted(() => ({ settings: null, saved: [] }));
vi.mock('../../src/ext/store.js', () => ({
  loadSettings: vi.fn(async () => ({ ...store.settings })),
  saveSettings: vi.fn(async (_storage, settings) => {
    store.saved.push(settings);
  }),
}));

const { aclCommands, renderOptions } = await import('../../ui/options.js');
const { ALLOWED_COMMANDS } = await import('../../src/core/protocol.js');

const ACCESS_DOC = 'https://github.com/tiennm99/bookmark-sync/blob/main/docs/access-control.md';
const TOKEN = 'example-token-not-real';

const STOP_REASONS = [
  'prefix-in-use', 'update-needed', 'flushed', 'replaced', 'noperm', 'auth', 'needs-passphrase', 'wrong-passphrase',
  'epoch-confirm', 'bad-kdf', 'pending-rekey', 'rekey-conflict', 'foreign-slot', 'invalid-snapshot', 'invariant',
  'needs-confirm', 'roots-changed', 'no-access', 'backoff',
];

function configured(overrides = {}) {
  return {
    endpoint: 'https://example-db.upstash.io',
    token: TOKEN,
    prefix: 'bookmarks:',
    pollMinutes: 5,
    deviceName: 'laptop',
    rootSet: null,
    commitMode: 'multi-exec',
    ...overrides,
  };
}

const input = (root, name) => {
  const found = findAll(root, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === name);
  expect(found).toHaveLength(1);
  return found[0];
};
const messageOf = (root, el) => byId(root, el.getAttribute('aria-describedby'));
const statusText = (root) => findAll(root, (el) => el.getAttribute('class') === 'status-text')[0].textContent;
const alertText = (root) => findAll(root, (el) => el.getAttribute('role') === 'alert')[0].textContent;
const noticeText = (root) => findAll(root, (el) => el.getAttribute('class') === 'notice')[0].textContent;
const section = (root, headingId) => findAll(root, (el) => el.tagName === 'SECTION' && el.getAttribute('aria-labelledby') === headingId)[0];

const keydown = (key) => ({ ...makeEvent('keydown'), key });
// The confirmation that holds the button `yes`.
const panelOf = (root, yes) => button(root, yes).parentNode.parentNode;
const messageState = (root) => findAll(root, (el) => el.getAttribute('class') === 'messages')[0].getAttribute('data-state');
const regionOf = (root, role) => findAll(root, (el) => el.getAttribute('role') === role)[0];
const progressText = (root) => findAll(root, (el) => el.getAttribute('class') === 'progress')[0].textContent;
const focusOf = (root) => root.ownerDocument.activeElement;

let ext;
async function render(handlers = {}, opts = {}) {
  ext = createFakeExt({
    handlers: { status: statusReply(), 'list-devices': { self: 'dev-a', devices: {} }, ...handlers },
    ...opts,
  });
  vi.stubGlobal('chrome', ext.api);
  const root = createRoot();
  await renderOptions(root);
  return root;
}

async function confirm(root, label, yesLabel) {
  button(root, label).click();
  button(root, yesLabel).click();
  await flush();
}

beforeEach(() => {
  store.settings = configured();
  store.saved = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('aclCommands', () => {
  it('prints the design commands for the default prefix', () => {
    expect(aclCommands('bookmarks:')).toEqual([
      'ACL GENTOKEN bookmark-sync',
      'ACL SETUSER bookmark-sync on ><token> ~bookmarks:* -@all +get +set +del +exists +zscore +zadd +hset +hgetall +hdel +multi +exec +ping',
      'ACL RESTTOKEN bookmark-sync <token>',
    ]);
  });

  it('builds the allowlist from ALLOWED_COMMANDS and fills the prefix and user', () => {
    const [, setuser] = aclCommands('bookmarks-work:', 'bm-work');
    expect(setuser).toContain('~bookmarks-work:* ');
    expect(setuser.startsWith('ACL SETUSER bm-work on ')).toBe(true);
    expect(setuser.match(/\+\w+/g)).toEqual(ALLOWED_COMMANDS.map((c) => `+${c}`));
  });

  it('refuses a prefix or user that could widen the key pattern', () => {
    expect(() => aclCommands('book*')).toThrow(TypeError);
    expect(() => aclCommands('')).toThrow(TypeError);
    expect(() => aclCommands('a b:')).toThrow(TypeError);
    expect(() => aclCommands('bookmarks:', 'x on ~*')).toThrow(TypeError);
  });
});

describe('renderOptions', () => {
  it('renders every section with the saved settings and the ACL for the prefix', async () => {
    const root = await render();
    for (const id of ['status-h', 'review-h', 'conn-h', 'acl-h', 'enc-h', 'roots-h', 'dev-h', 'conf-h', 'backup-h', 'help-h']) {
      expect(byId(root, id).tagName).toBe('H2');
    }
    expect(input(root, 'endpoint').value).toBe('https://example-db.upstash.io');
    expect(input(root, 'token').getAttribute('type')).toBe('password');
    expect(input(root, 'passphrase').getAttribute('type')).toBe('password');
    expect(input(root, 'prefix').value).toBe('bookmarks:');
    expect(input(root, 'pollMinutes').value).toBe('5');
    const acl = findAll(root, (el) => el.tagName === 'CODE')[0];
    expect(acl.textContent).toBe(aclCommands('bookmarks:').join('\n'));
    expect(section(root, 'review-h').hidden).toBe(true);
    expect(statusText(root)).toBe('Up to date.');
    expect(section(root, 'status-h').textContent).toContain('Synced version: 7');
  });

  it('links the homepage and explains how to report a problem', async () => {
    const help = section(await render(), 'help-h');
    const hrefs = findAll(help, (el) => el.tagName === 'A').map((el) => el.getAttribute('href'));
    expect(hrefs[0]).toBe('https://github.com/tiennm99/bookmark-sync');
    expect(help.textContent).toContain('Version 1.2.3');
    expect(help.textContent).toMatch(/Never include your REST token/);
    const report = new URL(hrefs.at(-1));
    expect(report.pathname).toBe('/tiennm99/bookmark-sync/issues/new');
    // The form must exist with the fields that the link fills in, and nothing else goes into the link.
    const { template, ...filled } = Object.fromEntries(report.searchParams);
    const form = readFileSync(new URL(`../../.github/ISSUE_TEMPLATE/${template}`, import.meta.url), 'utf8');
    expect(Object.keys(filled)).toEqual(['version', 'browser']);
    for (const field of Object.keys(filled)) expect(form).toContain(`id: ${field}\n`);
    expect(filled.version).toBe('1.2.3');
  });

  it('labels every input', async () => {
    const root = await render();
    for (const el of findAll(root, (e) => e.tagName === 'INPUT')) {
      const labels = findAll(root, (l) => l.tagName === 'LABEL' && l.getAttribute('for') === el.getAttribute('id'));
      expect(labels, el.getAttribute('name')).toHaveLength(1);
    }
  });

  it('says when the extension is not set up', async () => {
    store.settings = configured({ endpoint: '', token: '' });
    const root = await render({ status: statusReply({ configured: false, last: null, lastV: 0 }) });
    expect(statusText(root)).toContain('Not set up yet');
    expect(section(root, 'dev-h').textContent).toContain('Not connected yet.');
    expect(ext.sentTypes()).not.toContain('list-devices');
  });

  describe('prefix field', () => {
    it.each([
      ['', 'Enter a prefix.'],
      ['x'.repeat(65), 'at most 64'],
      ['book marks:', 'Use only letters'],
      ['bookmarks*', 'Use only letters'],
      ['a|b:', 'Use only letters'],
    ])('rejects %j', async (value, text) => {
      const root = await render();
      const prefix = input(root, 'prefix');
      type(prefix, value);
      expect(prefix.getAttribute('aria-invalid')).toBe('true');
      expect(messageOf(root, prefix).textContent).toContain(text);
      expect(messageOf(root, prefix).getAttribute('class')).toContain('error');
      expect(findAll(root, (el) => el.tagName === 'CODE')[0].textContent).toBe('');
      expect(section(root, 'acl-h').textContent).toContain('Enter a valid prefix');
    });

    it('warns without rejecting when the prefix lacks a trailing colon, and updates the ACL', async () => {
      const root = await render();
      const prefix = input(root, 'prefix');
      type(prefix, 'bookmarks-home');
      expect(prefix.hasAttribute('aria-invalid')).toBe(false);
      expect(messageOf(root, prefix).textContent).toContain('does not end with ":"');
      expect(messageOf(root, prefix).getAttribute('class')).toContain('warning');
      expect(findAll(root, (el) => el.tagName === 'CODE')[0].textContent).toContain('~bookmarks-home* ');
    });
  });

  describe('saving the connection', () => {
    const submit = (root) => {
      const form = findAll(root, (el) => el.tagName === 'FORM')[0];
      const event = makeEvent('submit');
      form.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };

    it('requests the endpoint origin inside the gesture, then saves and notifies the background', async () => {
      store.settings = configured({ endpoint: '', token: '' });
      const root = await render();
      type(input(root, 'endpoint'), ' https://new-db.upstash.io/some/path ');
      type(input(root, 'token'), TOKEN);
      type(input(root, 'prefix'), 'bookmarks-home:');
      type(input(root, 'deviceName'), ' desktop ');
      type(input(root, 'pollMinutes'), '15');
      submit(root);
      // Synchronous: no await may come before the request, or Firefox drops the gesture.
      expect(ext.api.permissions.request).toHaveBeenCalledWith({ origins: ['https://new-db.upstash.io/*'] });
      await flush();
      expect(store.saved).toEqual([configured({
        endpoint: 'https://new-db.upstash.io/some/path', prefix: 'bookmarks-home:', deviceName: 'desktop', pollMinutes: 15,
      })]);
      expect(ext.sentTypes()).toContain('settings-changed');
      expect(ext.api.permissions.remove).not.toHaveBeenCalled();
      expect(noticeText(root)).toBe('Saved.');
    });

    it('drops the old origin permission when the endpoint moves to another origin', async () => {
      const root = await render();
      type(input(root, 'endpoint'), 'https://other-db.upstash.io');
      submit(root);
      await flush();
      expect(ext.api.permissions.remove).toHaveBeenCalledWith({ origins: ['https://example-db.upstash.io/*'] });
    });

    it('keeps the permission when only the prefix changes', async () => {
      const root = await render();
      type(input(root, 'prefix'), 'bookmarks-work:');
      submit(root);
      await flush();
      expect(store.saved).toHaveLength(1);
      expect(ext.api.permissions.remove).not.toHaveBeenCalled();
    });

    it('merges the form into the settings as stored at save time', async () => {
      const root = await render();
      store.settings = configured({ rootSet: 'account', commitMode: 'pipeline' });
      type(input(root, 'deviceName'), 'desktop');
      submit(root);
      await flush();
      expect(store.saved).toEqual([configured({ rootSet: 'account', commitMode: 'pipeline', deviceName: 'desktop' })]);
    });

    it('saves a prefix that only has the colon warning', async () => {
      const root = await render();
      type(input(root, 'prefix'), 'bookmarks');
      submit(root);
      await flush();
      expect(store.saved[0].prefix).toBe('bookmarks');
    });

    it('saves nothing when the permission is refused', async () => {
      const root = await render({}, { grant: false });
      submit(root);
      await flush();
      expect(store.saved).toEqual([]);
      expect(ext.sentTypes()).not.toContain('settings-changed');
      expect(alertText(root)).toContain('was not allowed');
    });

    it.each([
      ['endpoint', 'not a url', 'Enter the full REST URL'],
      ['endpoint', 'http://example-db.upstash.io', 'must use https'],
      ['endpoint', 'https://user:pw@example-db.upstash.io', 'not in the URL'],
      ['token', '', 'Enter the REST token'],
      ['token', 'two words', 'cannot contain spaces'],
      ['pollMinutes', '0', 'from 1 to 15'],
      ['pollMinutes', '16', 'from 1 to 15'],
      ['pollMinutes', '2.5', 'from 1 to 15'],
      ['prefix', 'bad prefix', 'Use only letters'],
    ])('rejects %s = %j before asking for any permission', async (name, value, text) => {
      const root = await render();
      const el = input(root, name);
      type(el, value);
      submit(root);
      await flush();
      expect(ext.api.permissions.request).not.toHaveBeenCalled();
      expect(store.saved).toEqual([]);
      expect(el.getAttribute('aria-invalid')).toBe('true');
      expect(el.focused).toBe(true);
      expect(messageOf(root, el).textContent).toContain(text);
      expect(alertText(root)).toContain('Fix the marked fields');
    });
  });

  describe('status', () => {
    it.each(STOP_REASONS)('explains the stop reason %s', async (stop) => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop, message: 'detail from the session', commands: 2 } }) });
      const text = statusText(root);
      const lead = ['backoff', 'needs-confirm'].includes(stop) ? 'Sync paused: ' : 'Sync stopped: ';
      expect(text.startsWith(lead)).toBe(true);
      expect(text.length).toBeGreaterThan(lead.length + stop.length + 10);
      expect(section(root, 'status-h').textContent).toContain('detail from the session');
    });

    it('links the access-control guide on NOPERM', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'noperm', commands: 1 } }) });
      const links = findAll(section(root, 'status-h'), (el) => el.tagName === 'A');
      expect(links.map((a) => a.getAttribute('href'))).toEqual([ACCESS_DOC]);
      expect(links[0].getAttribute('rel')).toContain('noopener');
    });

    it('points to the passphrase field when one is needed', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'wrong-passphrase', commands: 1 } }) });
      button(root, 'Enter passphrase').click();
      expect(input(root, 'passphrase').focused).toBe(true);
    });

    it('re-seeds after a flush only after confirmation, encrypted when a passphrase is entered', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      button(root, 'Re-seed the server from this device').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('epoch-change');
      input(root, 'passphrase').value = 'correct horse';
      await confirm(root, 'Re-seed the server from this device', 'Yes, re-seed');
      expect(ext.sent.at(-2)).toEqual({ type: 'epoch-change', enc: 'aes-gcm', passphrase: 'correct horse', reseed: true });
      expect(input(root, 'passphrase').value).toBe('');
    });

    it('merges with a profile that was started again only after confirmation', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'replaced', commands: 3 } }) });
      expect(ext.sentTypes()).not.toContain('rejoin');
      await confirm(root, 'Merge with the new profile', 'Yes, merge');
      expect(ext.sent).toContainEqual({ type: 'rejoin' });
    });

    it('re-seeds unencrypted when no passphrase is entered', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      await confirm(root, 'Re-seed the server from this device', 'Yes, re-seed');
      expect(ext.sent).toContainEqual({ type: 'epoch-change', enc: 'none', reseed: true });
    });

    it('re-seeds an encrypted profile only with a passphrase, or through its own plain-text confirmation', async () => {
      const root = await render({ status: statusReply({ encrypted: true, last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      const passphrase = input(root, 'passphrase');
      button(root, 'Re-seed the server from this device').click();
      expect(hasButton(root, 'Yes, re-seed')).toBe(false);
      expect(passphrase.getAttribute('aria-invalid')).toBe('true');
      expect(messageOf(root, passphrase).textContent).toBe('Enter the passphrase, then press Re-seed again.');
      expect(root.ownerDocument.activeElement).toBe(passphrase);
      // Emptied while the confirmation was open.
      passphrase.value = 'correct horse';
      button(root, 'Re-seed the server from this device').click();
      passphrase.value = '';
      button(root, 'Yes, re-seed').click();
      await flush();
      expect(ext.sentTypes()).not.toContain('epoch-change');
      await confirm(root, 'Re-seed without encryption', 'Yes, store them in plain text');
      expect(ext.sent).toContainEqual({ type: 'epoch-change', enc: 'none', reseed: true, allowWeaken: true });
    });

    it('waits for an explicit first sync and says how to choose encryption', async () => {
      const root = await render({ status: statusReply({ started: false, encrypted: null, last: null, lastV: 0 }) });
      expect(statusText(root)).toMatch(/Waiting for the first sync.*Unlock/);
    });

    it.each([
      ['auth', { stop: 'auth' }, ['Check the token', 'Save']],
      ['backoff', { stop: 'backoff' }, ['Enter passphrase', 'Unlock']],
      ['no reason', { message: 'injected failure' }, ['Enter passphrase', 'Unlock']],
    ])('keeps the first-sync choice after a failed attempt: %s', async (_name, last, primary) => {
      const root = await render({
        status: statusReply({ started: false, encrypted: null, lastV: 0, last: { status: 'stopped', commands: 1, ...last }, backoffUntil: Date.now() + 60_000 }),
      });
      const text = section(root, 'status-h').textContent;
      expect(statusText(root)).toMatch(/^Sync stopped/);
      expect(text).toContain('Sync now stores your bookmarks in plain text.');
      expect(hasButton(root, 'Enter passphrase')).toBe(true);
      // Nothing retries before the first sync.
      expect(text).not.toMatch(/do not need to do anything|tries again at/);
      expect(section(root, 'enc-h').textContent).toContain('Enter a passphrase and press Unlock to start with encryption.');
      for (const label of ['Encrypt with this passphrase', 'Turn encryption off']) expect(hasButton(root, label)).toBe(false);
      const filled = findAll(root, (el) => el.tagName === 'BUTTON' && el.getAttribute('class') === 'primary' && isShown(el));
      expect(filled.map((el) => el.textContent)).toEqual(primary);
    });

    it('does not offer plain text when the profile to join is encrypted', async () => {
      const root = await render({
        status: statusReply({ started: false, encrypted: null, lastV: 0, last: { status: 'stopped', stop: 'needs-passphrase', commands: 1 } }),
      });
      expect(section(root, 'status-h').textContent).not.toContain('plain text');
      expect(hasButton(root, 'Enter passphrase')).toBe(true);
    });

    it('reports a failed first run without promising a retry', async () => {
      let ran = false;
      const last = { status: 'stopped', stop: 'backoff', commands: 1 };
      const root = await render({
        'status': () => statusReply({ started: false, encrypted: null, lastV: 0, last: ran ? last : null }),
        'set-passphrase': () => {
          ran = true;
          return { ...last, encrypted: false };
        },
      });
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(alertText(root)).toMatch(/^Sync stopped: .*not retried by itself/);
    });

    it('leads back to the first sync after the token is corrected', async () => {
      const root = await render({
        status: () => statusReply({ started: false, encrypted: null, lastV: 0, last: { status: 'stopped', stop: 'auth', commands: 1 } }),
      });
      const filled = () => findAll(root, (el) => el.tagName === 'BUTTON' && el.getAttribute('class') === 'primary' && isShown(el))
        .map((el) => el.textContent);
      expect(filled()).toEqual(['Check the token', 'Save']);
      type(input(root, 'token'), 'another-token-not-real');
      findAll(root, (el) => el.tagName === 'FORM')[0].dispatchEvent(makeEvent('submit'));
      await flush();
      expect(noticeText(root)).toBe('Saved. Enter the passphrase and press Unlock to try again.');
      expect(filled()).toEqual(['Enter passphrase', 'Unlock']);
      // The same failure again leads back to the token.
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(filled()).toEqual(['Check the token', 'Save']);
    });

    it('announces a changed status, and not an unchanged one', async () => {
      let reply = statusReply();
      const root = await render({ status: () => reply });
      const live = findAll(root, (el) => el.getAttribute('class') === 'status-text')[0];
      expect(live.getAttribute('aria-live')).toBe('polite');
      const [shown] = live.childNodes;
      reply = statusReply({ lastV: 8 });
      button(root, 'Refresh').click();
      await flush();
      expect(section(root, 'status-h').textContent).toContain('Synced version: 8');
      expect(live.childNodes[0]).toBe(shown);
      reply = statusReply({ last: { status: 'stopped', stop: 'auth', commands: 1 } });
      button(root, 'Refresh').click();
      await flush();
      expect(live.textContent).toMatch(/^Sync stopped: The endpoint rejected the token/);
    });

    it('offers no encryption change that would be refused on epoch-confirm', async () => {
      const root = await render({ status: statusReply({ encrypted: true, last: { status: 'stopped', stop: 'epoch-confirm', commands: 1 } }) });
      expect(hasButton(root, 'Encrypt with this passphrase')).toBe(false);
      expect(hasButton(root, 'Unlock')).toBe(true);
    });

    it('offers to delete the old snapshots left by an encryption change', async () => {
      const root = await render({ status: statusReply({ staleVersions: [4, 5, 6] }) });
      expect(section(root, 'status-h').textContent).toContain('3 older copies');
      button(root, 'Delete 3 old snapshots from the server').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('delete-stale');
      await confirm(root, 'Delete 3 old snapshots from the server', 'Yes, delete them');
      expect(ext.sentTypes()).toContain('delete-stale');
    });

    it('asks for the endpoint permission again on no-access, inside the click', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'no-access', commands: 1 } }) });
      button(root, 'Allow access again').click();
      expect(ext.api.permissions.request).toHaveBeenCalledWith({ origins: ['https://example-db.upstash.io/*'] });
      await flush();
      expect(ext.sentTypes()).toContain('sync-now');
    });

    it('deletes a foreign slot after confirmation', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'foreign-slot', commands: 1 } }) });
      await confirm(root, 'Delete the foreign snapshot', 'Yes, delete it');
      expect(ext.sentTypes()).toContain('delete-foreign-slot');
    });

    it('accepts another device\'s weaker encryption only after confirmation', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'epoch-confirm', commands: 1 } }) });
      button(root, 'Accept the weaker encryption').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('confirm-weaken');
      await confirm(root, 'Accept the weaker encryption', 'Yes, accept it');
      expect(ext.sentTypes()).toContain('confirm-weaken');
    });

    it('shows the message of a stop without a reason', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', message: 'injected failure', commands: 0 } }) });
      expect(statusText(root)).toContain('Sync stopped');
      expect(section(root, 'status-h').textContent).toContain('injected failure');
    });

    it('shows the backoff and syncs on demand', async () => {
      const root = await render({ status: statusReply({ backoffUntil: Date.now() + 60_000 }) });
      expect(section(root, 'status-h').textContent).toMatch(/Sync tries again at \d/);
      button(root, 'Sync now').click();
      await flush();
      expect(ext.sentTypes().filter((t) => t === 'sync-now')).toHaveLength(1);
      expect(ext.sentTypes().at(-1)).toBe('status');
      expect(noticeText(root)).toBe('Sync finished.');
      expect(button(root, 'Sync now').disabled).toBe(false);
    });

    it('shows an error reply from the background', async () => {
      const root = await render({ 'sync-now': { error: 'Network is down.' } });
      button(root, 'Sync now').click();
      await flush();
      expect(alertText(root)).toBe('Network is down.');
      expect(isShown(findAll(root, (el) => el.getAttribute('role') === 'alert')[0])).toBe(true);
    });

    it('reports a background that does not answer', async () => {
      const root = await render({ status: () => undefined });
      expect(statusText(root)).toContain('did not answer');
    });
  });

  describe('mass-delete review', () => {
    const needsConfirm = [
      { gid: 'AAAAAAAAAAAAAAAA', t: 'f', n: '<img src=x onerror=alert(1)>', count: 120, side: 'local' },
      { gid: 'BBBBBBBBBBBBBBBB', t: 'b', n: 'Docs', u: 'javascript:alert(1)', count: 1, side: 'remote' },
    ];

    it('lists the held removals as plain text', async () => {
      const root = await render({ status: statusReply({ needsConfirm, last: { status: 'stopped', stop: 'needs-confirm', commands: 1 } }) });
      const review = section(root, 'review-h');
      expect(review.hidden).toBe(false);
      const items = findAll(review, (el) => el.tagName === 'LI');
      expect(items).toHaveLength(2);
      expect(items[0].textContent).toContain('Folder: <img src=x onerror=alert(1)>');
      expect(items[0].textContent).toContain('and 119 items inside');
      expect(items[1].textContent).toContain('javascript:alert(1)');
      const groups = findAll(review, (el) => el.getAttribute('class') === 'review-list')[0].children;
      expect(groups.map((el) => [el.tagName, el.textContent.includes('Docs')])).toEqual([['H3', false], ['UL', false], ['H3', false], ['UL', true]]);
      expect([groups[0].textContent, groups[2].textContent]).toEqual(['On this device (120)', 'From the server (1)']);
      expect(findAll(review, (el) => el.tagName === 'A')).toEqual([]);
      expect(review.textContent).toContain('This would delete 121 items: 120 on this device, 1 from the server. Nothing is deleted while you decide.');
    });

    it('says what each choice does to each side', async () => {
      const root = await render({ status: statusReply({ needsConfirm }) });
      let text = section(root, 'review-h').textContent;
      expect(text).toContain('Neither replace keeps both groups. Download a backup first.');
      expect(text).toContain('Brings back the 1 item listed under "From the server".');
      expect(text).toContain('The 120 items listed under "On this device" are still deleted here.');
      expect(text).toContain('Keeps the 120 items listed under "On this device".');
      expect(text).toContain('The 1 item listed under "From the server" is still deleted everywhere.');

      text = section(await render({ status: statusReply({ needsConfirm: [needsConfirm[0]] }) }), 'review-h').textContent;
      expect(text).toContain('This would delete 120 items: 120 on this device.');
      expect(text).toContain('are still deleted here.');
      expect(text).not.toContain('From the server');
      expect(text).not.toContain('Neither replace');
    });

    it('approves only after the second click', async () => {
      const root = await render({ status: statusReply({ needsConfirm }) });
      const review = section(root, 'review-h');
      button(review, 'Approve these deletions').click();
      expect(ext.sentTypes()).not.toContain('approve');
      expect(button(review, 'Cancel').focused).toBe(true);
      button(review, 'Yes, delete them').click();
      await flush();
      expect(ext.sentTypes()).toContain('approve');
      expect(noticeText(root)).toContain('approved');
    });

    it('offers both replace actions in the review', async () => {
      const root = await render({ status: statusReply({ needsConfirm }) });
      const review = section(root, 'review-h');
      await confirm(review, 'Replace local with remote', 'Yes, replace local');
      await confirm(review, 'Replace remote with local', 'Yes, replace remote');
      expect(ext.sentTypes()).toEqual(expect.arrayContaining(['replace-local', 'replace-remote']));
    });
  });

  describe('encryption', () => {
    it('unlocks with the passphrase and clears the field', async () => {
      const root = await render();
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(ext.sent).toContainEqual({ type: 'set-passphrase', passphrase: 'correct horse' });
      expect(input(root, 'passphrase').value).toBe('');
    });

    it('asks for a passphrase instead of sending an empty one', async () => {
      const root = await render();
      const field = input(root, 'passphrase');
      for (const label of ['Unlock', 'Encrypt with this passphrase']) {
        button(root, 'Refresh').focus();
        button(root, label).click();
        await flush();
        expect(focusOf(root)).toBe(field);
      }
      expect(hasButton(root, 'Yes, encrypt')).toBe(false);
      expect(ext.sentTypes()).not.toContain('set-passphrase');
      expect(ext.sentTypes()).not.toContain('epoch-change');
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(messageOf(root, field).textContent).toBe('Enter the passphrase.');
    });

    it('turns encryption on and off through confirmed epoch changes', async () => {
      const root = await render({ status: statusReply({ encrypted: true }) });
      input(root, 'passphrase').value = 'correct horse';
      await confirm(root, 'Encrypt with this passphrase', 'Yes, encrypt');
      await confirm(root, 'Turn encryption off', 'Yes, turn it off');
      const epochs = ext.sent.filter((m) => m.type === 'epoch-change');
      expect(epochs).toEqual([
        { type: 'epoch-change', enc: 'aes-gcm', passphrase: 'correct horse' },
        { type: 'epoch-change', enc: 'none', allowWeaken: true },
      ]);
      expect(noticeText(root)).toMatch(/older copies stay on the server/);
    });

    it('reports a stopped run as an error, not as success', async () => {
      const root = await render({ 'set-passphrase': { status: 'stopped', stop: 'wrong-passphrase', message: 'no', commands: 2, encrypted: true } });
      input(root, 'passphrase').value = 'wrong';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toBe('');
      expect(alertText(root)).toMatch(/^Sync stopped: The passphrase is wrong/);
    });

    it('says when Unlock met a profile that is not encrypted', async () => {
      const root = await render({ 'set-passphrase': { status: 'pulled', v: 3, commands: 3, encrypted: false } });
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toMatch(/not encrypted, so the passphrase was not used/);
      ext.handlers['set-passphrase'] = { status: 'pushed', v: 1, commands: 8, encrypted: true };
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toBe('Passphrase set.');
    });
  });

  describe('bookmark set', () => {
    const radiosOf = (root) => findAll(section(root, 'roots-h'), (el) => el.getAttribute('type') === 'radio');
    const pick = (radios, i) => {
      radios.forEach((r, j) => { r.checked = i === j; });
      radios[i].dispatchEvent(makeEvent('change'));
    };

    it('switches a synced device only after confirmation', async () => {
      store.settings = configured({ rootSet: 'account' });
      const root = await render();
      const radios = radiosOf(root);
      expect(radios.map((r) => [r.value, r.checked])).toEqual([['local', false], ['account', true]]);
      pick(radios, 0);
      await flush();
      expect(ext.sentTypes()).not.toContain('pick-roots');
      button(root, 'Yes, switch').click();
      await flush();
      expect(ext.sent).toContainEqual({ type: 'pick-roots', rootSet: 'local' });
    });

    it('goes back to the stored set and sends nothing when cancelled', async () => {
      const root = await render();
      const radios = radiosOf(root);
      for (const cancel of [
        () => button(root, 'Cancel').click(),
        () => panelOf(root, 'Yes, switch').dispatchEvent(keydown('Escape')),
      ]) {
        pick(radios, 1);
        cancel();
        expect(radios.map((r) => r.checked)).toEqual([true, false]);
        expect(root.ownerDocument.activeElement).toBe(radios[0]);
        expect(hasButton(root, 'Yes, switch')).toBe(false);
      }
      await flush();
      expect(ext.sentTypes()).not.toContain('pick-roots');
    });

    it('applies at once before the first sync', async () => {
      const root = await render({ status: statusReply({ started: false, encrypted: null, last: null, lastV: 0 }) });
      pick(radiosOf(root), 1);
      await flush();
      expect(ext.sent).toContainEqual({ type: 'pick-roots', rootSet: 'account' });
    });

    it('is not offered in Firefox, which has one set', async () => {
      let root = await render();
      const fieldset = () => findAll(section(root, 'roots-h'), (el) => el.tagName === 'FIELDSET')[0];
      expect(isShown(fieldset())).toBe(true);
      root = await render({}, { firefox: true });
      expect(isShown(fieldset())).toBe(false);
      expect(section(root, 'roots-h').textContent).toContain('Do not let Chrome Sync or Firefox Sync');
    });
  });

  describe('devices', () => {
    const devices = {
      'dev-a': { name: 'laptop', kind: 'chrome', lastCommit: { v: 7, ts: 1_700_000_000_000 } },
      'dev-b': { name: '<b>desktop</b>', kind: 'firefox', lastCommit: null },
    };

    it('lists devices and forgets another one after confirmation', async () => {
      const root = await render({ 'list-devices': { self: 'dev-a', devices } });
      const list = section(root, 'dev-h');
      const items = findAll(list, (el) => el.tagName === 'LI');
      expect(items[0].textContent).toMatch(/^laptop This deviceChrome\. Last change sent .*2023/);
      expect(items[1].textContent).toContain('<b>desktop</b>Firefox. No changes sent yet.');
      expect(hasButton(items[0], 'Forget')).toBe(false);
      expect(button(items[1], 'Forget').getAttribute('aria-label')).toBe('Forget <b>desktop</b>');
      await confirm(items[1], 'Forget', 'Yes, forget it');
      expect(ext.sent).toContainEqual({ type: 'forget-device', deviceId: 'dev-b' });
      expect(ext.sentTypes().filter((t) => t === 'list-devices')).toHaveLength(2);
    });

    it('shows an empty registry and load errors', async () => {
      let root = await render({ 'list-devices': { self: null, devices: {} } });
      expect(section(root, 'dev-h').textContent).toContain('No devices registered yet.');
      root = await render({ 'list-devices': { error: 'Not allowed.' } });
      expect(section(root, 'dev-h').textContent).toContain('Could not load devices: Not allowed.');
    });
  });

  it('shows the conflict log', async () => {
    const conflicts = [
      { gid: 'AAAAAAAAAAAAAAAA', field: 'n', base: 'Old', local: 'Mine', remote: 'Theirs' },
      { gid: 'BBBBBBBBBBBBBBBB', field: 'parent', base: null, local: 'toolbar', remote: 'other' },
    ];
    let root = await render();
    expect(section(root, 'conf-h').textContent).toContain('No conflicts.');
    root = await render({ status: statusReply({ conflicts }) });
    const rows = findAll(section(root, 'conf-h'), (el) => el.tagName === 'TR').slice(1);
    expect(rows.map((r) => r.children.map((c) => c.textContent))).toEqual([
      ['Title', 'Old', 'Theirs', 'Mine'],
      ['Folder', '(none)', 'other', 'toolbar'],
    ]);
  });

  describe('backup', () => {
    it('downloads the backup JSON as a file', async () => {
      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const root = await render({ backup: { json: '{"id":"0"}' } });
      const clicks = [];
      const origAppend = root.append.bind(root);
      root.append = (...nodes) => {
        for (const n of nodes) n.addEventListener?.('click', () => clicks.push(n));
        origAppend(...nodes);
      };
      button(root, 'Download backup').click();
      await flush();
      const blob = createObjectURL.mock.calls[0][0];
      expect(await blob.text()).toBe('{"id":"0"}');
      expect(clicks).toHaveLength(1);
      expect(clicks[0].getAttribute('href')).toBe('blob:backup');
      expect(clicks[0].getAttribute('download')).toMatch(/^bookmark-sync-backup-\d{4}-\d{2}-\d{2}\.json$/);
      expect(clicks[0].parentNode).toBe(null);
      expect(noticeText(root)).toBe('Backup downloaded.');
    });

    it('downloads the earlier backup through its own message', async () => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const root = await render({ 'first-sync-backup': { json: '{"id":"0"}', ts: 1 } });
      button(root, 'Download the earlier backup').click();
      await flush();
      expect(ext.sentTypes()).toContain('first-sync-backup');
      expect(ext.sentTypes()).not.toContain('backup');
      expect(noticeText(root)).toBe('Earlier backup downloaded.');
    });

    it('reports a failed backup', async () => {
      const root = await render({ backup: { error: 'Could not read bookmarks.' } });
      button(root, 'Download backup').click();
      await flush();
      expect(alertText(root)).toBe('Could not read bookmarks.');
    });
  });

  it('replaces local or remote from the backup section after confirmation', async () => {
    const root = await render();
    const backup = section(root, 'backup-h');
    button(backup, 'Replace local with remote').click();
    expect(ext.sentTypes()).not.toContain('replace-local');
    button(backup, 'Cancel').click();
    expect(button(backup, 'Replace local with remote').focused).toBe(true);
    await confirm(backup, 'Replace remote with local', 'Yes, replace remote');
    expect(ext.sentTypes()).toContain('replace-remote');
    expect(ext.sentTypes()).not.toContain('replace-local');
  });

  describe('running actions', () => {
    // A `sync-now` that ends when the test says so.
    function held() {
      let finish;
      const done = new Promise((resolve) => { finish = () => resolve({ status: 'idle', commands: 1 }); });
      return { 'handler': () => done, finish: () => finish() };
    }

    it('disables what starts a run and keeps the last outcome text until the new one', async () => {
      const run = held();
      const root = await render({ 'status': statusReply({ encrypted: true }), 'sync-now': run.handler });
      button(root, 'Unlock').click();
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      const outcome = noticeText(root);
      expect(outcome).not.toBe('');
      const sync = button(root, 'Sync now');
      sync.focus();
      sync.click();
      await flush();
      expect(messageState(root)).toBe('busy');
      expect(progressText(root)).toBe('Syncing…');
      expect([noticeText(root), alertText(root)]).toEqual([outcome, '']);
      expect(section(root, 'status-h').getAttribute('aria-busy')).toBe('true');
      for (const label of ['Sync now', 'Unlock', 'Save', 'Turn encryption off', 'Replace local with remote']) {
        expect(button(root, label).disabled, label).toBe(true);
      }
      for (const label of ['Refresh', 'Refresh devices', 'Download backup']) expect(button(root, label).disabled, label).toBe(false);
      root.ownerDocument.activeElement = root.ownerDocument.body;
      run.finish();
      await flush();
      expect(messageState(root)).toBe('done');
      expect(progressText(root)).toBe('');
      expect(noticeText(root)).toBe('Sync finished.');
      expect(button(root, 'Save').disabled).toBe(false);
      expect(focusOf(root)).toBe(sync);
    });

    it('keeps the running message when another control reports an outcome', async () => {
      const run = held();
      const root = await render({ 'sync-now': run.handler, 'backup': { error: 'Could not read bookmarks.' } });
      button(root, 'Sync now').click();
      await flush();
      button(root, 'Download backup').click();
      await flush();
      expect([messageState(root), progressText(root)]).toEqual(['busy', 'Syncing…']);
      expect(alertText(root)).toBe('Could not read bookmarks.');
      expect(regionOf(root, 'alert').hasAttribute('data-superseded')).toBe(false);
      expect(button(root, 'Sync now').disabled).toBe(true);
      run.finish();
      await flush();
      expect([messageState(root), progressText(root), noticeText(root), alertText(root)]).toEqual(['done', '', 'Sync finished.', '']);
    });

    it('hides an earlier outcome from everyone once a newer message shows', async () => {
      const root = await render({ backup: { error: 'Could not read bookmarks.' } });
      button(root, 'Download backup').click();
      await flush();
      const box = regionOf(root, 'alert');
      button(root, 'Refresh').click();
      await flush();
      expect(box.hasAttribute('data-superseded')).toBe(true);
      expect(box.children[0].getAttribute('aria-hidden')).toBe('true');
      button(root, 'Download backup').click();
      await flush();
      expect(box.hasAttribute('data-superseded')).toBe(false);
      expect(box.children[0].hasAttribute('aria-hidden')).toBe(false);
    });

    it('moves the focus to the Status heading when the control is gone', async () => {
      let merged = false;
      const root = await render({
        status: () => statusReply(merged ? {} : { last: { status: 'stopped', stop: 'replaced', commands: 1 } }),
        rejoin: () => {
          merged = true;
          return { status: 'pulled', commands: 3 };
        },
      });
      await confirm(root, 'Merge with the new profile', 'Yes, merge');
      expect(focusOf(root)).toBe(byId(root, 'status-h'));
    });

    it('answers Refresh without counting as an outcome, and can be dismissed', async () => {
      const root = await render();
      const refresh = button(root, 'Refresh');
      refresh.focus();
      refresh.click();
      await flush();
      expect(progressText(root)).toBe('Status updated.');
      expect([noticeText(root), alertText(root)]).toEqual(['', '']);
      button(root, 'Dismiss').focus();
      button(root, 'Dismiss').click();
      expect(messageState(root)).toBe('empty');
      expect(hasButton(root, 'Dismiss')).toBe(false);
      expect(focusOf(root)).toBe(refresh);
    });
  });

  describe('confirmations', () => {
    it('describes both buttons, and Escape cancels', async () => {
      const root = await render();
      const backup = section(root, 'backup-h');
      button(backup, 'Replace local with remote').click();
      const [yes, cancel] = [button(backup, 'Yes, replace local'), button(backup, 'Cancel')];
      expect(focusOf(root)).toBe(cancel);
      const warning = byId(root, cancel.getAttribute('aria-describedby'));
      expect(warning.textContent).toContain('will become the same as the server copy');
      expect(yes.getAttribute('aria-describedby')).toBe(cancel.getAttribute('aria-describedby'));
      const panel = panelOf(root, 'Yes, replace local');
      expect([panel.getAttribute('role'), panel.getAttribute('aria-label')]).toEqual(['group', 'Replace local with remote']);
      panel.dispatchEvent(keydown('Escape'));
      expect(hasButton(backup, 'Yes, replace local')).toBe(false);
      expect(focusOf(root)).toBe(button(backup, 'Replace local with remote'));
      expect(ext.sentTypes()).not.toContain('replace-local');
    });

    it('stays open when a refresh finds the same status and devices', async () => {
      const devices = { 'dev-b': { name: 'desktop', kind: 'firefox', lastCommit: null } };
      const root = await render({
        'status': () => statusReply({ last: { status: 'stopped', stop: 'epoch-confirm', commands: 1 } }),
        'list-devices': () => ({ self: 'dev-a', devices }),
      });
      button(root, 'Accept the weaker encryption').click();
      button(root, 'Forget').click();
      button(root, 'Refresh').click();
      button(root, 'Refresh devices').click();
      await flush();
      expect(hasButton(root, 'Yes, accept it')).toBe(true);
      expect(hasButton(root, 'Yes, forget it')).toBe(true);
    });

    it('stays open when the device list fails late', async () => {
      let fail;
      const root = await render({
        'status': () => statusReply({ needsConfirm: [{ gid: 'A', t: 'b', n: 'x', count: 1, side: 'local' }], last: { status: 'stopped', stop: 'needs-confirm', commands: 1 } }),
        'list-devices': () => (fail ? new Promise((_resolve, reject) => { fail = reject; }) : { self: 'dev-a', devices: {} }),
      });
      fail = () => {};
      button(root, 'Refresh devices').click();
      await flush();
      button(root, 'Approve these deletions').click();
      const cancel = focusOf(root);
      fail(new Error('Network is down.'));
      await flush();
      expect(section(root, 'dev-h').textContent).toContain('Could not load devices: Network is down.');
      expect(hasButton(root, 'Yes, delete them')).toBe(true);
      expect([cancel.textContent, cancel.isConnected, focusOf(root) === cancel]).toEqual(['Cancel', true, true]);
    });

    it('asks again when the passphrase changes what a re-seed would store', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Re-seed the server from this device').click();
      const warning = () => byId(root, button(root, 'Yes, re-seed').getAttribute('aria-describedby')).textContent;
      expect(warning()).toContain('will be encrypted');
      input(root, 'passphrase').value = '';
      button(root, 'Yes, re-seed').click();
      await flush();
      expect(ext.sentTypes()).not.toContain('epoch-change');
      expect(warning()).toContain('stored in plain text');
      expect(focusOf(root)).toBe(button(root, 'Cancel'));
      button(root, 'Yes, re-seed').click();
      await flush();
      expect(ext.sent).toContainEqual({ type: 'epoch-change', enc: 'none', reseed: true });
    });
  });

  it('shows the passphrase on request and hides it after use', async () => {
    const root = await render();
    const [field, toggle] = [input(root, 'passphrase'), button(root, 'Show passphrase')];
    toggle.click();
    expect([field.getAttribute('type'), toggle.getAttribute('aria-pressed')]).toEqual(['text', 'true']);
    toggle.click();
    expect([field.getAttribute('type'), toggle.getAttribute('aria-pressed')]).toEqual(['password', 'false']);
    toggle.click();
    field.value = 'correct horse';
    button(root, 'Unlock').click();
    await flush();
    expect([field.value, field.getAttribute('type'), toggle.getAttribute('aria-pressed')]).toEqual(['', 'password', 'false']);
  });

  it('shows only the setup sections until the connection is saved, then goes to Status', async () => {
    store.settings = configured({ endpoint: '', token: '' });
    let saved = false;
    const root = await render({
      'status': () => statusReply({ configured: saved, started: false, encrypted: null, last: null, lastV: 0 }),
      'settings-changed': () => {
        saved = true;
        return { ok: true };
      },
    });
    const shown = () => ['status-h', 'enc-h', 'dev-h', 'backup-h', 'conf-h', 'acl-h', 'conn-h', 'roots-h', 'help-h']
      .filter((id) => isShown(section(root, id)));
    const commands = findAll(root, (el) => el.tagName === 'DETAILS')[0];
    expect(shown()).toEqual(['status-h', 'acl-h', 'conn-h', 'help-h']);
    expect(hasButton(root, 'Sync now')).toBe(false);
    expect(commands.open).toBe(true);
    type(input(root, 'endpoint'), 'https://new-db.upstash.io');
    type(input(root, 'token'), TOKEN);
    button(root, 'Save').focus();
    findAll(root, (el) => el.tagName === 'FORM')[0].dispatchEvent(makeEvent('submit'));
    await flush();
    expect(shown()).toHaveLength(9);
    expect(commands.open).toBe(false);
    expect(noticeText(root)).toBe('Saved.');
    expect(focusOf(root)).toBe(byId(root, 'status-h'));
    expect(section(root, 'status-h').textContent).toContain('Sync now stores your bookmarks in plain text.');
  });

  it('copies the ACL commands, or says how to copy them by hand', async () => {
    const root = await render();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    button(root, 'Copy commands').click();
    expect(writeText).toHaveBeenCalledWith(aclCommands('bookmarks:').join('\n'));
    await flush();
    expect(noticeText(root)).toBe('Commands copied.');
    writeText.mockRejectedValue(new Error('denied'));
    button(root, 'Copy commands').click();
    await flush();
    expect(alertText(root)).toBe('Could not copy. Select the commands and copy them.');
    type(input(root, 'prefix'), 'bad prefix');
    expect(hasButton(root, 'Copy commands')).toBe(false);
  });

  it.each([
    ['ok', {}, ['Sync now']],
    ['not set up', { configured: false, last: null }, ['Save']],
    ['before the first sync', { last: null, started: false, encrypted: null }, ['Enter passphrase', 'Unlock']],
    ['auth', { last: { status: 'stopped', stop: 'auth', commands: 1 } }, ['Check the token', 'Save']],
    ['noperm', { last: { status: 'stopped', stop: 'noperm', commands: 1 } }, ['Show the commands']],
    ['flushed', { last: { status: 'stopped', stop: 'flushed', commands: 1 } }, ['Check the connection']],
    ['replaced', { last: { status: 'stopped', stop: 'replaced', commands: 1 } }, ['Merge with the new profile']],
    ['no-access', { last: { status: 'stopped', stop: 'no-access', commands: 1 } }, ['Allow access again']],
    ['epoch-confirm', { last: { status: 'stopped', stop: 'epoch-confirm', commands: 1 } }, []],
    ['backoff', { last: { status: 'stopped', stop: 'backoff', commands: 1 } }, []],
  ])('fills only the next step: %s', async (_name, overrides, expected) => {
    const root = await render({ status: statusReply(overrides) });
    const filled = findAll(root, (el) => el.tagName === 'BUTTON' && el.getAttribute('class') === 'primary' && isShown(el));
    expect(filled.map((el) => el.textContent)).toEqual(expected);
  });

  it('has no side effects on import outside the options page', async () => {
    expect(globalThis.document).toBeUndefined();
    await import('../../ui/options.js');
  });
});

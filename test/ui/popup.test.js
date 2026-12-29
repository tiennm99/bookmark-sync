import { afterEach, describe, expect, it, vi } from 'vitest';
import { byId, button, createRoot, findAll, flush, hasButton } from './fake-dom.js';
import { createFakeExt, statusReply } from './fake-ext.js';
import { renderPopup } from '../../ui/popup.js';
import { STOP_TEXT } from '../../ui/shared.js';

let ext;
async function render(handlers = {}) {
  ext = createFakeExt({ handlers: { status: statusReply(), ...handlers } });
  vi.stubGlobal('chrome', ext.api);
  const root = createRoot();
  await renderPopup(root);
  return root;
}

const text = (root, id) => byId(root, id).textContent;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renderPopup', () => {
  it('shows the status and the last synced version', async () => {
    const root = await render({ status: statusReply({ last: { status: 'pushed', v: 8, commands: 6 }, lastV: 8 }) });
    expect(text(root, 'state')).toBe('Up to date. Changes from this device were sent.');
    expect(byId(root, 'state').getAttribute('role')).toBe('status');
    expect(text(root, 'last')).toBe('Synced version 8. Not encrypted.');
    expect(text(root, 'error')).toBe('');
    expect(button(root, 'Sync now').disabled).toBe(false);
  });

  it('sends people to the options when not set up', async () => {
    const root = await render({ status: statusReply({ configured: false, last: null, lastV: 0 }) });
    expect(text(root, 'state')).toBe('Not set up yet.');
    expect(button(root, 'Sync now').disabled).toBe(true);
    button(root, 'Options').click();
    expect(ext.api.runtime.openOptionsPage).toHaveBeenCalledOnce();
  });

  it('says when nothing has synced yet', async () => {
    const root = await render({ status: statusReply({ last: null, lastV: 0 }) });
    expect(text(root, 'state')).toBe('Waiting for the first sync.');
    expect(text(root, 'last')).toBe('Not synced yet.');
  });

  it('before the first sync, points to the options for encryption', async () => {
    const root = await render({ status: statusReply({ last: null, lastV: 0, started: false, encrypted: null }) });
    expect(text(root, 'state')).toBe('Waiting for the first sync.');
    expect(text(root, 'last')).toMatch(/plain text.*open the options/);
  });

  it('shows why sync stopped, and the backoff', async () => {
    const root = await render({
      status: statusReply({
        last: { status: 'stopped', stop: 'auth', message: 'The endpoint rejected the token.', commands: 1 },
        backoffUntil: Date.now() + 60_000,
      }),
    });
    expect(text(root, 'state')).toBe('Sync stopped.');
    expect(byId(root, 'error').getAttribute('role')).toBe('alert');
    expect(text(root, 'error')).toContain('The endpoint rejected the token.');
    expect(text(root, 'error')).toMatch(/ Sync tries again at \d/);
  });

  it('falls back to the stop reason when the session gave no message', async () => {
    const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
    expect(text(root, 'error')).toBe(STOP_TEXT.flushed);
  });

  it('points a held mass delete to the options', async () => {
    const root = await render({
      status: statusReply({ needsConfirm: [{ gid: 'AAAAAAAAAAAAAAAA', t: 'f', n: 'x', count: 3, side: 'local' }] }),
    });
    expect(text(root, 'state')).toBe('Sync paused.');
    expect(text(root, 'error')).toBe('');
    expect(text(root, 'review')).toBe('This would delete 3 items. Nothing is deleted until you decide.');
    // Both buttons open the same page.
    expect(hasButton(root, 'Options')).toBe(false);
    button(root, 'Review in options').click();
    expect(ext.api.runtime.openOptionsPage).toHaveBeenCalledOnce();
  });

  it.each([
    ['auth', { last: { status: 'stopped', stop: 'auth', commands: 1 } }, 'Sync stopped.', /^The endpoint rejected the token/],
    ['backoff', { last: { status: 'stopped', stop: 'backoff', commands: 1 }, backoffUntil: Date.now() + 60_000 }, 'Sync paused.', /Sync tries again at \d/],
    ['no reason', { last: { status: 'stopped', message: 'injected failure', commands: 0 } }, 'Sync stopped.', /^injected failure$/],
  ])('shows a later stop beside a held mass delete: %s', async (_name, overrides, state, error) => {
    const root = await render({
      status: statusReply({ needsConfirm: [{ gid: 'A', t: 'f', n: 'x', count: 3, side: 'local' }], ...overrides }),
    });
    expect(text(root, 'state')).toBe(state);
    expect(text(root, 'error')).toMatch(error);
    expect(text(root, 'review')).toBe('An earlier sync would delete 3 items. Nothing is deleted until you decide.');
    expect(button(root, 'Review in options').getAttribute('class')).toBe('primary');
  });

  it('announces the held mass delete', async () => {
    const root = await render({
      status: statusReply({
        needsConfirm: [{ gid: 'A', t: 'f', n: 'x', count: 3, side: 'local' }], last: { status: 'stopped', stop: 'needs-confirm', commands: 1 },
      }),
    });
    expect(byId(root, 'review').getAttribute('role')).toBe('status');
    expect([text(root, 'state'), text(root, 'error')]).toEqual(['Sync paused.', '']);
  });

  it.each([
    ['auth', { stop: 'auth' }],
    ['backoff', { stop: 'backoff' }],
    ['no reason', { message: 'injected failure' }],
  ])('after a failed first sync, still warns about plain text and recommends the options: %s', async (_name, last) => {
    const root = await render({
      status: statusReply({ started: false, encrypted: null, lastV: 0, last: { status: 'stopped', commands: 1, ...last }, backoffUntil: Date.now() + 60_000 }),
    });
    expect(text(root, 'state')).toBe('Sync stopped.');
    expect(text(root, 'last')).toMatch(/plain text.*open the options/);
    expect(text(root, 'error')).not.toMatch(/do not need to do anything|tries again at/);
    expect(button(root, 'Options').getAttribute('class')).toBe('primary');
    expect(button(root, 'Sync now').getAttribute('class')).toBe(null);
  });

  it('does not speak of plain text when the profile to join is encrypted', async () => {
    const root = await render({
      status: statusReply({ started: false, encrypted: null, lastV: 0, last: { status: 'stopped', stop: 'needs-passphrase', commands: 1 } }),
    });
    expect(text(root, 'last')).toBe('Not synced yet.');
  });

  it('syncs now and refreshes', async () => {
    let calls = 0;
    const root = await render({
      status: () => statusReply(calls++ === 0 ? {} : { last: { status: 'pulled', commands: 2 }, lastV: 9 }),
    });
    const sync = button(root, 'Sync now');
    sync.click();
    expect(sync.disabled).toBe(true);
    expect(text(root, 'state')).toBe('Syncing…');
    await flush();
    expect(ext.sentTypes()).toEqual(['status', 'sync-now', 'status']);
    expect(text(root, 'state')).toBe('Up to date. Changes from other devices were applied.');
    expect(text(root, 'last')).toBe('Synced version 9. Not encrypted.');
    expect(sync.disabled).toBe(false);
  });

  it('shows a failed sync', async () => {
    const root = await render({ 'sync-now': { error: 'Network is down.' } });
    button(root, 'Sync now').click();
    await flush();
    expect(text(root, 'error')).toBe('Network is down.');
    expect(button(root, 'Sync now').disabled).toBe(false);
  });

  it('says that a backoff is a pause, and when it ends', async () => {
    const root = await render({
      status: statusReply({ last: { status: 'stopped', stop: 'backoff', message: 'ERR raw server text', commands: 1 }, backoffUntil: Date.now() + 60_000 }),
    });
    expect(text(root, 'state')).toBe('Sync paused.');
    expect(text(root, 'error')).toMatch(/You do not need to do anything\. Sync tries again at \d/);
    expect(text(root, 'error')).not.toContain('raw server text');
  });

  it('shows the message of a stop without a reason', async () => {
    const root = await render({ status: statusReply({ last: { status: 'stopped', message: 'injected failure', commands: 0 } }) });
    expect(text(root, 'error')).toBe('injected failure');
  });

  it.each([
    ['ok', {}, ['Sync now']],
    ['not set up', { configured: false, last: null }, ['Options']],
    ['before the first sync', { last: null, started: false }, ['Options']],
    ['auth', { last: { status: 'stopped', stop: 'auth', commands: 1 } }, ['Options']],
    ['rekey-conflict', { last: { status: 'stopped', stop: 'rekey-conflict', commands: 1 } }, ['Sync now']],
    ['backoff', { last: { status: 'stopped', stop: 'backoff', commands: 1 } }, []],
    ['a held delete', { needsConfirm: [{ gid: 'A', t: 'b', n: 'x', count: 1, side: 'local' }] }, ['Review in options']],
  ])('fills only the next step: %s', async (_name, overrides, expected) => {
    const root = await render({ status: statusReply(overrides) });
    const filled = findAll(root, (el) => el.tagName === 'BUTTON' && el.getAttribute('class') === 'primary');
    expect(filled.map((el) => el.textContent)).toEqual(expected);
  });

  it('gives the focus back to Sync now, unless the user moved it', async () => {
    const root = await render();
    const { body } = root.ownerDocument;
    const sync = button(root, 'Sync now');
    sync.focus();
    sync.click();
    root.ownerDocument.activeElement = body; // Disabling the button drops the focus.
    await flush();
    expect(root.ownerDocument.activeElement).toBe(sync);
    sync.click();
    button(root, 'Options').focus();
    await flush();
    expect(root.ownerDocument.activeElement).toBe(button(root, 'Options'));
  });

  it('reports an unavailable status', async () => {
    const root = await render({ status: () => undefined });
    expect(text(root, 'state')).toBe('Status unavailable.');
    expect(text(root, 'error')).toContain('did not answer');
  });
});

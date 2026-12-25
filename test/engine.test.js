import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { LOCK_NAME, WRITTEN_AFTER_MS, backupTree, createEngine } from '../src/ext/engine.js';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings } from '../src/ext/store.js';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import { createFakeUpstash } from './fakes/upstash.js';
import { createFakeStorage } from './helpers/storage.js';

/** @import { BrowserNode } from '../src/ext/roots.js' */

/* A non-re-entrant mutex like a Web Lock: a nested request would deadlock. */
function createLock() {
  let tail = Promise.resolve();
  const names = [];
  let held = false;
  return {
    names,
    /* @template T @param {string} name @param {() => Promise<T>} fn @returns {Promise<T>} */
    request(name, fn) {
      names.push(name);
      if (held) throw new Error('lock is not re-entrant');
      const run = tail.then(async () => {
        held = true;
        try {
          return await fn();
        } finally {
          held = false;
        }
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

/*
 * One device: its browser, storage and engine, on a shared fake Upstash.
 * @param {ReturnType<typeof createFakeUpstash>} upstash
 * @param {'chrome' | 'firefox'} mode
 * @param {Partial<import('../src/ext/store.js').Settings>} [settings]
 */
async function device(upstash, mode, settings = {}) {
  const browser = createFakeBookmarks({ mode });
  const storage = createFakeStorage();
  await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: upstash.baseUrl, token: 'test-token', deviceName: mode, ...settings });
  const lock = createLock();
  const engine = createEngine({
    bookmarks: browser.api, storage, fetch: upstash.fetch, lock: (name, fn) => lock.request(name, fn),
  });
  const s = await loadSettings(storage);
  return { browser, storage, engine, lock, store: () => createExtStore(storage, s.endpoint, s.prefix) };
}

const roots = (mode) => (mode === 'chrome'
  ? { toolbar: '1', other: '2', mobile: '3' }
  : { toolbar: 'toolbar_____', other: 'unfiled_____', mobile: 'mobile______', menu: 'menu________' });

/* The synced roots as plain {title, url, children} trees, without ids. */
function shape(browser) {
  const top = browser.snapshot().children;
  /* @param {BrowserNode} n */
  const conv = (n) => (n.url !== undefined ? { n: n.title, u: n.url } : { n: n.title, c: (n.children ?? []).map(conv) });
  /* @param {string} id */
  const kids = (id) => (top.find((c) => c.id === id)?.children ?? []).map(conv);
  const r = roots(browser.mode);
  return { toolbar: kids(r.toolbar), other: kids(r.other) };
}

describe('engine', () => {
  it('stops without a command when not configured', async () => {
    const engine = createEngine({ bookmarks: createFakeBookmarks().api, storage: createFakeStorage(), lock: vi.fn() });
    expect(await engine.run('poll')).toEqual({ status: 'stopped', message: expect.stringMatching(/not configured/), commands: 0 });
  });

  it('first sync on an empty server pushes v1, under the lock, and keeps a backup', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'Example', url: 'https://example.com/' });
    const result = await a.engine.run('installed');
    expect(result).toMatchObject({ status: 'pushed', v: 1 });
    expect(a.lock.names).toEqual([LOCK_NAME]);
    expect(upstash.type('bookmarks:snap:1')).toBe('string');
    const { backup } = await a.storage.get('backup');
    expect(JSON.parse(backup.json)[0].id).toBe('0');
    expect(await a.store().getExt('pendingApply')).toBeNull();
  });

  it('two devices converge (Chrome and Firefox) and an idle run sends exactly one command', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    const folder = await b.browser.api.create({ parentId: 'toolbar_____', title: 'Folder' });
    await b.browser.api.create({ parentId: folder.id, title: 'B', url: 'https://b.example/' });

    expect((await a.engine.run('startup')).status).toBe('pushed');
    expect((await b.engine.run('startup')).status).toBe('pushed');
    expect((await a.engine.run('poll')).status).toBe('pulled');
    expect(shape(a.browser)).toEqual(shape(b.browser));
    expect(shape(a.browser).toolbar).toHaveLength(2);

    upstash.clearLog();
    const idle = await a.engine.run('poll');
    expect(idle).toMatchObject({ status: 'idle', commands: 1 });
    expect(upstash.log.map((e) => e.name)).toEqual(['ZSCORE']);
    expect((await b.engine.run('poll')).commands).toBe(1);
  });

  it('a debounce run forces dirty, so an edit is pushed even after dirty was cleared', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'New', url: 'https://new.example/' });
    await a.store().set('dirty', false);
    expect((await a.engine.run('poll')).status).toBe('idle');
    expect(await a.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 2 });
  });

  it('flags applying while it applies and clears it afterwards', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    const seen = [];
    b.browser.api.onCreated.addListener(() => void seen.push(b.engine.isApplying()));
    await b.engine.run('installed');
    expect(seen).toEqual([true]);
    expect(b.engine.isApplying()).toBe(false);
  });

  it('an aborted apply leaves pendingApply and base untouched, and the rerun converges without duplicates', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    for (const n of ['one', 'two', 'three']) await a.browser.api.create({ parentId: '1', title: n, url: `https://${n}.example/` });
    await a.engine.run('installed');
    await b.engine.run('installed');

    for (const n of ['four', 'five']) await a.browser.api.create({ parentId: '1', title: n, url: `https://${n}.example/` });
    await a.engine.run('debounce');
    b.browser.failNext({ method: 'create', match: ([d]) => d.title === 'five' });
    const failed = await b.engine.run('poll');
    expect(failed.status).toBe('stopped');
    expect(await b.store().getExt('pendingApply')).toMatchObject({ v: 2 });
    expect(await b.store().get('lastV')).toBe(1);

    expect((await b.engine.run('poll')).status).not.toBe('stopped');
    expect(await b.store().getExt('pendingApply')).toBeNull();
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(shape(b.browser).toolbar).toHaveLength(5);
  });

  it('a pending apply makes the next run skip the idle shortcut', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'X', url: 'https://x.example/' });
    await a.store().setExt('pendingApply', { v: 1, hash: 'h' });
    expect(await a.engine.run('poll')).toMatchObject({ status: 'pushed', v: 2 });
  });

  it('a pendingApply left by a worker killed after the apply finished is cleared by the next idle run', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'X', url: 'https://x.example/' });
    await a.engine.run('installed');
    await a.store().setExt('pendingApply', { v: 1, hash: 'h' });
    expect(await a.engine.run('poll')).toMatchObject({ status: 'idle', v: 1 });
    expect(await a.store().getExt('pendingApply')).toBeNull();
    expect(await a.store().get('dirty')).toBe(false);
  });

  it('stops with roots-changed when a pinned root vanishes', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.engine.run('installed');
    a.browser.vanish('3');
    await a.store().set('dirty', true);
    expect(await a.engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'roots-changed' });
  });

  it('a prefix change clears the old scope and the next run is a first sync on the new prefix', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    const oldStore = a.store();
    await oldStore.setExt('pendingApply', { v: 1, hash: 'h' });
    // Change the settings behind saveSettings' back: the engine's scope check still clears.
    await a.storage.set({ settings: { ...(await loadSettings(a.storage)), prefix: 'work:' } });
    expect(await a.engine.run('manual')).toMatchObject({ status: 'pushed', v: 1 });
    expect(upstash.type('work:snap:1')).toBe('string');
    expect(await oldStore.get('lastV')).toBe(0);
    expect(await oldStore.getExt('pendingApply')).toBeNull();
  });

  it('replace-local makes the local tree equal the remote one', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    const b = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    await b.browser.api.create({ parentId: 'toolbar_____', title: 'local only', url: 'https://local.example/' });
    const result = await b.engine.run('replace-local');
    expect(result.status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
  });

  it('logs conflicts in the conflict log', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    const b = await device(upstash, 'firefox');
    const mark = await a.browser.api.create({ parentId: 'toolbar_____', title: 'T', url: 'https://t.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    const [onB] = await b.browser.api.getChildren('toolbar_____');
    await a.browser.api.update(mark.id, { title: 'from A' });
    await b.browser.api.update(onB.id, { title: 'from B' });
    await a.engine.run('debounce');
    await b.engine.run('debounce');
    const log = await b.store().getExt('conflictLog');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ field: 'n', local: 'from B', remote: 'from A' });
  });

  it('holds a mass delete for confirmation, then applies it on the approve trigger', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    for (let i = 0; i < 60; i++) await a.browser.api.create({ parentId: '2', title: `n${i}`, url: `https://n${i}.example/` });
    await a.engine.run('installed');
    await b.engine.run('installed');
    for (const child of await a.browser.api.getChildren('2')) await a.browser.api.remove(child.id);
    const held = await a.engine.run('debounce');
    expect(held).toMatchObject({ status: 'stopped', stop: 'needs-confirm' });
    expect(await a.store().get('needsConfirm')).not.toBeNull();
    expect(await a.engine.run('approve')).toMatchObject({ status: 'pushed' });
    expect(await a.store().get('needsConfirm')).toBeNull();
    expect((await b.engine.run('poll')).status).toBe('pulled');
    expect(await b.browser.api.getChildren('2')).toEqual([]);
  });

  it('keeps a bookmark Chrome cannot sync (a place: URL) and never pushes or removes it', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'Smart', url: 'place:sort=8' });
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    expect((await a.engine.run('installed')).status).toBe('pushed');
    expect((await a.browser.api.getChildren('1')).map((c) => c.title)).toEqual(['Smart', 'A']);
    const b = await device(upstash, 'firefox');
    await b.engine.run('installed');
    expect(shape(b.browser).toolbar).toEqual([{ n: 'A', u: 'https://a.example/' }]);
    upstash.clearLog();
    await a.store().set('dirty', true);
    expect(await a.engine.run('poll')).toMatchObject({ status: 'idle', commands: 1 });
  });

  it('keeps a replace choice across a guard stop, so approving replaces instead of merging', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'shared', url: 'https://shared.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    for (let i = 0; i < 25; i++) await b.browser.api.create({ parentId: '2', title: `local${i}`, url: `https://l${i}.example/` });
    expect(await b.engine.run('replace-local')).toMatchObject({ status: 'stopped', stop: 'needs-confirm' });
    expect(await b.store().getExt('replaceMode')).toBe('replace-local');
    const approved = await b.engine.run('approve');
    expect(approved, JSON.stringify(approved)).toMatchObject({ status: 'pulled' });
    expect(await b.store().getExt('replaceMode')).toBeNull();
    expect(shape(b.browser)).toEqual(shape(a.browser));
    await a.engine.run('poll');
    expect(shape(a.browser).other).toEqual([]);
  });

  it('a worker dying mid-batch (idMap write lost) is resumed from the intent without duplicates', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    for (let i = 0; i < 5; i++) await a.browser.api.create({ parentId: 'toolbar_____', title: `n${i}`, url: `https://n${i}.example/` });
    await a.engine.run('installed');

    const b = await device(upstash, 'firefox');
    const set = b.storage.set;
    let dead = false;
    b.storage.set = async (items) => {
      if (dead || Object.keys(items).some((k) => k.endsWith(':idMap') && b.engine.isApplying())) {
        dead = true;
        throw new Error('worker killed');
      }
      return set(items);
    };
    expect((await b.engine.run('installed')).status).toBe('stopped');
    expect((await b.browser.api.getChildren('toolbar_____'))).toHaveLength(5);
    expect(await b.store().getExt('applyIntent')).toHaveLength(5);

    b.storage.set = set;
    const fresh = createEngine({ bookmarks: b.browser.api, storage: b.storage, fetch: upstash.fetch, lock: (n, fn) => fn() });
    expect((await fresh.run('startup')).status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(await b.store().getExt('applyIntent')).toBeNull();
    upstash.clearLog();
    await fresh.run('poll');
    expect(upstash.log.map((e) => e.name)).toEqual(['ZSCORE']);
  });

  it('resumes an interrupted first sync with duplicate-URL siblings without duplicating them', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    for (const title of ['dup', 'dup', 'dup', 'other']) {
      await a.browser.api.create({ parentId: '1', title, url: title === 'other' ? 'https://o.example/' : 'https://dup.example/' });
    }
    await a.engine.run('installed');
    const b = await device(upstash, 'chrome');
    await b.browser.api.create({ parentId: '1', title: 'dup', url: 'https://dup.example/' });
    let creates = 0;
    b.browser.failNext({ method: 'create', match: () => ++creates === 2 });
    expect((await b.engine.run('installed')).status).toBe('stopped');
    expect((await b.engine.run('poll')).status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(shape(b.browser).toolbar).toHaveLength(4);
    await a.engine.run('poll');
    expect(shape(a.browser).toolbar).toHaveLength(4);
  });

  it('records the Chrome menu placeholder in idMap, so re-picking the roots keeps the menu items in Menu', async () => {
    const upstash = createFakeUpstash();
    const ff = await device(upstash, 'firefox');
    const cr = await device(upstash, 'chrome');
    for (const n of ['m1', 'm2']) await ff.browser.api.create({ parentId: 'menu________', title: n, url: `https://${n}.example/` });
    await ff.engine.run('installed');
    expect(await cr.engine.run('installed')).toMatchObject({ status: 'pulled', v: 1 });
    const pinned = await cr.store().getExt('pinned');
    const idMap = await cr.store().getExt('idMap');
    expect(pinned.menu).not.toBeNull();
    expect(idMap.byGid.get('menu')).toBe(pinned.menu);
    expect(idMap.byLocal.get(pinned.menu)).toBe('menu');

    // The user picks the roots again (as after roots-changed): pinned is cleared.
    await cr.store().setExt('pinned', null);
    await cr.store().set('dirty', true);
    expect(await cr.engine.run('manual')).toMatchObject({ status: 'idle', v: 1 });
    expect((await cr.store().getExt('pinned')).menu).toBe(pinned.menu);
    const placeholders = (await cr.browser.api.getChildren('2')).filter((n) => n.title === 'Bookmarks Menu');
    expect(placeholders).toHaveLength(1);
    expect(await ff.engine.run('poll')).toMatchObject({ status: 'idle', v: 1 });
    expect((await ff.browser.api.getChildren('menu________')).map((n) => n.title)).toEqual(['m1', 'm2']);
  });

  it('a deleted placeholder is recreated and recorded in idMap in place of the old one', async () => {
    const upstash = createFakeUpstash();
    const ff = await device(upstash, 'firefox');
    const cr = await device(upstash, 'chrome');
    await ff.browser.api.create({ parentId: 'menu________', title: 'm1', url: 'https://m1.example/' });
    await ff.engine.run('installed');
    await cr.engine.run('installed');
    const old = (await cr.store().getExt('pinned')).menu;
    await cr.browser.api.removeTree(old);
    // A new node makes the run build matching pools while idMap holds the root-key entry.
    await cr.browser.api.create({ parentId: '1', title: 'new', url: 'https://new.example/' });
    expect(await cr.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 2 });
    await ff.browser.api.create({ parentId: 'menu________', title: 'm2', url: 'https://m2.example/' });
    expect(await ff.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 3 });
    expect(await cr.engine.run('poll')).toMatchObject({ status: 'pulled', v: 3 });
    const idMap = await cr.store().getExt('idMap');
    const now = (await cr.store().getExt('pinned')).menu;
    expect(now).not.toBe(old);
    expect(idMap.byGid.get('menu')).toBe(now);
    expect(idMap.byLocal.has(old)).toBe(false);
    expect([...idMap.byGid.values()].filter((id) => id === now)).toHaveLength(1);
    expect((await ff.browser.api.getChildren('toolbar_____')).map((n) => n.title)).toEqual(['new']);
  });

  it('refreshes the stored backup before a replace', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    const first = (await a.storage.get('backup')).backup;
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'added later', url: 'https://later.example/' });
    await a.engine.run('replace-remote');
    const second = (await a.storage.get('backup')).backup;
    expect(first.json).not.toContain('https://later.example/');
    expect(second.json).toContain('https://later.example/');
  });

  it('keeps the old-epoch versions of a won epoch change for a confirmed deletion', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'x', url: 'https://x.example/' });
    await a.engine.run('debounce');
    expect(await a.store().getExt('staleVersions')).toBeNull();
    const res = await a.engine.run('epoch-change', { epochChange: { enc: 'aes-gcm', passphrase: 'not a real passphrase' } });
    expect(res).toMatchObject({ status: 'pushed', v: 3, staleVersions: [1, 2] });
    expect(await a.store().getExt('staleVersions')).toEqual([1, 2]);
  });

  it('stops with no-access, not a backoff, when a network error meets a revoked host permission', async () => {
    const upstash = createFakeUpstash();
    const browser = createFakeBookmarks({ mode: 'firefox' });
    const storage = createFakeStorage();
    await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: upstash.baseUrl, token: 'test-token' });
    let granted = true;
    const hasAccess = vi.fn(async () => granted);
    const failing = async () => {
      throw new TypeError('Failed to fetch');
    };
    const engine = createEngine({ bookmarks: browser.api, storage, fetch: failing, lock: (_n, fn) => fn(), hasAccess });
    expect(await engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(hasAccess).toHaveBeenCalledWith(`${new URL(upstash.baseUrl).origin}/*`);
    granted = false;
    expect(await engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'no-access', message: expect.stringMatching(/Save/) });
  });

  it('backupTree returns the full getTree JSON', async () => {
    const browser = createFakeBookmarks({ mode: 'firefox' });
    const json = await backupTree(browser.api);
    expect(JSON.parse(json)[0].id).toBe('root________');
  });
});

describe('a browser killed before it wrote its bookmarks', () => {
  /*
   * A device whose browser session, clock and disk the test controls.
   * `restart` starts a new session; with a `restore` function the bookmarks
   * go back to what was on disk, while storage keeps everything.
   */
  async function killable(upstash, mode) {
    const dev = await device(upstash, mode);
    let session = 'first';
    let time = 1_000_000;
    const start = () => {
      const lock = createLock();
      dev.engine = createEngine({
        bookmarks: dev.browser.api, storage: dev.storage, fetch: upstash.fetch, lock: (name, fn) => lock.request(name, fn),
        session: async () => session, now: () => time,
      });
    };
    start();
    return Object.assign(dev, {
      wait: (ms) => void (time += ms),
      async restart(restore) {
        restore?.();
        // A real restart takes longer than the clock's resolution.
        await new Promise((resolve) => setTimeout(resolve, 3));
        session += '+';
        start();
      },
      restartWorker: start,
    });
  }
  const add = (dev, title, parentId = roots(dev.browser.mode).toolbar) =>
    dev.browser.api.create({ parentId, title, url: `https://${title}.example/` });
  const names = (dev) => shape(dev.browser).toolbar.map((n) => n.n);

  /* `dev` and `other` in sync with "old". */
  async function pair(mode) {
    const upstash = createFakeUpstash();
    const dev = await killable(upstash, mode);
    const other = await device(upstash, 'firefox');
    await add(dev, 'old');
    await dev.engine.run('manual');
    await other.engine.run('manual');
    dev.wait(WRITTEN_AFTER_MS);
    await dev.engine.dropWritten();
    expect(await dev.store().getExt('unwritten')).toBeNull();
    return { upstash, dev, other };
  }

  for (const mode of ['chrome', 'firefox']) {
    it(`${mode}: pulled bookmarks come back, and the next edit deletes nothing`, async () => {
      const { dev, other } = await pair(mode);
      await add(other, 'one');
      await add(other, 'two');
      await other.engine.run('debounce');
      const restore = dev.browser.writeToDisk();
      expect(await dev.engine.run('poll')).toMatchObject({ status: 'pulled', v: 2 });
      await dev.restart(restore);
      expect(names(dev)).toEqual(['old']);
      // The first edit after the restart may get the local id of a lost bookmark.
      await add(dev, 'mine');
      expect((await dev.engine.run('startup')).status).toBe('pushed');
      await other.engine.run('poll');
      expect(names(dev).sort()).toEqual(['mine', 'old', 'one', 'two']);
      expect(shape(other.browser)).toEqual(shape(dev.browser));
    });

    it(`${mode}: an edit that was synced but not written comes back`, async () => {
      const { dev, other } = await pair(mode);
      const restore = dev.browser.writeToDisk();
      await add(dev, 'mine');
      expect((await dev.engine.run('debounce')).status).toBe('pushed');
      await dev.restart(restore);
      expect(await dev.engine.run('startup')).toMatchObject({ status: 'pulled', v: 2 });
      expect(names(dev)).toEqual(['old', 'mine']);
      await other.engine.run('poll');
      expect(names(other)).toEqual(['old', 'mine']);
    });

    it(`${mode}: when everything was written, going back changes and duplicates nothing`, async () => {
      const { upstash, dev, other } = await pair(mode);
      const folder = await other.browser.api.create({ parentId: 'toolbar_____', title: 'F' });
      for (const title of ['same', 'same', 'x']) await add(other, title, folder.id);
      for (let i = 0; i < 2; i++) await other.browser.api.create({ parentId: folder.id, type: 'separator' });
      await add(other, 'menu-item', 'menu________');
      await other.engine.run('debounce');
      await dev.engine.run('poll');
      const before = dev.browser.snapshot();
      const server = upstash.dump()['bookmarks:snap:2'];
      await dev.restart();
      expect(await dev.engine.run('startup')).toMatchObject({ status: 'idle', v: 2 });
      expect(dev.browser.snapshot()).toEqual(before);
      expect(upstash.dump()['bookmarks:snap:2']).toBe(server);
      dev.wait(WRITTEN_AFTER_MS);
      expect(await dev.engine.run('poll')).toMatchObject({ status: 'idle', v: 2 });
      expect(await dev.engine.run('debounce')).toMatchObject({ status: 'idle', v: 2 });
    });
  }

  for (const mode of ['chrome', 'firefox']) {
    /* The browser wrote everything, was closed, and starts again; `whileClosed` runs in between. */
    async function closed(edit, whileClosed) {
      const { dev, other } = await pair(mode);
      const folder = await other.browser.api.create({ parentId: 'toolbar_____', title: 'Work' });
      const page = await add(other, 'page');
      await other.engine.run('debounce');
      await dev.engine.run('poll');
      const toolbar = () => dev.browser.snapshot().children.find((c) => c.id === roots(mode).toolbar).children;
      await edit?.(dev, (title) => toolbar().find((n) => n.title === title).id);
      await dev.restart();
      await whileClosed?.(other, folder, page);
      if (whileClosed) await other.engine.run('debounce');
      await dev.engine.run('startup');
      await dev.engine.run('debounce');
      await other.engine.run('poll');
      expect(shape(dev.browser)).toEqual(shape(other.browser));
      return shape(dev.browser).toolbar;
    }

    it(`${mode}: what another device deletes meanwhile stays deleted`, async () => {
      const left = await closed(null, (other, _folder, page) => other.browser.api.remove(page.id));
      expect(left.map((n) => n.n)).toEqual(['old', 'Work']);
    });

    it(`${mode}: what another device moves meanwhile is in one place`, async () => {
      const left = await closed(null, (other, folder, page) => other.browser.api.move(page.id, { parentId: folder.id }));
      expect(left).toMatchObject([{ n: 'old' }, { n: 'Work', c: [{ n: 'page' }] }]);
      expect(left).toHaveLength(2);
    });

    it(`${mode}: an edit made just before closing is kept`, async () => {
      const left = await closed(async (dev, idOf) => {
        await dev.browser.api.update(idOf('Work'), { title: 'Job' });
        await dev.browser.api.remove(idOf('old'));
      });
      expect(left.map((n) => n.n)).toEqual(['Job', 'page']);
    });

    it(`${mode}: a pulled deletion, rename and new order that were lost are done again`, async () => {
      const { dev, other } = await pair(mode);
      for (const title of ['a', 'b', 'c']) await add(other, title);
      await other.engine.run('debounce');
      await dev.engine.run('poll');
      dev.wait(WRITTEN_AFTER_MS);
      await dev.engine.dropWritten();
      const toolbar = () => other.browser.snapshot().children.find((c) => c.id === 'toolbar_____').children;
      const idOf = (title) => toolbar().find((n) => n.title === title).id;
      const steps = [
        () => other.browser.api.remove(idOf('old')),
        () => other.browser.api.update(idOf('a'), { title: 'A' }),
        () => other.browser.api.move(idOf('c'), { index: 0 }),
      ];
      for (const step of steps) {
        await step();
        await other.engine.run('debounce');
        const restore = dev.browser.writeToDisk();
        await dev.engine.run('poll');
        const wanted = shape(dev.browser);
        await dev.restart(restore);
        expect(shape(dev.browser)).not.toEqual(wanted);
        await add(dev, `edit${steps.indexOf(step)}`);
        await dev.engine.run('startup');
        await other.engine.run('poll');
        expect(shape(dev.browser)).toEqual(shape(other.browser));
        dev.wait(WRITTEN_AFTER_MS);
        await dev.engine.dropWritten();
      }
      expect(names(dev).filter((n) => !n.startsWith('edit'))).toEqual(['c', 'A', 'b']);
      expect(names(dev).filter((n) => n.startsWith('edit'))).toHaveLength(3);
    });
  }

  it('Chrome: a lost menu folder is made again', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'menu-item', 'menu________');
    await other.engine.run('debounce');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('poll');
    const wanted = shape(dev.browser);
    await dev.restart(restore);
    await dev.engine.run('startup');
    expect(shape(dev.browser)).toEqual(wanted);
    await add(dev, 'mine');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    const menu = other.browser.snapshot().children.find((c) => c.id === 'menu________');
    expect(menu.children.map((n) => n.title)).toEqual(['menu-item']);
    expect(shape(other.browser).other).toEqual([]);
  });

  it('Chrome: a node that gets the id of the lost menu folder is not taken for it', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'menu-item', 'menu________');
    await other.engine.run('debounce');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('poll');
    // The menu is empty again, and the first node the next session creates is a folder.
    const menu = () => other.browser.snapshot().children.find((c) => c.id === 'menu________').children;
    await other.browser.api.remove(menu()[0].id);
    await other.browser.api.create({ parentId: 'toolbar_____', title: 'Folder' });
    await other.engine.run('debounce');
    await dev.engine.run('poll');
    await dev.restart(restore);
    await dev.engine.run('startup');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    expect(names(dev)).toEqual(['old', 'Folder']);
    expect(names(other)).toEqual(['old', 'Folder']);
  });

  it('two applies in a row go back to before the first', async () => {
    const { dev, other } = await pair('chrome');
    const restore = dev.browser.writeToDisk();
    for (const title of ['one', 'two']) {
      await add(other, title);
      await other.engine.run('debounce');
      await dev.engine.run('poll');
    }
    await dev.restart(restore);
    await dev.engine.run('startup');
    expect(names(dev)).toEqual(['old', 'one', 'two']);
  });

  it('the wait starts when a long apply ends', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'one');
    await other.engine.run('debounce');
    const unhook = dev.browser.beforeCall((method) => void (method === 'create' && dev.wait(WRITTEN_AFTER_MS)));
    await dev.engine.run('poll');
    unhook();
    await dev.engine.dropWritten();
    expect(await dev.store().getExt('unwritten')).not.toBeNull();
  });

  it('a first sync is done again', async () => {
    const upstash = createFakeUpstash();
    const other = await device(upstash, 'firefox');
    await add(other, 'one');
    await other.engine.run('manual');
    const dev = await killable(upstash, 'chrome');
    await add(dev, 'old');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('manual');
    await dev.restart(restore);
    await dev.engine.run('startup');
    await other.engine.run('poll');
    expect(names(dev).sort()).toEqual(['old', 'one']);
    expect(shape(other.browser)).toEqual(shape(dev.browser));
  });

  it('a lost "replace local" is finished, without touching bookmarks added since', async () => {
    const { upstash, dev } = await pair('chrome');
    await add(dev, 'unwanted');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('replace-local');
    expect(names(dev)).toEqual(['old']);
    await dev.restart(restore);
    expect(names(dev)).toEqual(['old', 'unwanted']);
    for (let i = 0; i < 15; i++) await add(dev, `since${i}`);
    expect(await dev.engine.run('startup')).toMatchObject({ status: 'pushed', v: 2 });
    expect(names(dev)).toEqual(['old', ...Array.from({ length: 15 }, (_, i) => `since${i}`)]);
    expect(upstash.dump()['bookmarks:head']).toEqual({ h: 2 });
  });

  it('a written "replace local" is not repeated over bookmarks added since', async () => {
    const { dev, other } = await pair('chrome');
    await add(dev, 'unwanted');
    await dev.engine.run('replace-local');
    await add(dev, 'n1');
    await dev.engine.run('debounce');
    await add(dev, 'n2');
    await dev.restart();
    await dev.engine.run('startup');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    expect(names(dev)).toEqual(['old', 'n1', 'n2']);
    expect(names(other)).toEqual(['old', 'n1', 'n2']);
  });

  it('"replace local" that stopped right after a push is still a replace after a restart', async () => {
    const { upstash, dev } = await pair('chrome');
    await add(dev, 'pushed');
    await dev.engine.run('debounce');
    await add(dev, 'junk');
    upstash.addFault({ kind: 'fail-request', match: () => true });
    expect(await dev.engine.run('replace-local')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    await dev.restart();
    await dev.engine.run('startup');
    expect(names(dev)).toEqual(['old', 'pushed']);
  });

  it('a bookmark that gets the id of a lost one is not taken for it when the commit reply was lost', async () => {
    const { upstash, dev, other } = await pair('chrome');
    const restore = dev.browser.writeToDisk();
    await add(dev, 'mine');
    upstash.addFault({ kind: 'drop-reply', match: (req) => req.endpoint === 'multi-exec' });
    expect(await dev.engine.run('debounce')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    await dev.restart(restore);
    await add(dev, 'after');
    await dev.engine.run('startup');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    expect(names(dev).sort()).toEqual(['after', 'mine', 'old']);
    expect(names(other).sort()).toEqual(['after', 'mine', 'old']);
  });

  it('an encryption change is not taken for a broken chain', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'one');
    await other.engine.run('epoch-change', { epochChange: { enc: 'none' } });
    const restore = dev.browser.writeToDisk();
    expect(await dev.engine.run('poll')).toMatchObject({ status: 'pulled', v: 2 });
    await dev.restart(restore);
    expect(await dev.engine.run('startup')).toMatchObject({ status: 'pulled', v: 2 });
  });

  it('a bookmark that a sync brought back over a local deletion is not deleted when that write is lost', async () => {
    const { dev, other } = await pair('chrome');
    const idOf = (d) => d.browser.snapshot().children.find((c) => c.id === roots(d.browser.mode).toolbar).children[0].id;
    await dev.browser.api.remove(idOf(dev));
    await other.browser.api.update(idOf(other), { title: 'edited' });
    await other.engine.run('debounce');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('debounce');
    expect(names(dev)).toEqual(['edited']);
    await dev.restart(restore);
    expect(names(dev)).toEqual([]);
    await dev.engine.run('startup');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    expect(names(dev)).toEqual(['edited']);
    expect(names(other)).toEqual(['edited']);
  });

  /* `other` deletes "z" and `dev` pulls that; the write is lost, unless `then` says more. */
  async function lostRemoval(then) {
    const { dev, other } = await pair('chrome');
    const z = await add(other, 'z');
    await other.engine.run('debounce');
    await dev.engine.run('poll');
    dev.wait(WRITTEN_AFTER_MS);
    await dev.engine.dropWritten();
    await other.browser.api.remove(z.id);
    await other.engine.run('debounce');
    const restore = dev.browser.writeToDisk();
    await dev.engine.run('poll');
    expect(names(dev)).toEqual(['old']);
    await then?.(dev);
    await dev.restart(restore);
    expect(names(dev)).toEqual(['old', 'z']);
    return { dev, other };
  }

  it('a lost removal is done again after a "replace local" within the wait', async () => {
    const { dev, other } = await lostRemoval((d) => d.engine.run('replace-local'));
    await dev.engine.run('startup');
    await dev.engine.run('debounce');
    await other.engine.run('poll');
    expect(names(dev)).toEqual(['old']);
    expect(names(other)).toEqual(['old']);
  });

  it('a bookmark whose removal was lost survives when the user edits it before the first sync', async () => {
    const { dev, other } = await lostRemoval();
    const z = dev.browser.snapshot().children.find((c) => c.id === '1').children[1];
    await dev.browser.api.update(z.id, { title: 'kept' });
    await dev.engine.run('startup');
    await other.engine.run('poll');
    expect(names(dev)).toEqual(['old', 'kept']);
    expect(names(other)).toEqual(['old', 'kept']);
  });

  it('deleting one new bookmark just before closing does not bring back another deleted elsewhere', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'p');
    const q = await add(other, 'q');
    await other.engine.run('debounce');
    await dev.engine.run('poll');
    const toolbar = dev.browser.snapshot().children.find((c) => c.id === '1').children;
    await dev.browser.api.remove(toolbar.find((n) => n.title === 'p').id);
    await dev.restart();
    await other.browser.api.remove(q.id);
    await other.engine.run('debounce');
    await dev.engine.run('startup');
    await other.engine.run('poll');
    expect(names(dev)).not.toContain('q');
    expect(names(other)).not.toContain('q');
  });

  it('a menu folder made while the clock was ahead stays the menu folder after a restart', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      const { dev, other } = await pair('chrome');
      await add(other, 'menu-item', 'menu________');
      await other.engine.run('debounce');
      const real = Date.now();
      clock.mockReturnValue(real + 7 * 3_600_000);
      await dev.engine.run('poll');
      clock.mockReturnValue(real);
      dev.wait(WRITTEN_AFTER_MS);
      await dev.engine.dropWritten();
      await add(dev, 'later');
      await dev.engine.run('debounce');
      await dev.restart();
      await dev.engine.run('debounce');
      await other.engine.run('poll');
      const menu = other.browser.snapshot().children.find((c) => c.id === 'menu________');
      expect(menu.children.map((n) => n.title)).toEqual(['menu-item']);
      expect(shape(other.browser).other).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('a worker restart in the same browser session goes back to nothing', async () => {
    const { dev, other } = await pair('chrome');
    await add(other, 'one');
    await other.engine.run('debounce');
    await dev.engine.run('poll');
    dev.restartWorker();
    expect(await dev.engine.run('poll')).toMatchObject({ status: 'idle', commands: 1 });
    await dev.engine.dropWritten();
    expect(await dev.store().getExt('unwritten')).not.toBeNull();
    dev.wait(WRITTEN_AFTER_MS);
    await dev.engine.dropWritten();
    expect(await dev.store().getExt('unwritten')).toBeNull();
  });
});

describe('a profile started again by another device', () => {
  it('stops the old device; "rejoin" then merges both without a deletion', async () => {
    const upstash = createFakeUpstash();
    const old = await device(upstash, 'chrome');
    await old.browser.api.create({ parentId: '1', title: 'old', url: 'https://old.example/' });
    await old.engine.run('manual');
    for (const key of ['meta', 'head', 'devices', 'snap:1']) upstash.admin(['DEL', `bookmarks:${key}`]);
    const fresh = await device(upstash, 'firefox');
    await fresh.engine.run('manual');
    await fresh.browser.api.create({ parentId: 'toolbar_____', title: 'new', url: 'https://new.example/' });
    await fresh.engine.run('debounce');

    expect(await old.engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'replaced' });
    expect(shape(old.browser).toolbar.map((n) => n.n)).toEqual(['old']);
    expect(await old.engine.run('rejoin')).toMatchObject({ status: 'pushed', v: 3 });
    expect(JSON.stringify((await old.storage.get('backup')).backup)).toContain('old.example');
    await fresh.engine.run('poll');
    expect(shape(old.browser).toolbar.map((n) => n.n).sort()).toEqual(['new', 'old']);
    expect(shape(fresh.browser)).toEqual(shape(old.browser));
  });
});

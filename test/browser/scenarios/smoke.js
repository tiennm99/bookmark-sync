/* Chromium creates a profile with a few bookmarks; Firefox joins the same prefix and gets them. */
import assert from 'node:assert/strict';

const EXPECTED = {
  toolbar: [
    { title: 'Example home', url: 'https://example.com/' },
    {
      title: 'Projects',
      children: [
        { title: 'Docs', url: 'https://example.com/docs?a=1&b=2' },
        { title: 'Nested', children: [{ title: 'Deep page', url: 'https://example.com/deep#part' }] },
      ],
    },
  ],
  other: [{ title: 'Đọc sau: Tiếng Việt có dấu', url: 'https://example.com/ti%E1%BA%BFng-vi%E1%BB%87t' }],
};

export default async function smoke(h) {
  const prefix = h.prefix();
  const chromium = await h.step('start Chromium', () => h.launch('chromium'));
  const firefox = await h.step('start Firefox', () => h.launch('firefox'));

  await h.step('both show the homepage and how to report a problem', async () => {
    for (const d of [chromium, firefox]) {
      const page = await d.page.evaluate(() => ({
        manifest: (globalThis.browser ?? globalThis.chrome).runtime.getManifest(),
        links: [...document.querySelectorAll('section[aria-labelledby="help-h"] a')].map((a) => a.href),
      }));
      const home = page.manifest.homepage_url;
      assert.equal(home, 'https://github.com/tiennm99/bookmark-sync');
      assert.equal(page.links[0], home);
      const report = new URL(page.links.at(-1));
      assert.ok(report.href.startsWith(`${home}/issues/new?`));
      assert.equal(report.searchParams.get('version'), page.manifest.version);
      assert.match(report.searchParams.get('browser'), d.kind === 'firefox' ? /Firefox/ : /Chrome/);
      await d.page.evaluate(() => document.getElementById('help-h').scrollIntoView());
      await h.screenshot(d, 'help');
    }
  });

  await h.step('Chromium: connect through the options page', async () => {
    const saved = await chromium.configure({ prefix, deviceName: 'smoke-chromium', pollMinutes: 15 });
    assert.equal(saved.message, 'Saved.');
    assert.equal(saved.prompted, true);
    assert.equal(await chromium.hasAccess(), true);
    assert.equal(saved.status.started, false, 'nothing syncs before the first explicit sync');
  });
  await h.step('Chromium: first sync', async () => {
    for (const [root, nodes] of Object.entries(EXPECTED)) await chromium.add(root, nodes);
    const synced = await chromium.syncNow();
    assert.equal(synced.message, 'Sync finished.');
    assert.equal(synced.status.last.status, 'pushed');
    h.evidence('Chromium status', synced.status);
  });
  await h.step('Redis: the profile holds the Chromium tree', async () => {
    const keys = await h.redis.keys(prefix);
    h.evidence('keys', keys);
    assert.deepEqual(keys, ['meta', 'head', 'devices', 'snap:1'].map((s) => prefix + s));
    const { v, tree } = await h.storedTree(prefix);
    assert.equal(v, 1);
    await h.assertSameTree(tree, EXPECTED, { strict: true });
    const meta = await h.redis.meta(prefix);
    assert.equal(meta.app, 'bookmark-sync');
    assert.equal(meta.enc, 'none');
  });

  await h.step('Firefox: connect through the options page', async () => {
    const saved = await firefox.configure({ prefix, deviceName: 'smoke-firefox', pollMinutes: 15 });
    assert.equal(saved.message, 'Saved.');
    assert.equal(saved.prompted, true);
    assert.equal(await firefox.hasAccess(), true);
  });
  await h.step('Firefox: first sync pulls the bookmarks', async () => {
    const synced = await firefox.syncNow();
    assert.equal(synced.message, 'Sync finished.');
    h.evidence('Firefox status', synced.status);
    await h.assertSameTree(firefox, EXPECTED, { strict: true });
    await h.assertSameTree(chromium, firefox);
    h.evidence('Firefox tree', await firefox.tree());
  });
  await h.step('Redis: both devices are registered and nothing was rewritten', async () => {
    const devices = Object.values(await h.redis.devices(prefix));
    h.evidence('devices', devices);
    assert.deepEqual(devices.map((d) => `${d.name}/${d.kind}`).sort(), ['smoke-chromium/chrome', 'smoke-firefox/firefox']);
    assert.equal(await h.redis.head(prefix), 1);
  });
  await h.step('Firefox to Chromium: a menu folder and a separator', async () => {
    await firefox.add('menu', [
      { title: 'Menu folder', children: [{ title: 'In the menu', url: 'https://example.com/menu' }] },
      { separator: true },
    ]);
    assert.equal((await firefox.syncNow()).status.last.status, 'pushed');
    assert.equal((await chromium.syncNow()).status.last.status, 'pulled');
    // Chromium puts the menu in a folder under Other bookmarks and leaves the separator on the server.
    await h.assertSameTree(chromium, firefox);
    assert.equal((await chromium.tree()).menu.length, 1);
    const { v, tree } = await h.storedTree(prefix);
    assert.equal(v, 2);
    await h.assertSameTree(tree, firefox, { strict: true });
  });
  await h.screenshot(chromium, 'done');
  await h.screenshot(firefox, 'done');
}

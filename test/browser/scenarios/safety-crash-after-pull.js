/*
 * The browser is killed right after a finished pull, before it wrote the new
 * bookmarks to disk. The bookmarks it lost must come back, not be deleted everywhere.
 */
import assert from 'node:assert/strict';
import { pages, syncAs, titles } from './safety-shared.js';

async function check(h, browser, wait) {
  const kind = `${browser} after ${wait} ms`;
  const prefix = h.prefix(`safety-crash-${browser}`);
  const device = await h.launch(browser, { name: `killed-${browser}-${wait}` });
  const other = await h.launch('firefox', { name: `other-of-${browser}-${wait}` });
  await h.step(`${kind}: in sync, then the other device adds 10 bookmarks`, async () => {
    await device.add('toolbar', pages('old', 5));
    await device.configure({ prefix, deviceName: 'killed', pollMinutes: 15 });
    await syncAs(device, 'pushed');
    await other.configure({ prefix, deviceName: 'other', pollMinutes: 15 });
    await syncAs(other, 'pulled');
    await other.add('toolbar', pages('new', 10));
    await syncAs(other, 'pushed');
    await h.sleep(6000);
  });
  await h.step(`${kind}: pull, kill, start again`, async () => {
    await syncAs(device, 'pulled');
    assert.equal(titles(await device.tree()).length, 15);
    await h.sleep(wait);
    await device.restart({ crash: true });
    h.evidence(`${kind} after the restart`, { titles: titles(await device.tree()), lastV: (await device.status()).lastV });
    const again = await device.syncNow();
    h.evidence(`${kind} sync after the restart`, { message: again.message, last: again.status.last, titles: titles(await device.tree()) });
  });
  await h.step(`${kind}: the next edit does not delete the pulled bookmarks for everyone`, async () => {
    await device.add('toolbar', { title: 'my edit', url: 'https://example.com/my-edit' });
    await device.syncNow();
    const { v, tree } = await h.storedTree(prefix);
    h.evidence(`${kind} server`, { v, titles: titles(tree) });
    await syncAs(other, 'pulled');
    const kept = titles(await other.tree());
    h.evidence(`${kind} other device`, kept);
    for (const { title } of [...pages('old', 5), ...pages('new', 10), { title: 'my edit' }]) {
      assert.ok(kept.includes(title), `"${title}" is gone from the server and the other device; left: ${kept.join(', ')}`);
    }
  });
}

export default async function safetyCrashAfterPull(h) {
  await check(h, 'firefox', 0);
  // Chromium writes its bookmarks file about 2.5 s after a change, so this one is on disk.
  await check(h, 'chromium', 6000);
  await check(h, 'chromium', 0);
}

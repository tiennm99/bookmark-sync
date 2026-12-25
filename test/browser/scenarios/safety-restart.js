/* A browser restart, clean or killed, at rest or in the middle of a sync, needs no new setup and makes no duplicates. */
import assert from 'node:assert/strict';
import { countNodes, pages, syncAs, titles } from './safety-shared.js';

/* Resolves in the page as soon as the extension stores a value for a scoped field. */
const fieldWritten = (device, field) => device.page.evaluate((suffix) => new Promise((resolve) => {
  const { storage } = globalThis.browser ?? globalThis.chrome;
  storage.onChanged.addListener((changes) => {
    if (Object.entries(changes).some(([key, c]) => key.endsWith(`:${suffix}`) && c.newValue)) resolve(true);
  });
}), field);

/* Resolves as soon as the browser creates a bookmark with this URL. */
const bookmarkAppeared = (device, url) => device.page.evaluate((wanted) => new Promise((resolve) => {
  (globalThis.browser ?? globalThis.chrome).bookmarks.onCreated.addListener((_id, node) => {
    if (node.url === wanted) resolve(true);
  });
}), url);

/* Presses "Sync now" and kills the browser at the moment `signal` resolves. */
async function killDuringSync(device, signal) {
  const reached = signal();
  await device.press('Sync now', { wait: false });
  await Promise.race([
    reached,
    new Promise((_, reject) => { setTimeout(() => reject(new Error(`${device.name}: the moment to kill never came`)), 60_000).unref(); }),
  ]);
  await device.restart({ crash: true });
}

const noDuplicates = (tree) => {
  const all = titles(tree);
  assert.equal(new Set(all).size, all.length, 'no bookmark appears twice');
};

export default async function safetyRestart(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });
  const pairs = [[a, b], [b, a]];

  await h.step('two devices in sync', async () => {
    await a.add('toolbar', [...pages('first', 5), { title: 'Folder', children: pages('inside', 5) }]);
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 1 });
    await syncAs(a, 'pushed');
    await b.configure({ prefix, deviceName: 'b', pollMinutes: 1 });
    await syncAs(b, 'pulled');
    await h.assertSameTree(a, b);
  });

  for (const [device, other] of pairs) {
    await h.step(`${device.name}: a normal restart keeps setup and bookmarks, and picks up what it missed`, async () => {
      const [id, before] = [await device.scoped('deviceId'), await device.tree()];
      const missed = { title: `missed by ${device.name}`, url: `https://example.com/missed/${device.kind}` };
      await device.restart({
        whileClosed: async () => {
          await other.add('other', missed);
          // The one-minute poll may push it first; the tree comparison below proves that it arrived.
          await syncAs(other, 'pushed', 'idle');
        },
      });
      const status = await device.status();
      assert.equal(status.configured, true);
      assert.equal(status.started, true);
      assert.equal(await device.scoped('deviceId'), id);
      // No button is pressed: the start-up run or the poll brings it.
      await h.waitForSameTree(device, other, { timeout: 150_000 });
      assert.equal(countNodes(await device.tree()), countNodes(before) + 1);
      noDuplicates(await device.tree());
    });
    await h.step(`${device.name}: an edit after the restart syncs by itself`, async () => {
      await device.add('toolbar', { title: `edit on ${device.name}`, url: `https://example.com/edit/${device.kind}` });
      await h.waitForSameTree(device, other, { timeout: 240_000 });
      noDuplicates(await other.tree());
    });
  }
  assert.equal(Object.keys(await h.redis.devices(prefix)).length, 2, 'a restart registers no new device');

  for (const [device, other] of pairs) {
    await h.step(`${device.name}: killed while its commit is on the way`, async () => {
      await device.add('other', pages(`push-${device.kind}`, 15));
      const wanted = await device.tree();
      await h.sleep(5000); // The browser has written its own bookmarks by now.
      await killDuringSync(device, () => fieldWritten(device, 'pendingCommit'));
      h.evidence('after the kill', { head: await h.redis.head(prefix), pendingCommit: await device.scoped('pendingCommit') });
      await syncAs(device, 'pushed', 'pulled', 'idle');
      await h.assertSameTree(device, wanted, { strict: true });
      await syncAs(other, 'pulled', 'idle');
      await h.assertSameTree(device, other);
      noDuplicates(await device.tree());
    });
  }

  for (const [device, other] of pairs) {
    await h.step(`${device.name}: killed while it applies 400 pulled bookmarks`, async () => {
      const batch = pages(`pull-${device.kind}`, 400);
      // Listening starts before the push, so a poll that pulls first is caught as well.
      const appeared = bookmarkAppeared(device, batch[250].url);
      await other.add('other', { title: `Batch for ${device.name}`, children: batch });
      await syncAs(other, 'pushed', 'idle');
      await killDuringSync(device, () => appeared);
      const partial = countNodes(await device.tree());
      const full = countNodes(await other.tree());
      h.evidence('nodes right after the kill', { partial, full, pendingApply: await device.scoped('pendingApply') });
      await syncAs(device, 'pushed', 'pulled', 'idle');
      await syncAs(device, 'pushed', 'pulled', 'idle');
      await syncAs(other, 'pulled', 'idle');
      await h.assertSameTree(device, other);
      noDuplicates(await device.tree());
      assert.equal(countNodes(await other.tree()), full, 'the other device lost and gained nothing');
    });
  }
}

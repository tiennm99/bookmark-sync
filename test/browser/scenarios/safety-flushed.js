/* The remote data disappears: every device stops, keeps its bookmarks, and can seed the server again. */
import assert from 'node:assert/strict';
import { pages, syncAs } from './safety-shared.js';

const FLUSHED = /lost its data/;

export default async function safetyFlushed(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });
  let tree;

  await h.step('two devices in sync at version 2', async () => {
    await a.add('toolbar', [...pages('kept', 6), { title: 'Folder', children: pages('inside', 4) }]);
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 1 });
    await syncAs(a, 'pushed');
    await b.configure({ prefix, deviceName: 'b', pollMinutes: 1 });
    await syncAs(b, 'pulled');
    await b.add('other', pages('late', 2));
    await syncAs(b, 'pushed');
    await syncAs(a, 'pulled', 'idle');
    await h.assertSameTree(a, b);
    tree = await a.tree();
  });
  await h.step('all keys are deleted: sync stops as flushed and nothing local is lost', async () => {
    h.evidence('deleted', await h.redis.deleteProfile(prefix));
    const stopped = await syncAs(a, 'flushed');
    assert.match(stopped.message, FLUSHED);
    h.evidence('Chromium', { status: stopped.ui.statusText, actions: stopped.ui.statusActions, badge: await a.badge() });
    // Firefox notices by its own poll.
    await b.waitForStatus((s) => s.last?.stop === 'flushed', { timeout: 150_000, what: 'the automatic stop' });
    await h.assertSameTree(a, tree, { strict: true });
    await h.assertSameTree(b, tree);
    assert.deepEqual(await h.redis.keys(prefix), []);
  });
  await h.step('an edit, automatic runs and a restart change neither side', async () => {
    await b.add('other', { title: 'added while flushed', url: 'https://example.com/while-flushed' });
    await a.restart();
    await h.sleep(90_000);
    assert.equal((await a.status()).last.stop, 'flushed');
    assert.equal((await b.status()).last.stop, 'flushed');
    await h.assertSameTree(a, tree, { strict: true });
    assert.deepEqual(await h.redis.keys(prefix), []);
  });
  await h.screenshot(a, 'flushed');
  await h.step('after a re-seed from one device, the other one asks, then merges', async () => {
    const seeded = await a.press('Re-seed the server from this device', { confirm: 'Yes, re-seed' });
    assert.equal(seeded.message, 'Server re-seeded.');
    assert.equal(await h.redis.head(prefix), 3);
    await h.assertSameTree((await h.storedTree(prefix)).tree, tree, { strict: true });
    const before = await b.tree();
    await syncAs(b, 'replaced');
    await h.assertSameTree(b, before, { strict: true });
    const joined = await b.press('Merge with the new profile', { confirm: 'Yes, merge' });
    assert.equal(joined.message, 'Merged with the new profile.');
    await syncAs(a, 'pulled', 'idle');
    await h.assertSameTree(a, b);
    assert.ok(await a.find({ title: 'added while flushed' }));
    tree = await a.tree();
  });
  await h.step('a missing or older head alone stops sync too', async () => {
    const v = await h.redis.head(prefix);
    await h.redis.cmd('DEL', `${prefix}head`);
    await syncAs(a, 'flushed');
    await h.redis.cmd('ZADD', `${prefix}head`, v - 1, 'h');
    await syncAs(b, 'flushed');
    await h.assertSameTree(a, tree, { strict: true });
    await h.assertSameTree(b, tree);
    // Putting the head back is enough to go on.
    await h.redis.cmd('ZADD', `${prefix}head`, v, 'h');
    await syncAs(a, 'idle');
    await syncAs(b, 'idle');
  });
}

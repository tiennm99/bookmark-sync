/*
 * The remote data disappears and a new device starts the profile again under the
 * same prefix, before an old device looks. The old device must keep its bookmarks,
 * stop, and join the new profile only when the user asks.
 */
import assert from 'node:assert/strict';
import { pages, syncAs, titles } from './safety-shared.js';

export default async function safetyReplaced(h) {
  const prefix = h.prefix();
  const old = await h.launch('chromium', { name: 'old-chromium' });
  const fresh = await h.launch('firefox', { name: 'fresh-firefox' });
  await h.step('the old device syncs 12 bookmarks, then the keys disappear', async () => {
    await old.add('toolbar', pages('old', 12));
    await old.configure({ prefix, deviceName: 'old', pollMinutes: 15 });
    await syncAs(old, 'pushed');
    await h.redis.deleteProfile(prefix);
  });
  const before = await old.tree();
  await h.step('a new device creates the profile again', async () => {
    await fresh.add('toolbar', pages('fresh', 2));
    await fresh.configure({ prefix, deviceName: 'fresh', pollMinutes: 15 });
    await syncAs(fresh, 'pushed');
    assert.equal(await h.redis.head(prefix), 1);
  });
  await h.step('recorded: the old device at the same version number', async () => {
    const result = await old.syncNow();
    h.evidence('same version, other profile', { message: result.message, last: result.status.last });
    await h.assertSameTree(old, before, { strict: true });
  });
  await h.step('the new profile passes the old version number: no old bookmark is deleted', async () => {
    await fresh.add('toolbar', pages('fresh-late', 1));
    await syncAs(fresh, 'pushed');
    const result = await old.syncNow();
    const after = await old.tree();
    h.evidence('old device', { message: result.message, last: result.status.last, titles: titles(after) });
    const left = titles(after).filter((t) => t.startsWith('old ')).length;
    assert.equal(left, 12, `${12 - left} of 12 local bookmarks were deleted`);
    assert.equal(result.status.last.stop, 'replaced');
  });
  await h.step('"Merge with the new profile" combines both on both devices', async () => {
    const result = await old.press('Merge with the new profile', { confirm: 'Yes, merge' });
    assert.ok(result.ok, result.message);
    await syncAs(fresh, 'pulled');
    await h.assertSameTree(old, fresh);
    assert.equal(titles(await old.tree()).length, 15);
  });
}

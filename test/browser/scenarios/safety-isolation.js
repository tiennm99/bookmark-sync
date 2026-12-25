/* Profiles under different prefixes never mix, nested prefixes included; a switch needs a first sync of its own. */
import assert from 'node:assert/strict';
import { backupOf, pages, syncAs, titles } from './safety-shared.js';

export default async function safetyIsolation(h) {
  const outer = h.prefix();
  // The worst nested name: its keys also start with the outer profile's snapshot prefix.
  const nested = `${outer}snap:`;
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });
  try {
    await h.step('two profiles, one nested in the other, are created side by side', async () => {
      await a.add('toolbar', pages('outer', 5));
      await a.configure({ prefix: outer, deviceName: 'a', pollMinutes: 1 });
      await syncAs(a, 'pushed');
      await b.add('toolbar', pages('nested', 4));
      await b.configure({ prefix: nested, deviceName: 'b', pollMinutes: 15 });
      const first = await syncAs(b, 'pushed');
      assert.equal(first.status.lastV, 1, 'the nested profile starts at version 1');
      assert.ok(titles(await b.tree()).every((t) => t.startsWith('nested')));
      for (const p of [outer, nested]) {
        assert.deepEqual(await h.redis.keys(p), ['meta', 'head', 'devices', 'snap:1'].map((s) => p + s));
      }
    });
    await h.step('commits on one side leave the other alone', async () => {
      await a.add('other', pages('outer-late', 2));
      await syncAs(a, 'pushed');
      await syncAs(b, 'idle');
      assert.deepEqual([await h.redis.head(outer), await h.redis.head(nested)], [2, 1]);
      await h.assertSameTree((await h.storedTree(outer)).tree, a, { strict: true });
      await h.assertSameTree((await h.storedTree(nested)).tree, b, { strict: true });
      const names = async (p) => Object.values(await h.redis.devices(p)).map((d) => d.name);
      assert.deepEqual([await names(outer), await names(nested)], [['a'], ['b']]);
    });

    const outerSnapshot = await h.redis.envelope(outer, 2);
    await h.step('after a prefix switch nothing syncs by itself', async () => {
      const saved = await a.configure({ prefix: nested });
      h.evidence('status text after the switch', saved.ui.statusText);
      assert.equal(saved.status.started, false);
      assert.equal(saved.status.lastV, 0);
      await a.add('toolbar', { title: 'edit after the switch', url: 'https://example.com/after-switch' });
      const before = await a.tree();
      // Longer than the debounce and one poll.
      await h.sleep(110_000);
      assert.equal((await a.status()).started, false);
      await h.assertSameTree(a, before, { strict: true });
      assert.equal(await h.redis.head(nested), 1);
      assert.equal(Object.keys(await h.redis.devices(nested)).length, 1);
    });
    await h.step('the explicit first sync merges, and the old profile keeps its data', async () => {
      const before = await a.tree();
      await syncAs(a, 'pushed');
      assert.equal(await h.redis.head(nested), 2);
      const merged = titles(await a.tree());
      h.evidence('titles after the first sync on the new prefix', merged);
      assert.deepEqual([...merged].sort(), [...titles(before), ...pages('nested', 4).map((p) => p.title)].sort());
      await h.assertSameTree(await backupOf(a, 'earlier'), before, { strict: true });
      await syncAs(b, 'pulled');
      await h.assertSameTree(a, b);
      assert.equal(await h.redis.head(outer), 2);
      assert.deepEqual(await h.redis.envelope(outer, 2), outerSnapshot);
    });
    await h.step('switching back needs a first sync again and makes no duplicates', async () => {
      const saved = await a.configure({ prefix: outer });
      assert.equal(saved.status.started, false);
      const before = await a.tree();
      await syncAs(a, 'pushed');
      await h.assertSameTree(a, before, { strict: true });
      assert.equal(await h.redis.head(outer), 3);
      assert.equal(await h.redis.head(nested), 2);
      const all = titles(await a.tree());
      assert.equal(new Set(all).size, all.length, 'no duplicate titles');
    });
  } finally {
    await Promise.all([a.close(), b.close()]).catch(() => {});
    h.evidence('nested cleanup', await h.redis.deleteProfile(nested));
  }
}

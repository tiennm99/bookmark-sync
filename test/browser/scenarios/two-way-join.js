/* Two devices that already hold different and overlapping bookmarks join one profile in merge mode. */
import assert from 'node:assert/strict';
import { assertConverged, brief, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect', () => startPair(h, 'join', pair, 15));

  await step('each device has its own bookmarks', async () => {
    await a.add('toolbar', [
      page('same'), { ...page('mixed'), title: 'title from A' },
      folder('Work', page('w1'), page('w2')),
      page('onlyA'), page('dup'), page('dup'),
    ]);
    await a.add('other', [page('o1')]);
    await b.add('toolbar', [
      page('onlyB'), page('same'), { ...page('mixed'), title: 'title from B' },
      folder('Work', page('w2'), page('w3'), folder('Sub', page('s1'))),
      page('dup'),
    ]);
    // The same URL in another folder is a bookmark of its own.
    await b.add('other', [page('o1'), page('o2'), page('onlyA')]);
  });
  const wanted = {
    toolbar: 'onlyB,same,title from A<mixed>,Work[w1,w2,w3,Sub[s1]],onlyA,dup,dup',
    other: 'o1,o2,onlyA',
  };

  await step('first sync of A, then B joins with a merge', async () => {
    const beforeA = await a.tree();
    assert.equal((await sync(a)).last.status, 'pushed');
    await h.assertSameTree(a, beforeA, { strict: true });
    const joined = await sync(b);
    note('B after joining', joined.last);
    assert.equal((await sync(a)).last.status, 'pulled');
  });
  await check('the union has every bookmark once, with the version in Redis winning', async () => {
    const { v, tree } = await assertConverged(h, prefix, a, b);
    note(`stored v${v}`, { toolbar: brief(tree.toolbar), other: brief(tree.other) });
    assert.equal(v, 2);
    for (const root of ['toolbar', 'other']) assert.equal(brief(tree[root]), wanted[root]);
  });
  await check('syncing again changes nothing', async () => {
    for (const d of [a, b, a]) assert.equal((await sync(d)).last.status, 'idle');
    assert.equal(await h.redis.head(prefix), 2);
  });

  // A new, empty profile that both devices start at the same moment.
  const second = h.prefix(`two-way-join2-${pair[0]}`);
  await step('both move to a new profile', async () => {
    for (const d of [a, b]) {
      assert.equal((await d.configure({ prefix: second })).message, 'Saved.');
      await d.clearBookmarks();
    }
    await a.add('toolbar', [page('both'), page('a1'), folder('Shared', page('sa'))]);
    await b.add('toolbar', [page('both'), page('b1'), folder('Shared', page('sb'))]);
  });
  await check('two first syncs at the same moment lose nothing', async () => {
    const replies = await Promise.all([a.syncNow(), b.syncNow()]);
    note('simultaneous first syncs', replies.map((r) => r.status.last));
    for (const d of [a, b, a]) await sync(d);
    const { v, tree } = await assertConverged(h, second, a, b);
    note(`stored v${v}`, brief(tree.toolbar));
    assert.deepEqual(tree.toolbar.map((n) => n.title).sort(), ['Shared', 'a1', 'b1', 'both']);
    assert.deepEqual(tree.toolbar.find((n) => n.children).children.map((n) => n.title).sort(), ['sa', 'sb']);
    assert.equal(v, 2);
  });
  await check('leaving the first profile did not change it', async () => {
    const { v, tree } = await h.storedTree(prefix);
    assert.equal(v, 2);
    assert.equal(brief(tree.toolbar), wanted.toolbar);
  });
  done();
});

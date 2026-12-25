/* One edit at a time, made on either device, synced to the other with Sync now. */
import assert from 'node:assert/strict';
import { assertConverged, brief, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

/* Third entry: a node the other device must change in place, not delete and create again. */
const EDITS = [
  ['add a bookmark', (d) => d.add('toolbar', page('added'), 1)],
  ['rename a bookmark', (d) => d.update({ title: 'p1' }, { title: 'p1 đổi tên' }), { url: page('p1').url }],
  ['change a URL', (d) => d.update({ title: 'p2' }, { url: page('p2-new').url }), { title: 'p2' }],
  ['move a bookmark to another folder', (d) => d.move({ title: 'p3' }, { parent: ['toolbar', 'F1'], index: 0 }), { title: 'p3' }],
  ['reorder to the front', (d) => d.move({ title: 'p4' }, { parent: 'toolbar', index: 0 }), { title: 'p4' }],
  ['reverse a folder', async (d) => {
    for (const title of ['f2', 'f3', 'f4']) await d.move({ title }, { parent: ['toolbar', 'F2'], index: 0 });
  }, { title: 'f1' }],
  ['delete a bookmark', (d) => d.remove({ title: 'p5' })],
  ['create nested folders', (d) => d.add(['toolbar', 'F1'], folder('N1', page('n1'), folder('N2', folder('N3', page('n3')), page('n2'))))],
  ['move a folder with its contents to another root', (d) => d.move({ title: 'N1' }, { parent: 'other', index: 0 }), { title: 'n3' }],
  ['rename a folder', (d) => d.update({ title: 'N2' }, { title: 'N2 renamed' }), { title: 'n2' }],
  ['lift a nested folder out, then delete its old parent', async (d) => {
    await d.move({ title: 'N3' }, { parent: 'toolbar', index: 2 });
    await d.remove({ title: 'N1' });
  }, { title: 'n3' }],
  ['delete a folder with its contents', (d) => d.remove({ title: 'F1' })],
];

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect', () => startPair(h, 'edits', pair, 15));

  for (const [from, to] of [[a, b], [b, a]]) {
    await step(`${from.name}: starting tree`, async () => {
      await from.clearBookmarks();
      await from.add('toolbar', [
        page('p1'), page('p2'), page('p3'), page('p4'), page('p5'),
        folder('F1', page('i1')), folder('F2', page('f1'), page('f2'), page('f3'), page('f4')),
      ]);
      await sync(from);
      await sync(to);
      await assertConverged(h, prefix, a, b);
    });
    for (const [name, edit, keeps] of EDITS) {
      await check(`${from.name} to ${to.name}: ${name}`, async () => {
        const head = await h.redis.head(prefix);
        const idBefore = keeps ? (await to.find(keeps)).id : null;
        await edit(from);
        const edited = await from.tree();
        await sync(from);
        const received = await sync(to);
        await h.assertSameTree(from, edited, { strict: true });
        const { v, tree } = await assertConverged(h, prefix, a, b);
        note(`v${v} ${name}`, `${brief(tree.toolbar)} | ${brief(tree.other)}`);
        assert.equal(v, head + 1, 'exactly one new version');
        assert.equal(received.lastV, v);
        if (keeps) assert.equal((await to.find(keeps)).id, idBefore, 'changed in place');
      });
    }
  }

  if (pair[2] === 'firefox') {
    await check('Chromium reorders around a separator it cannot show', async () => {
      await b.clearBookmarks();
      await b.add('toolbar', [page('s1'), { separator: true }, page('s2'), page('s3')]);
      await sync(b);
      await sync(a);
      await a.move({ title: 's3' }, { parent: 'toolbar', index: 0 });
      await sync(a);
      await sync(b);
      const { v, tree } = await assertConverged(h, prefix, a, b);
      const shown = brief((await b.tree()).toolbar);
      note(`the other browser after the reorder, v${v}`, shown);
      assert.equal(shown, 's3,s1,---,s2');
      assert.equal(brief(tree.toolbar), shown);
    });
    await check('Bookmarks Menu: an item goes both ways', async () => {
      await b.add('menu', folder('In menu', page('m1')));
      await sync(b);
      await sync(a);
      await a.add(['menu', 'In menu'], page('m2'));
      await a.move({ title: 's1' }, { parent: 'menu' });
      await sync(a);
      await sync(b);
      await assertConverged(h, prefix, a, b);
      const shown = brief((await b.tree()).menu);
      note('the menu on the other browser', shown);
      assert.equal(shown, 'In menu[m1,m2],s1');
    });
  }
  await check('no version is added once both are in sync', async () => {
    const head = await h.redis.head(prefix);
    for (const d of [a, b, a, b]) assert.equal((await sync(d)).last.status, 'idle');
    assert.equal(await h.redis.head(prefix), head);
  });
  done();
});

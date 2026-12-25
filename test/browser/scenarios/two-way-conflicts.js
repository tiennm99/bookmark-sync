/*
 * Both devices edit the same bookmarks before either syncs. Each case has a folder of its own, and
 * `first` commits before `second`, so by the conflict rules the version of `first` wins.
 */
import assert from 'node:assert/strict';
import { assertConverged, brief, childrenAt, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

const url = (path) => page(path).url;

/* Name, starting children, edit on first, edit on second, expected children, expected conflicts as [field, kept, lost]. */
const CASES = [
  ['renamed on both', [page('x')],
    (d, at) => d.update([...at, 'x'], { title: 'first' }), (d, at) => d.update([...at, 'x'], { title: 'second' }),
    'first<x>', [['n', 'first', 'second']]],
  ['renamed to the same title on both', [page('x')],
    (d, at) => d.update([...at, 'x'], { title: 'agreed' }), (d, at) => d.update([...at, 'x'], { title: 'agreed' }),
    'agreed<x>', []],
  ['URL changed on both', [page('x')],
    (d, at) => d.update([...at, 'x'], { url: url('u-first') }), (d, at) => d.update([...at, 'x'], { url: url('u-second') }),
    'x<u-first>', [['u', url('u-first'), url('u-second')]]],
  ['renamed on first, URL changed on second', [page('x')],
    (d, at) => d.update([...at, 'x'], { title: 'new title' }), (d, at) => d.update([...at, 'x'], { url: url('new-url') }),
    'new title<new-url>', []],
  ['edited on first, deleted on second', [page('x'), page('y')],
    (d, at) => d.update([...at, 'x'], { title: 'edited' }), (d, at) => d.remove([...at, 'x']),
    'edited<x>,y', []],
  ['deleted on first, edited on second', [page('x'), page('y')],
    (d, at) => d.remove([...at, 'x']), (d, at) => d.update([...at, 'x'], { url: url('kept') }),
    'x<kept>,y', []],
  ['deleted on first, untouched on second', [page('x'), page('y')],
    (d, at) => d.remove([...at, 'x']), (d, at) => d.update([...at, 'y'], { title: 'y2' }),
    'y2<y>', []],
  ['deleted on both', [page('x'), page('y')],
    (d, at) => d.remove([...at, 'x']), (d, at) => d.remove([...at, 'x']),
    'y', []],
  ['folder deleted on first, bookmark added inside on second', [page('p'), folder('D', page('k1'), page('k2')), page('q')],
    (d, at) => d.remove([...at, 'D']), (d, at) => d.add([...at, 'D'], page('fresh')),
    'p,fresh,q', []],
  ['bookmark added inside on first, folder deleted on second', [page('p'), folder('D', page('k1'), page('k2')), page('q')],
    (d, at) => d.add([...at, 'D'], page('fresh')), (d, at) => d.remove([...at, 'D']),
    'p,fresh,q', []],
  ['folder deleted on first, a child renamed on second', [page('p'), folder('D', page('k1'), page('k2')), page('q')],
    (d, at) => d.remove([...at, 'D']), (d, at) => d.update([...at, 'D', 'k2'], { title: 'k2 kept' }),
    'p,k2 kept<k2>,q', []],
  ['folder deleted on first, renamed on second', [page('p'), folder('D', page('k1'), page('k2'))],
    (d, at) => d.remove([...at, 'D']), (d, at) => d.update([...at, 'D'], { title: 'D kept' }),
    'p,D kept[k1,k2]', []],
  ['folder deleted on first, bookmark moved into it on second', [page('p'), folder('D', page('k1'))],
    (d, at) => d.remove([...at, 'D']), (d, at) => d.move([...at, 'p'], { parent: [...at, 'D'] }),
    'p', []],
  ['moved to different folders', [folder('P1'), folder('P2'), page('m')],
    (d, at) => d.move([...at, 'm'], { parent: [...at, 'P1'] }), (d, at) => d.move([...at, 'm'], { parent: [...at, 'P2'] }),
    'P1[m],P2[]', [['parent']]],
  ['moved on first, renamed on second', [folder('P1'), page('m')],
    (d, at) => d.move([...at, 'm'], { parent: [...at, 'P1'] }), (d, at) => d.update([...at, 'm'], { title: 'm2' }),
    'P1[m2<m>]', []],
  ['two folders moved into each other', [folder('X', page('x1')), folder('Y', page('y1'))],
    (d, at) => d.move([...at, 'X'], { parent: [...at, 'Y'] }), (d, at) => d.move([...at, 'Y'], { parent: [...at, 'X'] }),
    'Y[y1,X[x1]]', [['parent']]],
  ['added at the end on both', [page('k')],
    (d, at) => d.add(at, page('n-first')), (d, at) => d.add(at, page('n-second')),
    'k,n-second,n-first', []],
  // Content matching runs before the merge and pairs a new local node with a new remote one in the same
  // folder, so `second` adopts the bookmark of `first`; two-way-race.js shows when both copies stay.
  ['the same URL added to the same folder on both', [page('k')],
    (d, at) => d.add(at, page('twin')), (d, at) => d.add(at, page('twin')),
    'k,twin', []],
  ['the same URL added with different titles on both', [page('k')],
    (d, at) => d.add(at, { ...page('t'), title: 'by first' }), (d, at) => d.add(at, { ...page('t'), title: 'by second' }),
    'k,by first<t>', [['n', 'by first', 'by second']]],
  ['the same URL added to different folders on both', [folder('P1'), folder('P2')],
    (d, at) => d.add([...at, 'P1'], page('twin')), (d, at) => d.add([...at, 'P2'], page('twin')),
    'P1[twin],P2[twin]', []],
  ['a folder with the same title added on both', [page('k')],
    (d, at) => d.add(at, folder('New', page('from first'))), (d, at) => d.add(at, folder('New', page('from second'))),
    'k,New[from second,from first]', []],
  ['reordered on both', [page('1'), page('2'), page('3')],
    (d, at) => d.move([...at, '3'], { parent: at, index: 0 }), (d, at) => d.move([...at, '2'], { parent: at, index: 0 }),
    '3,1,2', []],
  ['added on first, reordered on second', [page('1'), page('2'), page('3')],
    (d, at) => d.add(at, page('4')), (d, at) => d.move([...at, '3'], { parent: at, index: 0 }),
    '3,4,1,2', []],
  ['reordered on first, deleted and renamed on second', [page('1'), page('2'), page('3')],
    (d, at) => d.move([...at, '3'], { parent: at, index: 0 }),
    async (d, at) => {
      await d.remove([...at, '1']);
      await d.update([...at, '2'], { title: 'two' });
    },
    '3,two<2>', []],
];

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect', () => startPair(h, 'conf', pair, 15));

  for (const [round, first, second] of [['R1', a, b], ['R2', b, a]]) {
    const at = (i) => ['toolbar', round, `case ${i + 1}`];
    const logged = {};
    await step(`${round}: both start from the same tree`, async () => {
      await first.add('toolbar', folder(round, ...CASES.map(([, start], i) => folder(`case ${i + 1}`, ...start))));
      await sync(first);
      await sync(second);
      await assertConverged(h, prefix, a, b);
      for (const d of [a, b]) logged[d.name] = (await d.status()).conflicts.length;
    });
    const head = await h.redis.head(prefix);
    await step(`${round}: both edit without a network, ${first.name} commits first`, async () => {
      // Without a network no automatic sync can come between the edits.
      a.offline();
      b.offline();
      for (const [i, [, , editFirst, editSecond]] of CASES.entries()) {
        await editFirst(first, at(i));
        await editSecond(second, at(i));
      }
      first.online();
      await sync(first);
      assert.equal(await h.redis.head(prefix), head + 1);
      second.online();
      await sync(second);
      await sync(first);
    });
    await check(`${round}: both devices and Redis hold the same tree after one version each`, async () => {
      const { v } = await assertConverged(h, prefix, a, b);
      assert.equal(v, head + 2);
      for (const d of [a, b]) assert.equal((await sync(d)).last.status, 'idle');
      assert.equal(await h.redis.head(prefix), head + 2);
    });
    const trees = [await a.tree(), await b.tree()];
    for (const [i, [name, , , , wanted]] of CASES.entries()) {
      await check(`${round}: ${name}`, async () => {
        const seen = trees.map((t) => brief(childrenAt(t, at(i))));
        note(`${round} ${name}`, seen[0]);
        assert.deepEqual(seen, [wanted, wanted]);
      });
    }
    await check(`${round}: only the second device logs the lost values`, async () => {
      const log = (await second.status()).conflicts.slice(logged[second.name]);
      note('conflict log', log);
      const wanted = CASES.flatMap(([, , , , , conflicts]) => conflicts);
      // A folder conflict names gids, so only its field is compared.
      const got = log.map((c) => (c.field === 'parent' ? [c.field] : [c.field, c.remote, c.local]));
      assert.deepEqual(got.map(String).sort(), wanted.map(String).sort());
      assert.equal((await first.status()).conflicts.length, logged[first.name]);
      const { conflicts } = await second.ui();
      note('conflict table on the options page', conflicts);
      assert.ok(conflicts.some((row) => row.join() === 'Title,x,first,second'));
    });
    await h.screenshot(second, `${round}-conflict-log`);
  }
  done();
});

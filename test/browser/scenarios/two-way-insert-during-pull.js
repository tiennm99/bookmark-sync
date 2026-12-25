/*
 * The user adds one bookmark to a folder while a pull is filling it. The order of the pulled
 * bookmarks must stay as it was on the device that made them.
 */
import assert from 'node:assert/strict';
import { assertConverged, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

const COUNT = 300;
/* Name, and the index of the bookmark the user adds; null adds none and undefined adds at the end. */
const CASES = [['nothing added', null], ['added at the end', undefined], ['added at the top', 0]];

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect', () => startPair(h, 'insert', pair, 15));
  await step('both start empty', async () => {
    await sync(a);
    await sync(b);
  });

  for (const [n, [name, index]] of CASES.entries()) {
    await check(name, async () => {
      const title = `Folder ${n}`;
      const wanted = Array.from({ length: COUNT }, (_, i) => `f${n}-${i}`);
      await a.add('toolbar', folder(title, ...wanted.map((t) => page(t))));
      await sync(a);
      const pulled = async () => (await b.tree()).toolbar.find((x) => x.title === title)?.children.length ?? 0;
      await b.press('Sync now', { wait: false });
      await h.waitFor(async () => (await pulled()) > 20, { every: 20, what: 'the pull to be half applied' });
      if (index !== null) await b.add(['toolbar', title], page('mine'), index);
      const at = await pulled();
      await h.waitFor(() => b.page.evaluate(() => [...document.querySelectorAll('button')].some((el) => el.textContent === 'Sync now' && !el.disabled)),
        { timeout: 120_000, what: 'the end of the sync' });
      for (const d of [b, a]) await sync(d);
      const { v, tree } = await assertConverged(h, prefix, a, b);
      const got = tree.toolbar.find((x) => x.title === title).children.map((x) => x.title);
      const others = got.filter((t) => t !== 'mine');
      const moved = others.flatMap((t, i) => (t === `f${n}-${COUNT - 1}` || others[i + 1] === `f${n}-${Number(t.split('-')[1]) + 1}`
        ? [] : [`${t} is at ${i}, followed by ${others[i + 1] ?? 'nothing'}`]));
      note(name, { v, bookmarksInFolderAtTheEdit: at, mineAt: got.indexOf('mine'), breaksInTheOrder: moved });
      assert.ok(at < COUNT, 'the edit came after the apply, so this proves nothing');
      assert.deepEqual([...others].sort(), [...wanted].sort(), 'nothing lost or doubled');
      assert.equal(got.length, COUNT + (index === null ? 0 : 1));
      assert.ok(others.every((t, i) => t === wanted[i]), `the order changed on both devices and in Redis: ${moved.join('; ')}`);
    });
  }
  done();
});

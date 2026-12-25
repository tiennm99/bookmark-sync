/* Real races: both devices sync at the same moment, and the user edits while a sync runs. */
import assert from 'node:assert/strict';
import { assertConverged, brief, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

const ROUNDS = 6;
const BIG = Array.from({ length: 400 }, (_, i) => `big ${i}`);

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect', () => startPair(h, 'race', pair, 15));
  await step('same starting tree', async () => {
    await a.add('toolbar', [page('contested'), folder('Shared')]);
    await sync(a);
    await sync(b);
  });

  await check(`${ROUNDS} rounds of simultaneous syncs lose nothing`, async () => {
    const wanted = [];
    for (let i = 1; i <= ROUNDS; i += 1) {
      for (const d of [a, b]) {
        await d.add(['toolbar', 'Shared'], page(`${d.name} ${i}`));
        wanted.push(`${d.name} ${i}`);
        await d.update({ url: page('contested').url }, { title: `${d.name} title ${i}` });
      }
      const replies = await Promise.all([a.syncNow(), b.syncNow()]);
      // A plain commit takes 5 or 6 commands; a run that lost the race and merged again takes more.
      note(`round ${i}`, replies.map(({ status: { last } }) => `${last.status} v${last.v} ${last.commands} commands`));
      for (const r of replies) assert.equal(r.message, 'Sync finished.', JSON.stringify(r.status.last));
      for (const d of [a, b, a]) await sync(d);
      const { tree } = await assertConverged(h, prefix, a, b);
      const shared = tree.toolbar.find((n) => n.title === 'Shared').children.map((n) => n.title);
      assert.deepEqual([...shared].sort(), [...wanted].sort());
      assert.equal(tree.toolbar.length, 2);
    }
  });

  await check('the same bookmark added on both, synced at the same moment', async () => {
    for (const d of [a, b]) await d.add('other', page('twin'));
    const replies = await Promise.all([a.syncNow(), b.syncNow()]);
    note('twin race', replies.map(({ status: { last } }) => `${last.status} v${last.v} ${last.commands} commands`));
    for (const d of [a, b, a]) await sync(d);
    const { tree } = await assertConverged(h, prefix, a, b);
    // Both got an id before the commits met, so both stay; one stays when the loser read the winner's version first.
    note('copies kept', tree.other.length);
    assert.ok(tree.other.length === 1 || tree.other.length === 2);
    assert.ok(tree.other.every((n) => n.title === 'twin'));
  });

  await check('edits made while a large pull is applied are kept', async () => {
    await a.add('toolbar', folder('Big', ...BIG.map((t) => page(t))));
    await a.update({ title: 'Shared' }, { title: 'Shared by A' });
    await sync(a);
    const applied = async () => (await b.tree()).toolbar.find((n) => n.title === 'Big')?.children.length ?? 0;
    await b.press('Sync now', { wait: false });
    await h.waitFor(async () => (await applied()) > 0, { every: 20, what: 'the start of the apply' });
    const during = [];
    for (let i = 0; i < 6; i += 1) {
      during.push(await applied());
      await b.add('toolbar', page(`while ${i}`));
      if (i === 1) await b.remove({ title: `${a.name} 1` });
      if (i === 2) await b.update({ title: `${b.name} 1` }, { title: 'renamed meanwhile' });
      // An edit inside the very folder that is being filled.
      if (i === 3) await b.add(['toolbar', 'Big'], page('inside Big'), 0);
    }
    // The page disables its buttons while the sync runs.
    await h.waitFor(() => b.page.evaluate(() => [...document.querySelectorAll('button')].some((el) => el.textContent === 'Sync now' && !el.disabled)),
      { timeout: 120_000, what: 'the end of the sync' });
    note('result of the sync that ran meanwhile', (await b.status()).last);
    note('bookmarks of the pull already applied at each edit', during);
    for (const d of [b, a, b, a]) await sync(d);
    const { v, tree } = await assertConverged(h, prefix, a, b);
    const shared = tree.toolbar.find((n) => n.title === 'Shared by A');
    note(`after the merge, v${v}`, `${tree.toolbar.map((n) => n.title)} | ${brief(shared.children)}`);
    const big = tree.toolbar.find((n) => n.title === 'Big').children.map((n) => n.title);
    note('place of the bookmark added inside the filled folder', big.indexOf('inside Big'));
    // Only loss and doubles count here; two-way-insert-during-pull.js checks the order.
    assert.deepEqual(big.filter((t) => t !== 'inside Big').sort(), [...BIG].sort());
    assert.equal(big.length, BIG.length + 1);
    const added = tree.toolbar.filter((n) => n.title.startsWith('while')).map((n) => n.title);
    assert.deepEqual(added.sort(), Array.from({ length: 6 }, (_, i) => `while ${i}`).sort());
    const titles = shared.children.map((n) => n.title);
    assert.ok(titles.includes('renamed meanwhile') && !titles.includes(`${a.name} 1`), String(titles));
    assert.equal(titles.length, ROUNDS * 2 - 1);
    assert.ok(during.some((n) => n > 0 && n < BIG.length), 'no edit fell inside the apply, so this proves nothing');
  });
  done();
});

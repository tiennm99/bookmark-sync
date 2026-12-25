/*
 * Nobody presses Sync now after the first sync: debounce, 1-minute polls, offline work, no ping-pong.
 * It needs about 25 minutes: set BSYNC_E2E_TIMEOUT_MINUTES=50.
 */
import assert from 'node:assert/strict';
import { assertConverged, brief, folder, forPairs, page, startPair, stepsOf, sync } from './two-way-common.js';

const seconds = (since) => Math.round((Date.now() - since) / 1000);
/* Read from storage, so that waiting does not wake the background. */
const versionOf = (d) => d.scoped('lastV');

export default (h) => forPairs(async (pair) => {
  const { step, check, note, done } = stepsOf(h, pair[0]);
  const { prefix, a, b } = await step('start and connect, 1-minute polls', () => startPair(h, 'auto', pair, 1));

  // Xvfb turns its screen saver on after 10 minutes without input. The browser then reports a locked
  // screen, and the extension skips its polls as designed, so the mouse moves now and then.
  let x = 100;
  const awake = setInterval(() => {
    x = 300 - x;
    for (const d of [a, b]) d.display.xdotool('mousemove', String(x), '500').catch(() => {});
  }, 60_000);

  const waitVersion = (d, v, timeout = 200_000) =>
    h.waitFor(async () => (await versionOf(d)) >= v, { timeout, every: 1000, what: `${d.name} to reach v${v}` });
  /* Waits for more polls of both devices, seen by their alarms moving on, and requires an unchanged head. */
  async function assertQuiet() {
    const head = await h.redis.head(prefix);
    const [before, begin] = [await a.tree(), Date.now()];
    const pollAt = async (d) => (await d.alarms()).find((x) => x.name === 'poll').scheduledTime;
    const started = await Promise.all([a, b].map(pollAt));
    // The alarm moves on by one minute each time it fires.
    await h.waitFor(async () => (await Promise.all([a, b].map(pollAt))).every((t, i) => t >= started[i] + 150_000),
      { timeout: 300_000, every: 5000, what: 'at least two polls on both devices' });
    await h.sleep(8000);
    const after = await h.redis.head(prefix);
    note('quiet time', {
      seconds: seconds(begin), head: `${head} -> ${after}`,
      last: await Promise.all([a, b].map(async (d) => (await d.status()).last)),
    });
    assert.equal(after, head);
    await h.assertSameTree(a, before, { strict: true });
    await assertConverged(h, prefix, a, b);
  }

  await step('first syncs', async () => {
    await a.add('toolbar', [page('p1'), page('p2'), folder('F', page('f1'), page('f2'))]);
    await sync(a);
    await sync(b);
    for (const d of [a, b]) assert.equal((await d.alarms()).find((x) => x.name === 'poll').periodInMinutes, 1);
  });

  for (const [from, to] of [[a, b], [b, a]]) {
    await check(`${from.name} pushes by itself after an edit, ${to.name} pulls on its poll`, async () => {
      const head = await h.redis.head(prefix);
      await h.waitForSameTree(a, b);
      // The edit and the alarms must start a stopped service worker.
      for (const d of [a, b]) if (d.kind === 'chromium') await d.stopBackground();
      const begin = Date.now();
      await from.add('toolbar', page(`auto from ${from.name}`));
      await from.move({ title: 'p2' }, { parent: ['toolbar', 'F'], index: 0 });
      await from.move({ title: 'p2' }, { parent: 'toolbar', index: 0 });
      await from.update({ url: page('f1').url }, { title: `f1 by ${from.name}` });
      const alarm = (await from.alarms()).find((x) => x.name === 'debounce');
      note('debounce alarm after the edits, in seconds', alarm ? Math.round((alarm.scheduledTime - Date.now()) / 1000) : 'none');
      await waitVersion(from, head + 1);
      const pushed = seconds(begin);
      await waitVersion(to, head + 1);
      const pulled = seconds(begin);
      await h.waitForSameTree(a, b, { timeout: 60_000 });
      const { v, tree } = await assertConverged(h, prefix, a, b);
      note('timing', `pushed after ${pushed} s, pulled after ${pulled} s, v${head} -> v${v}: ${brief(tree.toolbar)}`);
      assert.ok(tree.toolbar.some((n) => n.title === `auto from ${from.name}`));
      assert.ok(v <= head + 2, 'a burst of edits is one or two versions');
    });
  }
  await check('converged: at least 2 polls later the head has not moved', assertQuiet);

  await check('both edit at the same moment and the automatic syncs merge', async () => {
    const head = await h.redis.head(prefix);
    await Promise.all([a, b].map(async (d) => {
      await d.add(['toolbar', 'F'], page(`same time ${d.name}`));
      await d.update({ url: page('p1').url }, { title: `p1 by ${d.name}` });
    }));
    const begin = Date.now();
    await Promise.all([a, b].map((d) => waitVersion(d, head + 2, 300_000)));
    await h.waitForSameTree(a, b);
    const { v, tree } = await assertConverged(h, prefix, a, b);
    note('merged', `after ${seconds(begin)} s, v${head} -> v${v}: ${brief(tree.toolbar)}`);
    const inside = tree.toolbar.find((n) => n.title === 'F').children.map((n) => n.title);
    for (const d of [a, b]) assert.equal(inside.filter((t) => t === `same time ${d.name}`).length, 1);
    assert.equal(tree.toolbar.filter((n) => n.url === page('p1').url).length, 1);
    const logs = await Promise.all([a, b].map(async (d) => (await d.status()).conflicts.length));
    note('conflicts logged on A and B', logs);
    assert.equal(logs[0] + logs[1], 1);
  });

  for (const [away, home] of [[a, b], [b, a]]) {
    await check(`${away.name} works offline while ${home.name} keeps syncing, then comes back`, async () => {
      const [x, y] = [`off ${away.name}`, `on ${home.name}`];
      const inside = ['toolbar', x];
      const head = await h.redis.head(prefix);
      await home.add('toolbar', folder(x, page(`${x} 1`), page(`${x} 2`), page(`${x} 3`), page(`${x} 4`), folder('Gone', page(`${x} g`))));
      await waitVersion(away, head + 1);
      await h.waitForSameTree(a, b);
      const start = await versionOf(away);

      away.offline();
      await away.add(inside, page(`${x} new`));
      await away.update({ title: `${x} 1` }, { title: `${x} 1 renamed` });
      await away.remove({ title: `${x} 2` });
      await away.move({ title: `${x} 3` }, { parent: 'other' });
      await away.remove([...inside, 'Gone']);
      await home.add(inside, page(`${y} first`));
      await waitVersion(home, start + 1);
      await home.update({ title: `${x} 4` }, { title: `${x} 4 by home` });
      await home.add([...inside, 'Gone'], page(`${y} inside`));
      await waitVersion(home, start + 2);
      await h.waitFor(() => away.scoped('backoff'), { timeout: 120_000, every: 2000, what: 'a failed sync while offline' });
      note('while offline', {
        away: `v${await versionOf(away)}`, home: `v${await versionOf(home)}`,
        failures: (await away.scoped('backoff')).failures, refused: away.proxy.state.refusedOffline,
      });
      assert.equal(await versionOf(away), start, 'the offline device got nothing');
      const last = await h.redis.head(prefix);

      away.online();
      const back = Date.now();
      await Promise.all([a, b].map((d) => waitVersion(d, last + 1, 480_000)));
      await h.waitForSameTree(a, b);
      const { v, tree } = await assertConverged(h, prefix, a, b);
      const kept = brief(tree.toolbar.find((n) => n.title === x).children);
      note('back online', `converged after ${seconds(back)} s, v${last} -> v${v}: ${kept} | ${brief(tree.other)}`);
      assert.deepEqual(kept.split(',').sort(), [
        `${x} 1 renamed<${x} 1>`, `${x} 4 by home<${x} 4>`, `${x} new`, `${y} first`, `${y} inside`,
      ].sort());
      assert.equal(tree.other.filter((n) => n.title === `${x} 3`).length, 1);
    });
  }
  await check('converged again: at least 2 polls later the head has not moved', assertQuiet);
  clearInterval(awake);
  done();
});

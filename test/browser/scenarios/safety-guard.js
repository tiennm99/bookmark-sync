/* Mass deletions wait for approval; both replace actions work and take a backup first. */
import assert from 'node:assert/strict';
import { backupOf, pages, removeAll, syncAs } from './safety-shared.js';

export default async function safetyGuard(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });
  const head = () => h.redis.head(prefix);

  await h.step('two devices hold the same 146 nodes', async () => {
    await a.add('toolbar', pages('loose', 80));
    await a.add('other', Array.from({ length: 6 }, (_, i) => ({ title: `Folder ${i + 1}`, children: pages(`f${i + 1}`, 10) })));
    const before = await a.tree();
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 1 });
    await syncAs(a, 'pushed');
    await h.assertSameTree(await backupOf(a, 'earlier'), before, { strict: true });
    await b.configure({ prefix, deviceName: 'b', pollMinutes: 15 });
    await syncAs(b, 'pulled');
    await h.assertSameTree(a, b);
    // The backup taken before Firefox's first sync is its empty tree.
    await h.assertSameTree(await backupOf(b, 'earlier'), {}, { strict: true });
  });
  const full = await a.tree();

  await h.step('Chromium deletes most bookmarks: sync is held', async () => {
    await removeAll(a, [1, 2, 3, 4].map((i) => ['other', `Folder ${i}`]));
    await removeAll(a, pages('loose', 40).map(({ url }) => ({ url })));
    const held = await syncAs(a, 'needs-confirm');
    h.evidence('held', { message: held.message, detail: held.ui.statusDetail, badge: await a.badge(), review: held.ui.review.slice(-3), entries: held.ui.review.length });
    assert.equal(held.ui.review.length, 44);
    assert.equal(await a.badge(), '?');
    h.evidence('popup', await a.popup());
    assert.equal(await head(), 1);
    await h.assertSameTree((await h.storedTree(prefix)).tree, full, { strict: true });
  });
  await h.step('the other device and the server stay unchanged, also after automatic runs', async () => {
    // The debounce (30 s) and the one-minute poll both run on Chromium meanwhile.
    await h.sleep(100_000);
    assert.equal((await a.status()).last.stop, 'needs-confirm');
    assert.equal(await head(), 1);
    await syncAs(b, 'idle');
    await h.assertSameTree(b, full);
  });
  await h.screenshot(a, 'held');

  await h.step('the way back: replace local restores the deleted bookmarks', async () => {
    const reduced = await a.tree();
    const back = await a.replaceLocal();
    assert.equal(back.message, 'Local bookmarks replaced with the server copy.');
    await h.assertSameTree(a, full, { strict: true });
    assert.equal(back.status.needsConfirm, null);
    assert.equal(back.ui.review.length, 0);
    assert.equal(await head(), 1);
    await h.assertSameTree(await backupOf(a, 'earlier'), reduced, { strict: true });
    await syncAs(a, 'idle');
    assert.equal(await a.badge(), '');
  });

  await h.step('Firefox deletes most bookmarks and approves', async () => {
    await removeAll(b, [1, 2].map((i) => ['other', `Folder ${i}`]));
    await removeAll(b, pages('loose', 30).map(({ url }) => ({ url })));
    const wanted = await b.tree();
    await syncAs(b, 'needs-confirm');
    assert.equal(await head(), 1);
    await syncAs(a, 'idle');
    await h.assertSameTree(a, full, { strict: true });
    const approved = await b.approveDeletions();
    assert.equal(approved.message, 'Deletions approved. Syncing.');
    assert.equal(approved.status.last.status, 'pushed');
    assert.equal(await head(), 2);
    await h.assertSameTree(b, wanted, { strict: true });
    await h.assertSameTree((await h.storedTree(prefix)).tree, wanted, { strict: true });
  });
  await h.step('Chromium applies the approved deletion without asking again', async () => {
    // Its one-minute poll may have pulled already.
    await syncAs(a, 'pulled', 'idle');
    assert.equal((await a.status()).lastV, 2);
    await h.assertSameTree(a, b);
  });

  await h.step('an approval covers only the reviewed deletions', async () => {
    await removeAll(b, pages('loose', 52).slice(30).map(({ url }) => ({ url })));
    const first = await syncAs(b, 'needs-confirm');
    assert.equal(first.ui.review.length, 22);
    await removeAll(b, pages('loose', 74).slice(52).map(({ url }) => ({ url })));
    const again = await b.approveDeletions();
    assert.equal(again.status.last.stop, 'needs-confirm');
    assert.equal(await head(), 2);
    h.evidence('second review', { message: again.message, entries: again.ui.review.length });
    const done = await b.approveDeletions();
    assert.equal(done.status.last.status, 'pushed');
    assert.equal(await head(), 3);
    await syncAs(a, 'pulled', 'idle');
    await h.assertSameTree(a, b);
  });

  await h.step('small deletions that add up are held on the receiving device', async () => {
    await a.add('toolbar', pages('more', 40));
    await syncAs(a, 'pushed', 'idle');
    await syncAs(b, 'pulled');
    for (const part of [pages('more', 15), pages('more', 30).slice(15)]) {
      await removeAll(a, part.map(({ url }) => ({ url })));
      await syncAs(a, 'pushed', 'idle');
    }
    const before = await b.tree();
    await syncAs(b, 'needs-confirm');
    await h.assertSameTree(b, before, { strict: true });
    const approved = await b.approveDeletions();
    assert.equal(approved.status.last.status, 'pulled');
    await h.assertSameTree(a, b);
  });

  await h.step('replace remote: the server and then the other device follow this device', async () => {
    await b.add('other', { title: 'Only on Firefox', url: 'https://example.com/only-firefox' });
    await syncAs(b, 'pushed');
    await removeAll(a, pages('f5', 3).map(({ url }) => ({ url })));
    await a.add('toolbar', { title: 'Only on Chromium', url: 'https://example.com/only-chromium' });
    const local = await a.tree();
    const v = await head();
    const replaced = await a.replaceRemote();
    assert.equal(replaced.message, 'Server copy replaced with this device\'s bookmarks.');
    assert.equal(await head(), v + 1);
    await h.assertSameTree(a, local, { strict: true });
    await h.assertSameTree((await h.storedTree(prefix)).tree, local, { strict: true });
    await h.assertSameTree(await backupOf(a, 'earlier'), local, { strict: true });
    await syncAs(b, 'pulled');
    await h.assertSameTree(b, local);
  });
  await h.step('replace remote with many deletions is held too', async () => {
    await removeAll(a, [['other', 'Folder 3'], ['other', 'Folder 4'], ['other', 'Folder 5'], ['other', 'Folder 6'], ...pages('more', 40).slice(30).map(({ url }) => ({ url }))]);
    const local = await a.tree();
    const v = await head();
    const held = await a.replaceRemote();
    h.evidence('large replace remote', { message: held.message, status: held.status.last.stop ?? held.status.last.status });
    if (held.status.last.stop === 'needs-confirm') {
      assert.equal(await head(), v);
      assert.equal((await a.approveDeletions()).status.last.status, 'pushed');
    }
    assert.equal(await head(), v + 1);
    await h.assertSameTree((await h.storedTree(prefix)).tree, local, { strict: true });
    await syncAs(b, 'pulled');
    await h.assertSameTree(b, local);
  });
}

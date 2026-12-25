/* Encryption turned on for a plain profile, the passphrase changed, and encryption turned off again. */
import assert from 'node:assert/strict';
import {
  NEEDLES, NEW_PASS, OLD_PASS, TREE, assertSealed, assertStopped, cancel, changesNothing, deleteLabel, dump, found, openWithNode, page, sync,
} from './encryption-lib.js';

const NEEDS = /The profile is encrypted\. Enter the passphrase under Encryption\./;
const WRONG = /The passphrase is wrong\. Enter it again under Encryption\./;
const WEAKER = /Another device weakened or removed the encryption\./;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const versions = (raw) => Object.keys(raw.snaps).map(Number);

export async function switching(h, first, second) {
  const prefix = h.prefix('encryption-switch');
  const a = await h.launch(first, { name: `first-${first}` });
  const b = await h.launch(second, { name: `second-${second}` });
  const current = async (passphrase) => (await h.storedTree(prefix, { passphrase })).tree;

  await h.step('a plain profile with a few versions, readable on the server', async () => {
    await a.configure({ prefix, deviceName: 'laptop', pollMinutes: 15 });
    for (const [root, nodes] of Object.entries(TREE)) await a.add(root, nodes);
    await sync(a);
    await a.add('toolbar', page('Plain second'));
    await sync(a);
    const raw = await dump(h, prefix);
    assert.equal(JSON.parse(raw.meta).enc, 'none');
    assert.deepEqual(versions(raw), [1, 2]);
    // Also shows that the search finds compressed bookmarks.
    for (const v of [1, 2]) assert.deepEqual(found(raw.snaps[v]), NEEDLES);
  });

  await h.step('Unlock on a plain profile says that the passphrase was not used', async () => {
    await b.configure({ prefix, deviceName: 'desktop', pollMinutes: 15 });
    const reply = await b.unlock(OLD_PASS);
    h.evidence('message', reply.message);
    assert.match(reply.message, /This profile is not encrypted, so the passphrase was not used\./);
    assert.equal(reply.status.encrypted, false);
    await h.assertSameTree(a, b);
  });

  let on;
  await h.step('encryption is turned on; the older plain copies stay and their deletion is offered', async () => {
    await b.add('other', page('Heron pending'));
    const reply = await a.encrypt(OLD_PASS);
    assert.equal(reply.message, 'Encryption updated. The older copies stay on the server until you delete them under Status.');
    assert.equal(reply.status.last.status, 'pushed');
    assert.equal(reply.status.encrypted, true);
    on = reply.status.lastV;
    const raw = await dump(h, prefix);
    assert.equal(raw.head, on);
    assert.equal(JSON.parse(raw.meta).enc, 'aes-gcm');
    assertSealed(raw, { from: on });
    assert.deepEqual(versions(raw), range(1, on));
    for (const v of range(1, on - 1)) assert.deepEqual(found(raw.snaps[v]), NEEDLES, `snap:${v} is still plain`);
    h.evidence('offer', [reply.ui.statusDetail, reply.ui.statusActions]);
    assert.deepEqual(reply.status.staleVersions, range(1, on - 1));
    assert.ok(reply.ui.statusDetail.includes(`${on - 1} older copies from before the encryption change remain on the server.`));
    assert.ok(reply.ui.statusActions.includes(deleteLabel(on - 1)));
    h.evidence('screenshot', await h.screenshot(a, 'offer'));
  });

  await h.step('the other device stops, refuses a wrong passphrase, and follows with the right one', async () => {
    const stopped = await changesNothing(h, prefix, b, () => b.syncNow());
    assertStopped(stopped, 'needs-passphrase', NEEDS);
    assertStopped(await changesNothing(h, prefix, b, () => b.unlock('not the passphrase')), 'wrong-passphrase', WRONG);
    const reply = await b.unlock(OLD_PASS);
    assert.equal(reply.message, 'Passphrase set.');
    assert.equal(reply.status.encrypted, true);
    h.evidence('offer on the device that followed', reply.status.staleVersions);
    await sync(a);
    await a.find({ title: 'Heron pending' });
    await h.assertSameTree(a, b);
    await h.assertSameTree(a, await current(OLD_PASS));
  });

  await h.step('the plain copies are deleted only after the confirmation', async () => {
    await cancel(a, deleteLabel(on - 1));
    assert.deepEqual(versions(await dump(h, prefix)).slice(0, on - 1), range(1, on - 1));
    const before = await dump(h, prefix);
    const reply = await a.press(deleteLabel(on - 1), { confirm: 'Yes, delete them' });
    assert.equal(reply.message, 'Old snapshots deleted.');
    assert.equal(reply.status.staleVersions, null);
    assert.ok(!reply.ui.statusActions.some((t) => t.startsWith('Delete ')));
    const raw = await dump(h, prefix);
    assert.deepEqual(versions(raw), range(on, before.head));
    h.evidence('sealed versions', assertSealed(raw, { words: [...NEEDLES, 'Heron'] }));
    await sync(a, b);
    await h.assertSameTree(a, b);
  });

  await h.step('the other device changes the passphrase; the old one no longer works', async () => {
    const before = await dump(h, prefix);
    const reply = await b.encrypt(NEW_PASS);
    assert.match(reply.message, /^Encryption updated\./);
    const raw = await dump(h, prefix);
    assert.equal(raw.head, before.head + 1);
    const [was, now] = [before, raw].map((r) => JSON.parse(r.meta));
    assert.notEqual(now.epoch, was.epoch);
    assert.notEqual(now.kdf.salt, was.kdf.salt);
    assert.throws(() => openWithNode(raw, prefix, raw.head, OLD_PASS));
    openWithNode(raw, prefix, raw.head, NEW_PASS);
    h.evidence('offered against existing old versions', [reply.status.staleVersions, versions(raw).filter((v) => v < raw.head)]);

    assertStopped(await changesNothing(h, prefix, a, () => a.syncNow()), 'needs-passphrase', NEEDS);
    assertStopped(await changesNothing(h, prefix, a, () => a.unlock(OLD_PASS)), 'wrong-passphrase', WRONG);
    assert.equal((await a.unlock(NEW_PASS)).message, 'Passphrase set.');
    await a.add('toolbar', page('Ibis after change'));
    await sync(a, b);
    await b.update({ title: 'Ibis after change' }, { title: 'Ibis renamed' });
    await sync(b, a);
    await a.find({ title: 'Ibis renamed' });
    await h.assertSameTree(a, b);
  });

  await h.step('turning encryption off asks first, then stores plain text', async () => {
    const before = await dump(h, prefix);
    await cancel(a, 'Turn encryption off');
    assert.deepEqual(await dump(h, prefix), before);
    const reply = await a.turnEncryptionOff();
    assert.match(reply.message, /^Encryption turned off\./);
    assert.equal(reply.status.encrypted, false);
    const raw = await dump(h, prefix);
    assert.equal(raw.head, before.head + 1);
    assert.equal(JSON.parse(raw.meta).enc, 'none');
    assert.deepEqual(found(raw.snaps[raw.head]), NEEDLES);
  });

  await h.step('the other device neither follows nor uploads until its user accepts', async () => {
    const first = await changesNothing(h, prefix, b, () => b.syncNow());
    assertStopped(first, 'epoch-confirm', WEAKER);
    h.evidence('question', [first.ui.statusText, first.ui.statusDetail, first.ui.statusActions]);
    assert.ok(first.ui.statusActions.includes('Accept the weaker encryption'));
    assert.equal(first.status.encrypted, true);
    h.evidence('screenshot', await h.screenshot(b, 'weaker'));
    await b.add('other', page('Stork while stopped'));
    assertStopped(await changesNothing(h, prefix, b, () => b.syncNow()), 'epoch-confirm', WEAKER);
    // Entering the passphrase is not the confirmation.
    assertStopped(await changesNothing(h, prefix, b, () => b.unlock(NEW_PASS)), 'epoch-confirm', WEAKER);
    await changesNothing(h, prefix, b, () => cancel(b, 'Accept the weaker encryption'));

    const reply = await b.press('Accept the weaker encryption', { confirm: 'Yes, accept it' });
    assert.equal(reply.message, 'Encryption change accepted.');
    assert.equal(reply.status.encrypted, false);
    await sync(a);
    await a.find({ title: 'Stork while stopped' });
    await h.assertSameTree(a, b);
    await h.assertSameTree(a, await current());
  });

  await h.step('the plain profile syncs both ways again', async () => {
    await a.remove({ title: 'Ibis renamed' });
    await sync(a, b);
    await b.add('toolbar', page('Last one'));
    await sync(b, a);
    await h.assertSameTree(a, b);
    await h.assertSameTree(a, await current());
    h.evidence('tree', await a.tree());
  });

  await h.step('having accepted the change, the other device can encrypt again', async () => {
    const reply = await b.encrypt(OLD_PASS);
    assert.match(reply.message, /^Encryption updated\./);
    const raw = await dump(h, prefix);
    assertSealed(raw, { from: raw.head });
    assertStopped(await a.syncNow(), 'needs-passphrase', NEEDS);
    assert.equal((await a.unlock(OLD_PASS)).message, 'Passphrase set.');
    await h.assertSameTree(a, b);
    await h.assertSameTree(a, await current(OLD_PASS));
  });
}

export default (h) => switching(h, 'chromium', 'firefox');

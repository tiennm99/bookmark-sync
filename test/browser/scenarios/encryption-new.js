/* A profile created encrypted: joining it, what the server sees, edits both ways and restarts. */
import assert from 'node:assert/strict';
import {
  NEEDLES, OLD_PASS, TREE, assertSealed, assertStopped, changesNothing, dump, found, openWithNode, page, storedKeys, sync,
} from './encryption-lib.js';

const WORDS = [...NEEDLES, 'Joiner', 'Lemur', 'Narwhal', 'Tapir', 'Axolotl', 'Gecko'];

export async function newProfile(h, creator, joiner) {
  const prefix = h.prefix('encryption-new');
  const a = await h.launch(creator, { name: `creator-${creator}` });
  const b = await h.launch(joiner, { name: `joiner-${joiner}` });

  await h.step('Unlock on an empty prefix creates the profile encrypted', async () => {
    await a.configure({ prefix, deviceName: 'laptop', pollMinutes: 15 });
    for (const [root, nodes] of Object.entries(TREE)) await a.add(root, nodes);
    const reply = await a.unlock(OLD_PASS);
    assert.equal(reply.message, 'Passphrase set.');
    assert.equal(reply.status.last.status, 'pushed');
    assert.equal(reply.status.encrypted, true);
  });

  await h.step('Redis holds no title or URL, and the passphrase opens it', async () => {
    const raw = await dump(h, prefix);
    assert.equal(JSON.parse(raw.meta).enc, 'aes-gcm');
    assert.equal(raw.head, 1);
    h.evidence('sealed versions', assertSealed(raw, { words: WORDS }));
    const env = JSON.parse(raw.snaps[1]);
    h.evidence('snapshot fields', { ...env, data: `${env.data.length} characters` });
    const text = openWithNode(raw, prefix, 1, OLD_PASS);
    assert.deepEqual(NEEDLES.filter((w) => !text.includes(w)), [], 'the words searched for are the ones stored');
    assert.throws(() => openWithNode(raw, prefix, 1, 'something else'));
    // The search itself must find a bookmark that is only compressed.
    const plain = JSON.stringify({ data: Buffer.from(text).toString('base64') });
    assert.deepEqual(found(plain), NEEDLES);
    await h.assertSameTree(a, (await h.storedTree(prefix, { passphrase: OLD_PASS })).tree);
  });

  await h.step('the second device is told that it needs the passphrase', async () => {
    await b.configure({ prefix, deviceName: 'desktop', pollMinutes: 15 });
    await b.add('toolbar', page('Joiner own page'));
    const reply = await changesNothing(h, prefix, b, () => b.syncNow());
    assertStopped(reply, 'needs-passphrase', /The profile is encrypted\. Enter the passphrase under Encryption\./);
    h.evidence('status', [reply.ui.statusText, reply.ui.statusDetail, reply.ui.statusActions]);
    assert.ok(reply.ui.statusActions.includes('Enter passphrase'));
    await b.press('Enter passphrase', { wait: false });
    assert.equal(await b.page.evaluate(() => document.activeElement.name), 'passphrase');
  });

  await h.step('an empty and two wrong passphrases are refused and change nothing', async () => {
    await b.press('Unlock', { wait: false });
    assert.equal((await b.ui()).fieldErrors.passphrase, 'Enter the passphrase.');
    for (const wrong of ['not the passphrase', `${OLD_PASS} `]) {
      const reply = await changesNothing(h, prefix, b, () => b.unlock(wrong));
      assertStopped(reply, 'wrong-passphrase', /The passphrase is wrong\. Enter it again under Encryption\./);
      assert.equal(reply.status.started, false);
      h.evidence('refusal', [reply.message, reply.ui.statusDetail]);
    }
    h.evidence('screenshot', await h.screenshot(b, 'wrong-passphrase'));
  });

  await h.step('the right passphrase joins and both converge', async () => {
    const reply = await b.unlock(OLD_PASS);
    assert.equal(reply.message, 'Passphrase set.');
    assert.equal(reply.status.encrypted, true);
    await sync(a);
    await h.assertSameTree(a, b);
    await a.find({ title: 'Joiner own page' });
    await b.find(['toolbar', 'Quokka folder', 'Inner walrus', 'Ocelot memo']);
    h.evidence('tree', await b.tree());
  });

  await h.step('edits sync both ways by button', async () => {
    await a.update({ title: 'Zebra notebook' }, { title: 'Lemur notebook' });
    await a.add(['toolbar', 'Quokka folder'], page('Narwhal chart'), 0);
    await sync(a, b);
    await h.assertSameTree(a, b);
    await b.move({ title: 'Pelican ledger' }, { parent: 'other', index: 0 });
    await b.remove({ title: 'Ocelot memo' });
    await b.update({ title: 'Lemur notebook' }, { url: 'https://example.com/tapir' });
    await sync(b, a);
    await h.assertSameTree(a, b);
    assert.equal((await a.find({ title: 'Lemur notebook' })).url, 'https://example.com/tapir');
    await h.assertSameTree(a, (await h.storedTree(prefix, { passphrase: OLD_PASS })).tree);
  });

  await h.step('edits sync both ways by themselves', async () => {
    for (const d of [a, b]) await d.configure({ pollMinutes: 1 });
    await a.add('toolbar', page('Axolotl auto'));
    await h.waitForSameTree(a, b, { timeout: 240_000 });
    await b.add('toolbar', page('Gecko auto'));
    await h.waitForSameTree(b, a, { timeout: 240_000 });
    await a.find({ title: 'Gecko auto' });
    for (const d of [a, b]) await d.configure({ pollMinutes: 15 });
  });

  for (const crash of [false, true]) {
    await h.step(`${crash ? 'a killed' : 'a closed'} browser syncs again without the passphrase`, async () => {
      if (crash) await h.sleep(5000);
      for (const d of [a, b]) {
        await d.restart({ crash });
        assert.deepEqual(await storedKeys(d), [{ type: 'secret', algorithm: 'AES-GCM', bits: 256, extractable: false }]);
        assert.ok(!JSON.stringify(await d.storage()).includes(OLD_PASS), 'the passphrase is not stored');
        const other = d === a ? b : a;
        const title = `Tapir ${d.name} ${crash}`;
        await d.add('other', page(title));
        await sync(d);
        assert.equal((await d.status()).encrypted, true);
        await sync(other);
        await other.find({ title });
        await h.assertSameTree(a, b);
      }
    });
  }

  await h.step('every snapshot on the server is still sealed', async () => {
    const raw = await dump(h, prefix);
    h.evidence('sealed versions', assertSealed(raw, { words: WORDS }));
    const text = openWithNode(raw, prefix, raw.head, OLD_PASS);
    for (const w of ['Joiner', 'Lemur', 'Narwhal', 'Tapir', 'Axolotl', 'Gecko']) assert.ok(text.includes(w), w);
    h.evidence('device registry, readable by design', raw.devices);
  });
}

export default (h) => newProfile(h, 'chromium', 'firefox');

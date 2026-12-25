/* Checks the harness helpers themselves in both browsers, so a scenario can trust what they report. */
import assert from 'node:assert/strict';

const PASSPHRASE = 'correct horse – ngựa đúng';
const page = (name) => ({ title: name, url: `https://example.com/${name}` });

async function checkDevice(h, kind) {
  const prefix = h.prefix(`check-${kind}`);
  const device = await h.launch(kind, { name: kind });
  const step = (name, fn) => h.step(`${kind}: ${name}`, fn);

  await step('a denied permission prompt saves nothing', async () => {
    const denied = await device.configure({ prefix, deviceName: kind, pollMinutes: 1 }, { allow: false });
    assert.equal(denied.prompted, true);
    assert.equal(denied.ok, false);
    assert.match(denied.message, /was not allowed/);
    assert.equal(denied.status.configured, false);
  });
  await step('field errors are read', async () => {
    const bad = await device.configure({ prefix: 'no spaces allowed' });
    assert.equal(bad.ok, false);
    assert.match(bad.ui.fieldErrors.prefix, /Use only letters/);
  });
  await step('an encrypted profile is created and read back', async () => {
    assert.equal((await device.configure({ prefix, deviceName: kind, pollMinutes: 1 })).message, 'Saved.');
    await device.add('toolbar', [page('one'), { title: 'Folder', children: [page('two')] }]);
    const unlocked = await device.unlock(PASSPHRASE);
    assert.equal(unlocked.message, 'Passphrase set.');
    assert.equal(unlocked.status.encrypted, true);
    const stored = await h.storedTree(prefix, { passphrase: PASSPHRASE });
    await h.assertSameTree(device, stored.tree);
  });

  await step('add, update, move and remove change the tree', async () => {
    await device.update({ title: 'one' }, { title: 'uno' });
    await device.add(['toolbar', 'Folder'], page('three'), 0);
    await device.move({ title: 'uno' }, { parent: ['toolbar', 'Folder'], index: 1 });
    await device.add('other', [page('four'), page('five')]);
    await device.remove({ title: 'five' });
    await h.assertSameTree(device, {
      toolbar: [{ title: 'Folder', children: [page('three'), { ...page('one'), title: 'uno' }, page('two')] }],
      other: [page('four')],
    });
    const { equal, onlyFirst } = await h.compare(device, { other: [page('four')] });
    assert.equal(equal, false, 'compare must report a difference');
    assert.ok(onlyFirst.length > 0);
  });

  await step('offline cuts the network, online restores it', async () => {
    device.offline();
    const failed = await device.syncNow();
    h.evidence('offline', failed.message);
    assert.equal(failed.ok, false);
    assert.equal(failed.status.last.stop, 'backoff');
    device.online();
    assert.equal((await device.syncNow()).status.last.status, 'pushed');
  });

  await step('the popup syncs and reports', async () => {
    const popup = await device.popup({ press: 'Sync now' });
    h.evidence('popup', popup);
    assert.equal(popup.state, 'Up to date.');
    assert.equal(popup.error, '');
  });
  await step('a backup is downloaded', async () => {
    const { file, tree } = await device.downloadBackup('now');
    assert.match(file, /^bookmark-sync-backup-/);
    assert.ok(JSON.stringify(tree).includes('uno'));
  });

  await step('a stopped background starts again on an edit and syncs by itself', async () => {
    const before = (await device.status()).lastV;
    await device.stopBackground();
    await device.add('other', page('six'));
    // Not `last.status`: a poll may already have followed the push.
    await device.waitForStatus((s) => s.lastV > before, { what: 'the automatic push' });
    await h.assertSameTree(device, (await h.storedTree(prefix, { passphrase: PASSPHRASE })).tree);
  });

  await step('a restart keeps the profile, a crash too', async () => {
    const [tree, id] = [await device.tree(), await device.scoped('deviceId')];
    for (const crash of [false, true]) {
      // Firefox writes its granted permissions and bookmarks to disk within seconds.
      if (crash) await h.sleep(5000);
      await device.restart({ crash });
      await h.assertSameTree(device, tree, { strict: true });
      assert.equal(await device.scoped('deviceId'), id);
      assert.equal(await device.hasAccess(), true);
      assert.equal((await device.syncNow()).message, 'Sync finished.');
    }
  });

  await step('a background error is collected', async () => {
    assert.deepEqual(device.errors(), [], 'no extension error so far');
    const { settings } = await device.api('storage.local.get', 'settings');
    // A number where the endpoint belongs makes the bookmark listener fail.
    await device.api('storage.local.set', { settings: { ...settings, endpoint: 5 } });
    await device.add('other', page('seven'));
    await h.waitFor(() => device.errors().length > 0, { what: 'the collected error' });
    h.evidence('collected', device.errors()[0].text);
    device.allowErrors(/bookmark-sync:/);
    assert.deepEqual(device.errors(), []);
    await device.api('storage.local.set', { settings });
  });
  await step('a withdrawn permission is seen', async () => {
    await device.revokeAccess();
    assert.equal(await device.hasAccess(), false);
    // An endpoint that sends CORS headers stays reachable without the permission, so this is only recorded.
    h.evidence('sync without the permission', (await device.syncNow()).message);
  });
  h.evidence('screenshot', await h.screenshot(device, 'end'));
}

export default async function harnessCheck(h) {
  // Both at once: devices do not disturb each other.
  await Promise.all([checkDevice(h, 'chromium'), checkDevice(h, 'firefox')]);
}

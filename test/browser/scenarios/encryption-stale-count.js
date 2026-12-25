/* The number of old copies the page offers to delete, against what the server really holds. */
import assert from 'node:assert/strict';
import { NEW_PASS, OLD_PASS, deleteLabel, page, sync } from './encryption-lib.js';

export default async function staleCount(h) {
  const prefix = h.prefix('encryption-stale');
  const a = await h.launch('chromium', { name: 'a' });
  const oldCopies = async () => (await h.redis.keys(prefix)).filter((k) => k.includes(':snap:')).length - 1;

  await h.step('encryption is turned on and the plain copy deleted', async () => {
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 15 });
    await a.add('toolbar', page('Zebra notebook'));
    await sync(a);
    await a.encrypt(OLD_PASS);
    assert.equal((await a.press(deleteLabel(1), { confirm: 'Yes, delete them' })).message, 'Old snapshots deleted.');
    assert.equal(await oldCopies(), 0);
  });

  await h.step('after a passphrase change the page counts the copies that exist', async () => {
    const reply = await a.encrypt(NEW_PASS);
    const real = await oldCopies();
    h.evidence('page against server', [reply.ui.statusDetail, reply.status.staleVersions, `${real} on the server`]);
    assert.equal(reply.status.staleVersions.length, real);
  });
}

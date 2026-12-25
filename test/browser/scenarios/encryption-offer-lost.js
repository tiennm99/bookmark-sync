/* The offer to delete the old plain copies must last as long as those copies do, also after a replace. */
import assert from 'node:assert/strict';
import { NEEDLES, OLD_PASS, dump, found, page, sync } from './encryption-lib.js';

export default async function offerLost(h) {
  const prefix = h.prefix('encryption-offer');
  const a = await h.launch('chromium', { name: 'a' });

  await h.step('encryption is turned on and the plain copy is offered for deletion', async () => {
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 15 });
    await a.add('toolbar', page('Zebra notebook'));
    await sync(a);
    assert.deepEqual((await a.encrypt(OLD_PASS)).status.staleVersions, [1]);
  });

  await h.step('the offer is still there after "Replace remote with local"', async () => {
    const reply = await a.replaceRemote();
    assert.equal(reply.ok, true, reply.message);
    const plain = found((await dump(h, prefix)).snaps[1], NEEDLES);
    h.evidence('readable in snap:1', plain);
    h.evidence('page', [reply.ui.statusDetail, reply.ui.statusActions]);
    assert.ok(plain.includes('Zebra'), 'the plain copy is still on the server');
    assert.deepEqual(reply.status.staleVersions, [1]);
  });
}

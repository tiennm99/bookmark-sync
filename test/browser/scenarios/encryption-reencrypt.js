/*
 * The page of a device that meets removed encryption says "Confirm the change below, or re-encrypt
 * from here." This follows the second half of that sentence, without accepting the change first.
 */
import assert from 'node:assert/strict';
import { NEW_PASS, OLD_PASS, assertSealed, assertStopped, dump, page, sync } from './encryption-lib.js';

export default async function reencrypt(h) {
  const prefix = h.prefix('encryption-reencrypt');
  const a = await h.launch('chromium', { name: 'a' });
  const b = await h.launch('firefox', { name: 'b' });

  await h.step('two devices share an encrypted profile, and one turns encryption off', async () => {
    for (const d of [a, b]) await d.configure({ prefix, deviceName: d.name, pollMinutes: 15 });
    await a.add('toolbar', page('Zebra notebook'));
    for (const d of [a, b]) assert.equal((await d.unlock(OLD_PASS)).message, 'Passphrase set.');
    await h.assertSameTree(a, b);
    assert.match((await a.turnEncryptionOff()).message, /^Encryption turned off\./);
    const stopped = await b.syncNow();
    assertStopped(stopped, 'epoch-confirm', /or re-encrypt from here/);
    h.evidence('what the page says', stopped.message);
  });

  await h.step('re-encrypting from the stopped device works as its page says', async () => {
    const reply = await b.encrypt(NEW_PASS);
    h.evidence('outcome', [reply.message, reply.status.last]);
    assert.match(reply.message, /^Encryption updated\./);
    const raw = await dump(h, prefix);
    assertSealed(raw, { from: raw.head });
    await a.unlock(NEW_PASS);
    await sync(a);
    await h.assertSameTree(a, b);
  });
}

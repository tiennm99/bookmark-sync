/* 3,000 generated bookmarks: pushed from Chromium, pulled by Firefox and by a second Chromium. */
import assert from 'node:assert/strict';
import { countNodes, syncAs } from './safety-shared.js';

const FOLDERS = 60;
const PER_FOLDER = 50;

/* Text that does not compress to almost nothing, the same on every run. */
function word(seed) {
  let x = (seed * 2654435761) >>> 0;
  let out = '';
  for (let i = 0; i < 3; i += 1) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    out += x.toString(36);
  }
  return out;
}

export default async function safetySize(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const pullers = [await h.launch('firefox', { name: 'b-firefox' }), await h.launch('chromium', { name: 'c-chromium' })];
  const timed = async (label, fn) => {
    const begin = Date.now();
    const value = await fn();
    h.evidence(label, `${((Date.now() - begin) / 1000).toFixed(1)} s`);
    return value;
  };

  await h.step('generate 3,000 bookmarks in 60 folders on Chromium', async () => {
    for (let f = 0; f < FOLDERS; f += 1) {
      const children = Array.from({ length: PER_FOLDER }, (_, i) => {
        const n = f * PER_FOLDER + i;
        return { title: `Bookmark ${n} ${word(n)}`, url: `https://example.com/${word(n + 5000)}/${n}?ref=${word(n + 9000)}` };
      });
      await a.add(['toolbar', 'other'][f % 2], { title: `Folder ${f}`, children });
    }
    assert.equal(countNodes(await a.tree()), FOLDERS * (PER_FOLDER + 1));
  });
  await h.step('push', async () => {
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 15 });
    const pushed = await timed('push time', () => syncAs(a, 'pushed'));
    h.evidence('push', pushed.status.last);
    const envelope = await h.redis.envelope(prefix, 1);
    h.evidence('snapshot size', { storedBytes: JSON.stringify(envelope).length, compressedBytes: Buffer.from(envelope.data, 'base64').length, comp: envelope.comp });
    await h.assertSameTree((await h.storedTree(prefix)).tree, a, { strict: true });
  });
  for (const d of pullers) {
    await h.step(`${d.name}: pull`, async () => {
      await d.configure({ prefix, deviceName: d.name, pollMinutes: 15 });
      const pulled = await timed(`${d.name} pull time`, () => syncAs(d, 'pulled'));
      h.evidence('pull', pulled.status.last);
      await h.assertSameTree(d, a);
      assert.equal((await syncAs(d, 'idle')).status.lastV, 1);
      assert.deepEqual(d.errors(), []);
    });
  }
  await h.step('one edit in the large tree goes everywhere', async () => {
    await pullers[0].update({ title: `Bookmark 1500 ${word(1500)}` }, { title: 'renamed in the middle' });
    await timed('push of one edit from Firefox', () => syncAs(pullers[0], 'pushed'));
    await timed('pull of one edit on Chromium', () => syncAs(a, 'pulled'));
    await syncAs(pullers[1], 'pulled');
    await h.assertSameTree(a, pullers[0]);
    await h.assertSameTree(a, pullers[1], { strict: true });
  });
}

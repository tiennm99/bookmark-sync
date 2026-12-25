/* URLs and titles longer than Firefox accepts, coming from Chromium: Firefox must not block or damage them. */
import assert from 'node:assert/strict';
import { syncAs } from './safety-shared.js';

const LONG_URL = `https://example.com/huge?q=${'c'.repeat(70_000)}`;
const TITLED = 'https://example.com/long-title';

export default async function safetyLimits(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });
  await h.step('a URL of 70,000 characters does not block Firefox and stays on the server', async () => {
    await a.add('toolbar', [
      { title: 'before', url: 'https://example.com/before' },
      { title: 'huge URL', url: LONG_URL },
      { title: 'after', url: 'https://example.com/after' },
    ]);
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 15 });
    await syncAs(a, 'pushed');
    await b.configure({ prefix, deviceName: 'b', pollMinutes: 15 });
    const pulled = await b.syncNow();
    h.evidence('Firefox pull', { message: pulled.message, status: pulled.status.last.status, titles: (await b.tree()).toolbar.map((n) => n.title) });
    assert.equal(pulled.status.last.status, 'pulled');
    await b.add('toolbar', { title: 'edit on Firefox', url: 'https://example.com/ff-edit' });
    await syncAs(b, 'pushed');
    await syncAs(a, 'pulled');
    assert.equal((await a.find({ title: 'huge URL' })).url, LONG_URL);
  });
  await h.step('a title of 5,000 characters is not cut on the device that wrote it', async () => {
    await a.add('toolbar', { title: 't'.repeat(5000), url: TITLED });
    await syncAs(a, 'pushed');
    await syncAs(b, 'pulled');
    h.evidence('title length on Firefox', (await b.find({ url: TITLED })).title.length);
    const next = await b.syncNow();
    h.evidence('Firefox, next run without an edit', next.status.last);
    await syncAs(a, 'pulled', 'idle');
    const { length } = (await a.find({ url: TITLED })).title;
    h.evidence('title length on Chromium at the end', length);
    assert.equal(length, 5000);
  });
}

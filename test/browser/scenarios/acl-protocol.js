/* What the extension tells the user when the ACL or the token refuses it, and calls from an ordinary web page. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const OUTSIDE = 'outside-the-prefix:';
const page1 = (title) => ({ toolbar: [{ title, url: 'https://example.com/keep' }] });

async function refusals(h, d) {
  const prefix = h.prefix(`acl-protocol-${d.kind}`);
  await d.add('toolbar', page1('Keep me').toolbar);

  /* Checks a stop and returns what the popup says about it. */
  const stopped = async (reply, stop, tree) => {
    const popup = await d.popup();
    h.evidence(`${d.name} ${stop}`, {
      message: reply.message, statusText: reply.ui.statusText, detail: reply.ui.statusDetail, actions: reply.ui.statusActions,
      last: reply.status.last, backoffUntil: reply.status.backoffUntil, badge: await d.badge(), popup,
    });
    await h.screenshot(d, stop);
    assert.equal(reply.status.last.status, 'stopped');
    assert.equal(reply.status.last.stop, stop);
    assert.equal(reply.status.backoffUntil, null, 'not treated as a transient error');
    await h.assertSameTree(d, tree);
    return Object.values(popup).join(' ');
  };

  await h.step(`${d.name}: a prefix outside the ACL pattern`, async () => {
    assert.equal((await d.configure({ prefix: OUTSIDE, deviceName: d.name, pollMinutes: 15 })).message, 'Saved.');
    const reply = await d.syncNow();
    const popup = await stopped(reply, 'noperm', page1('Keep me'));
    assert.match(reply.ui.statusText, /token is not allowed/i);
    assert.ok(reply.ui.statusDetail.some((t) => t.includes(`GET on ${OUTSIDE}meta`)), 'names the command and the key');
    assert.match(popup, /not allowed/i);
  });
  await h.step(`${d.name}: an allowed prefix works again`, async () => {
    assert.equal((await d.configure({ prefix })).message, 'Saved.');
    assert.equal((await d.syncNow()).status.last.status, 'pushed');
    assert.equal(await h.redis.head(prefix), 1);
  });
  await h.step(`${d.name}: a wrong token`, async () => {
    assert.equal((await d.configure({ token: 'not-the-token' })).message, 'Saved.');
    await d.update({ title: 'Keep me' }, { title: 'Edited' });
    const reply = await d.syncNow();
    const popup = await stopped(reply, 'auth', page1('Edited'));
    assert.match(reply.ui.statusText, /rejected the token/i);
    assert.match(popup, /token/i);
    assert.equal(await h.redis.head(prefix), 1);
  });
  await h.step(`${d.name}: the right token pushes the waiting edit`, async () => {
    assert.equal((await d.configure({ token: process.env.BSYNC_LIVE_TOKEN })).message, 'Saved.');
    assert.equal((await d.syncNow()).status.last.status, 'pushed');
    const { v, tree } = await h.storedTree(prefix);
    assert.equal(v, 2);
    await h.assertSameTree(tree, page1('Edited'), { strict: true });
  });
}

/* A page served over http from another origin, with no extension API, as a static web app would be. */
async function webPage(h, d, origin) {
  await h.step(`${d.name}: a web page calls the REST API`, async () => {
    const page = await d.running.browser.newPage();
    try {
      await page.goto(origin);
      const got = await page.evaluate(async (url, token, key) => {
        const call = async (path, bearer) => {
          try {
            const res = await fetch(`${url}/${path}`, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${bearer}`, 'Content-Type': 'application/json' },
              body: JSON.stringify([['PING'], ['EXISTS', key]]),
            });
            return { status: res.status, body: await res.json() };
          } catch (error) {
            return { error: String(error) };
          }
        };
        return {
          origin: location.origin,
          extensionApi: !!(globalThis.chrome?.storage ?? globalThis.browser?.storage),
          pipeline: await call('pipeline', token),
          multiExec: await call('multi-exec', token),
          badToken: await call('pipeline', 'not-the-token'),
        };
      }, process.env.BSYNC_LIVE_URL.replace(/\/+$/, ''), process.env.BSYNC_LIVE_TOKEN, `${h.prefix('acl-protocol-page')}none`);
      h.evidence(`${d.name} web page`, got);
      assert.equal(got.extensionApi, false);
      for (const reply of [got.pipeline, got.multiExec]) assert.deepEqual(reply, { status: 200, body: [{ result: 'PONG' }, { result: 0 }] });
      assert.equal(got.badToken.status, 401);
    } finally {
      await page.close();
    }
  });
}

export default async function aclProtocol(h) {
  const server = createServer((_, res) => res.setHeader('Content-Type', 'text/html').end('<!doctype html><title>page</title>'));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  h.allowHost('127.0.0.1');
  try {
    for (const kind of ['chromium', 'firefox']) {
      const d = await h.launch(kind, { name: kind });
      await refusals(h, d);
      await webPage(h, d, `http://127.0.0.1:${server.address().port}/`);
    }
  } finally {
    server.close();
  }
}

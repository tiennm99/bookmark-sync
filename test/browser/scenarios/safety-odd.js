/* Unusual titles, URLs and nodes survive a round trip, and the devices then come to rest. */
import assert from 'node:assert/strict';
import { countNodes, syncAs } from './safety-shared.js';

const u = (path) => `https://example.com/${path}`;
const ODD_TITLES = [
  { title: '🦊🔥 👩‍👩‍👧‍👦 emoji 🇻🇳', url: u('emoji') },
  { title: 'Đọc truyện tiếng Việt: ngã, hỏi, nặng', url: u('viet-nfc') },
  { title: 'Tiếng Việt tách dấu'.normalize('NFD'), url: u('viet-nfd') },
  { title: '', url: u('empty-title') },
  { title: '  spaces  inside  ', url: u('spaces') },
  { title: '<b>"quotes" & \'tags\'</b> \\ / %20', url: u('markup') },
  { title: 'العربية עברית 漢字', url: u('scripts') },
];
const ODD_URLS = [
  { title: 'long 2k', url: u(`long?q=${'a'.repeat(2000)}`) },
  { title: 'long 60k', url: u(`long?q=${'b'.repeat(60_000)}`) },
  { title: 'bookmarklet', url: 'javascript:(function(){alert("hi there");})()' },
  { title: 'data page', url: 'data:text/html,<h1>Hello world</h1>' },
  { title: 'file', url: 'file:///home/example/notes.txt' },
  { title: 'about', url: 'about:blank' },
  { title: 'punctuation', url: u('a^c`d{e}[f]?q=\'x\'|y^z`{w}#f|g^h') },
  { title: 'encoded', url: u('%C3%A9t%c3%a9?x=%20+%2B') },
  { title: 'unicode', url: u('tiếng-việt?q=đ#ơ') },
  { title: 'port and login', url: 'https://user@example.com:8443/x' },
];
const DUPLICATES = [
  { title: 'same', url: u('same') },
  { title: 'same', url: u('same') },
  { title: 'same URL, other title', url: u('same') },
  { title: 'Twin', children: [{ title: 'in twin 1', url: u('twin1') }] },
  { title: 'Twin', children: [{ title: 'in twin 2', url: u('twin2') }] },
  { title: 'Empty folder', children: [] },
];

/* Runs an expression in Firefox's own privileged scope: extensions cannot read or set tags. */
async function inFirefox(device, expression) {
  const { connection } = device.running.browser;
  const { result: { contexts } } = await connection.send('browsingContext.getTree', { 'moz:scope': 'chrome' });
  const { result } = await connection.send('script.evaluate', {
    expression, awaitPromise: true, target: { context: contexts[0].context },
  });
  if (result.type !== 'success') throw new Error(`privileged script: ${JSON.stringify(result.exceptionDetails?.text)}`);
  return result.result.value;
}

export default async function safetyOdd(h) {
  const prefix = h.prefix();
  const a = await h.launch('chromium', { name: 'a-chromium' });
  const b = await h.launch('firefox', { name: 'b-firefox' });

  /* Syncs both until they agree, then checks that further runs change nothing. */
  async function settle(what) {
    for (const d of [a, b, a, b]) await syncAs(d, 'pushed', 'pulled', 'idle');
    await h.assertSameTree(a, b);
    const v = await h.redis.head(prefix);
    for (const d of [a, b, a]) await syncAs(d, 'idle');
    assert.equal(await h.redis.head(prefix), v, `${what}: no version is written once both agree`);
  }

  await h.step('from Chromium: odd titles, URLs and duplicates', async () => {
    await a.add('toolbar', [{ title: 'Titles 🎉', children: ODD_TITLES }, { title: 'URLs', children: ODD_URLS }]);
    await a.add('other', { title: 'Duplicates', children: DUPLICATES });
    const before = await a.tree();
    await a.configure({ prefix, deviceName: 'a', pollMinutes: 15 });
    await syncAs(a, 'pushed');
    await b.configure({ prefix, deviceName: 'b', pollMinutes: 15 });
    await syncAs(b, 'pulled');
    h.evidence('Firefox against Chromium after the pull', await h.compare(b, before));
    await settle('Chromium content');
    await h.assertSameTree(a, before, { strict: true });
    h.evidence('nodes', countNodes(before));
  });

  await h.step('from Firefox: the same content, separators, place: queries', async () => {
    await b.add('menu', [
      { title: 'From Firefox', children: [...ODD_TITLES, ...ODD_URLS].map((n) => ({ ...n, url: n.url.replace('example.com/', 'example.com/ff/') })) },
      { separator: true },
      { title: 'after the separator', url: u('after') },
      { title: 'smart query', url: 'place:sort=8&maxResults=10' },
      { separator: true },
    ]);
    const before = await b.tree();
    await syncAs(b, 'pushed');
    await syncAs(a, 'pulled');
    h.evidence('Chromium against Firefox after the pull', await h.compare(a, before));
    await settle('Firefox content');
    await h.assertSameTree(b, before, { strict: true });
    await h.assertSameTree((await h.storedTree(prefix)).tree, before, { strict: true });
  });

  await h.step('a URL the browsers write differently settles on one form', async () => {
    // Firefox keeps "|" in a path, Chromium stores it as "%7C".
    await b.add('other', { title: 'pipe', url: u('a|b') });
    const written = (await b.find({ title: 'pipe' })).url;
    await syncAs(b, 'pushed');
    await syncAs(a, 'pulled');
    const v = await h.redis.head(prefix);
    await settle('the pipe URL');
    const end = await Promise.all([a, b].map(async (d) => (await d.find({ title: 'pipe' })).url));
    h.evidence('pipe URL', { written, chromium: end[0], firefox: end[1], extraVersions: await h.redis.head(prefix) - v });
    assert.equal(end[0], end[1]);
    assert.equal(end[0].replace('%7C', '|'), written);
  });

  await h.step('one of three duplicates is deleted: the others stay', async () => {
    const { children } = await a.find(['other', 'Duplicates']);
    await a.remove(children[1].id);
    await syncAs(a, 'pushed');
    await syncAs(b, 'pulled');
    await h.assertSameTree(a, b);
    const left = (await b.tree()).other.find((n) => n.title === 'Duplicates').children;
    assert.equal(left.length, children.length - 1);
    assert.equal(left.filter((n) => n.url === u('same')).length, 2);
  });

  await h.step('the Firefox menu is editable from Chromium', async () => {
    await a.add('menu', { title: 'added on Chromium', url: u('from-chromium-menu') }, 1);
    await a.move({ title: 'after the separator' }, { parent: 'toolbar', index: 0 });
    await a.move(['toolbar', 'URLs', 'file'], { parent: 'menu' });
    await syncAs(a, 'pushed');
    await syncAs(b, 'pulled');
    const { menu, toolbar } = await b.tree();
    h.evidence('Firefox menu', menu.map((n) => (n.separator ? '---' : n.title)));
    assert.equal(menu.filter((n) => n.separator).length, 2, 'both separators are still there');
    assert.ok(menu.some((n) => n.url?.startsWith('place:')), 'the query is still there');
    assert.ok(menu.some((n) => n.title === 'added on Chromium'));
    assert.equal(toolbar[0].title, 'after the separator');
    await settle('menu edits');
  });

  await h.step('Firefox tags stay on Firefox and do not disturb the sync', async () => {
    const tagged = u('emoji');
    const uri = `Services.io.newURI(${JSON.stringify(tagged)})`;
    const tags = async () => (await inFirefox(b, `PlacesUtils.tagging.getTagsForURI(${uri}).join(',')`)).split(',').sort();
    await inFirefox(b, `PlacesUtils.tagging.tagURI(${uri}, ['đọc', 'later']); 1`);
    assert.deepEqual(await tags(), ['later', 'đọc'].sort());
    const v = await h.redis.head(prefix);
    await syncAs(b, 'idle');
    assert.equal(await h.redis.head(prefix), v, 'a tag alone writes nothing');
    await a.update({ url: tagged }, { title: 'renamed on Chromium' });
    await syncAs(a, 'pushed');
    await syncAs(b, 'pulled');
    assert.equal((await b.find({ url: tagged })).title, 'renamed on Chromium');
    h.evidence('tags after a remote rename', await tags());
    assert.equal((await tags()).length, 2);
    await settle('tags');
  });
}

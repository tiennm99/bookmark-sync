/*
 * A browser killed at a random moment after or during a sync, before it wrote
 * all its bookmarks to disk, while storage.local kept everything. After the
 * restart the device must take back what it lost: the server's tree must not
 * change, and both devices must hold it.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { decodeEnvelope, parseEnvelope } from '../../src/core/codec.js';
import { WRITTEN_AFTER_MS, createEngine } from '../../src/ext/engine.js';
import { P, createWorld, prng, syncedNodes, syncedRootIds } from './world.js';

const SEEDS = 20;

/* The newest tree on the server. */
async function serverTree(world) {
  const dump = world.upstash.dump();
  const v = dump[`${P}head`].h;
  return decodeEnvelope(parseEnvelope(dump[`${P}snap:${v}`], v));
}

/* One line per node, so a failure shows what moved, changed or went missing. */
function lines(tree) {
  const out = [];
  const walk = (nodes, path) => nodes.forEach((n, i) => {
    out.push(`${path}[${i}] ${n.g} ${n.t} ${n.n} ${n.u ?? ''}`);
    if (n.c) walk(n.c, `${path}/${n.n}`);
  });
  for (const [root, nodes] of Object.entries(tree.roots)) walk(nodes, root);
  return out;
}

/* One random edit through the bookmarks API, as a user makes it. */
async function edit(dev, rand, label) {
  const { api } = dev.browser;
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const nodes = syncedNodes(dev.browser).filter((n) => n.title !== 'Bookmarks Menu');
  const inside = (node) => [node, ...(node.children ?? []).flatMap(inside)].map((n) => n.id ?? n);
  const folders = [...syncedRootIds(dev.mode), ...nodes.filter((n) => n.url === undefined && n.type !== 'separator').map((n) => n.id)];
  const target = pick(nodes);
  const kind = pick(['add', 'add', 'folder', 'separator', 'rename', 'rename', 'url', 'move', 'move', 'remove']);
  if (kind === 'add' || !target) return api.create({ parentId: pick(folders), title: label, url: `https://${label}.example/` });
  if (kind === 'folder') return api.create({ parentId: pick(folders), title: label });
  if (kind === 'separator' && dev.mode === 'firefox') return api.create({ parentId: pick(folders), type: 'separator' });
  if (kind === 'rename' && target.type !== 'separator') return api.update(target.id, { title: label });
  if (kind === 'url' && target.url !== undefined) return api.update(target.id, { url: `https://${label}.example/` });
  if (kind === 'move') {
    const own = new Set(inside(target));
    return api.move(target.id, { parentId: pick(folders.filter((id) => !own.has(id))), index: 0 });
  }
  if (kind === 'remove') return target.children ? api.removeTree(target.id) : api.remove(target.id);
  return undefined;
}

async function scenario(mode, applies, seed) {
  const rand = prng(seed);
  const world = createWorld();
  const dev = await world.extDevice(mode);
  const other = await world.extDevice(seed % 2 ? 'firefox' : 'chrome');
  let session = 'first';
  let time = 1_000_000;
  const start = () => {
    dev.engine = createEngine({
      bookmarks: dev.browser.api, storage: dev.storage, fetch: world.upstash.fetch, lock: (_name, fn) => fn(),
      session: async () => session, now: () => time,
    });
  };
  start();
  for (let i = 0; i < 8; i++) await edit(other, rand, `start${i}`);
  await other.run('manual');
  await dev.run('manual');
  time += WRITTEN_AFTER_MS;
  await dev.engine.dropWritten();

  // Every state the disk may be left in: before each call, and after the last one.
  const disks = [dev.browser.writeToDisk()];
  const unhook = dev.browser.beforeCall(() => void disks.push(dev.browser.writeToDisk()));
  for (let i = 0; i < applies; i++) {
    for (let n = 0; n < 1 + Math.floor(rand() * 3); n++) await edit(other, rand, `other${i}${n}`);
    await other.run('debounce');
    // Two own edits of one bookmark before a sync would leave a state that nobody recorded.
    if (rand() < 0.7) await edit(dev, rand, `mine${i}`);
    expect((await dev.run('debounce')).status).not.toBe('stopped');
  }
  unhook();
  disks.push(dev.browser.writeToDisk());

  const wanted = await serverTree(world);
  disks[Math.floor(rand() * disks.length)]();
  session = 'second';
  start();
  expect((await dev.run('startup')).status).not.toBe('stopped');
  expect((await dev.run('debounce')).status).not.toBe('stopped');
  await other.run('poll');
  const [before, after] = [lines(wanted), lines(await serverTree(world))];
  const gone = before.filter((l) => !after.includes(l));
  const came = after.filter((l) => !before.includes(l));
  if (gone.length || came.length) throw new Error([...gone.map((l) => `- ${l}`), ...came.map((l) => `+ ${l}`)].join('\n'));
  world.checkIsolation();
}

describe('a browser killed before it wrote its bookmarks', () => {
  for (const mode of ['chrome', 'firefox']) {
    for (const applies of [1, 2, 3]) {
      it(`${mode}, ${applies} syncs within the wait: nothing changes on the server`, { timeout: 60_000 }, async () => {
        const failed = [];
        for (let seed = 1; seed <= SEEDS; seed++) {
          try {
            await scenario(mode, applies, seed * 7919 + applies);
          } catch (error) {
            failed.push(`seed ${seed}:\n${error.message}`);
          }
        }
        expect(failed.length, failed.slice(0, 5).join('\n\n')).toBe(0);
      });
    }
  }
});

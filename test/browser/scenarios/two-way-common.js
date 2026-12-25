/* Shared by the two-way scenarios; not a scenario itself. */
import assert from 'node:assert/strict';

export const page = (title, path = title) => ({ title, url: `https://example.com/two-way/${encodeURIComponent(path)}` });
export const folder = (title, ...children) => ({ title, children });

/* Both browser pairs, with a short tag for names and prefixes. */
export const PAIRS = [['cc', 'chromium', 'chromium'], ['cf', 'chromium', 'firefox']];

/* Steps of one pair. A failed `check` is recorded and the next one still runs; `done` reports them all. */
export function stepsOf(h, tag) {
  const failed = [];
  return {
    step: (name, fn) => h.step(`${tag}: ${name}`, fn),
    check: (name, fn) => h.step(`${tag}: ${name}`, fn).catch(() => { failed.push(name); }),
    note: (label, value) => h.evidence(`${tag}: ${label}`, value),
    done: () => assert.deepEqual(failed, [], `${tag}: failed checks`),
  };
}

/* Starts one pair on a prefix of its own. */
export async function startPair(h, topic, [tag, kindA, kindB], pollMinutes) {
  const prefix = h.prefix(`two-way-${topic}-${tag}`);
  const a = await h.launch(kindA, { name: `${tag}-a` });
  const b = await h.launch(kindB, { name: `${tag}-b` });
  for (const d of [a, b]) {
    assert.equal((await d.configure({ prefix, deviceName: d.name, pollMinutes })).message, 'Saved.');
  }
  return { prefix, a, b };
}

/* Presses Sync now and fails unless the run finished. */
export async function sync(device) {
  const reply = await device.syncNow();
  assert.equal(reply.message, 'Sync finished.', `${device.name}: ${JSON.stringify(reply.status.last)}`);
  return reply.status;
}

/* The two devices and the newest stored snapshot hold the same tree. */
export async function assertConverged(h, prefix, a, b) {
  await h.assertSameTree(a, b);
  const { v, tree } = await h.storedTree(prefix);
  await h.assertSameTree(a, tree);
  await h.assertSameTree(b, tree);
  return { v, tree };
}

/* Children of a folder given by its path of titles, from a tree. */
export function childrenAt(tree, [root, ...titles]) {
  let list = tree[root];
  for (const title of titles) list = list.find((n) => n.children && n.title === title)?.children ?? [];
  return list;
}

/* Compact form of a list: `title`, `title<last url part>` when they differ, `Folder[...]`, `---`. */
export function brief(list) {
  return list.map((n) => {
    if (n.separator) return '---';
    if (n.children) return `${n.title}[${brief(n.children)}]`;
    const last = decodeURIComponent(n.url.split('/').pop());
    return last === n.title ? n.title : `${n.title}<${last}>`;
  }).join(',');
}

/* Runs `fn` for both pairs at once and reports the failures after both ended. */
export async function forPairs(fn) {
  const results = await Promise.allSettled(PAIRS.map(fn));
  const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
  if (failed.length) throw failed.length === 1 ? failed[0] : new AggregateError(failed, failed.map((e) => e.message).join('\n'));
}

/*
 * Shared by the encryption scenarios; not a scenario itself. Reads the raw Redis values and looks
 * for bookmarks in them, without the extension's own codec, so a mistake there cannot hide a leak.
 */
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

export const OLD_PASS = 'first pass – ngựa đúng';
export const NEW_PASS = 'second pass, still made up';

export const page = (title, slug = title.toLowerCase().replaceAll(' ', '-')) => ({ title, url: `https://example.com/${slug}` });

/* Words from titles and URLs that occur nowhere else in a profile. */
export const TREE = {
  toolbar: [
    page('Zebra notebook'),
    { title: 'Quokka folder', children: [page('Pelican ledger'), { title: 'Inner walrus', children: [page('Ocelot memo')] }] },
  ],
  other: [{ title: 'Đọc sau con hươu', url: 'https://example.com/h%C6%B0%C6%A1u' }],
};
export const NEEDLES = ['Zebra', 'Quokka', 'Pelican', 'walrus', 'Ocelot', 'Đọc sau con hươu', 'example.com', 'zebra-notebook', '"toolbar"'];

/* The profile's values exactly as stored: `{head, meta, devices: ['<id> <json>'], snaps: {<v>: <text>}}`. */
export async function dump(h, prefix) {
  const head = await h.redis.head(prefix);
  const versions = Array.from({ length: head + 1 }, (_, i) => i + 1);
  const [meta, registry, ...values] = await h.redis.pipeline([
    ['GET', `${prefix}meta`], ['HGETALL', `${prefix}devices`], ...versions.map((v) => ['GET', `${prefix}snap:${v}`]),
  ]);
  const snaps = Object.fromEntries(versions.map((v, i) => [v, values[i]]).filter(([, text]) => text !== null));
  // Redis returns hash fields in no fixed order.
  const devices = registry.flatMap((id, i) => (i % 2 ? [] : [`${id} ${registry[i + 1]}`])).sort();
  return { head, meta, devices, snaps };
}

/* Every string in a JSON value. */
function strings(value) {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}

/*
 * The words found in a stored value: in its text, in every base64 field, and in whatever gzip, zlib,
 * raw deflate or brotli makes of those bytes.
 */
export function found(text, words = NEEDLES) {
  const views = [Buffer.from(text)];
  for (const s of strings(JSON.parse(text))) views.push(Buffer.from(s), Buffer.from(s, 'base64'));
  for (const bytes of [...views]) {
    for (const open of [gunzipSync, inflateSync, inflateRawSync, brotliDecompressSync]) {
      try {
        views.push(open(bytes));
      } catch {
        // Not in this format.
      }
    }
  }
  return words.filter((w) => views.some((bytes) => bytes.includes(w) || bytes.includes(Buffer.from(w, 'utf16le'))));
}

/* Decrypts a stored snapshot as docs/data-format.md describes it, with Node's crypto only. Throws on a wrong passphrase. */
export function openWithNode(raw, prefix, v, passphrase) {
  const env = JSON.parse(raw.snaps[v]);
  const { kdf } = env.newEpoch ?? JSON.parse(raw.meta);
  const key = pbkdf2Sync(passphrase, Buffer.from(kdf.salt, 'base64'), kdf.iter, 32, 'sha256');
  const sealed = Buffer.from(env.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAAD(Buffer.from(`bookmark-sync|${prefix}|${env.epoch}|${v}`));
  decipher.setAuthTag(sealed.subarray(-16));
  const zipped = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  const text = String(env.comp === 'gzip' ? gunzipSync(zipped) : zipped);
  assert.equal(createHash('sha256').update(text).digest('hex'), env.hash);
  return text;
}

/* Asserts that no stored value of the profile shows a bookmark; `from` skips older snapshots. */
export function assertSealed(raw, { from = 1, words = NEEDLES } = {}) {
  const versions = Object.keys(raw.snaps).map(Number).filter((v) => v >= from);
  assert.ok(versions.length > 0, 'there is a snapshot to look at');
  for (const v of versions) {
    assert.equal(JSON.parse(raw.snaps[v]).enc, 'aes-gcm', `snap:${v} says it is encrypted`);
    assert.deepEqual(found(raw.snaps[v], words), [], `snap:${v} shows a bookmark`);
  }
  assert.deepEqual(found(raw.meta, words), []);
  assert.deepEqual(found(JSON.stringify(raw.devices), words), []);
  return versions;
}

/* Runs `fn` and asserts that it changed neither the stored values nor the device's bookmarks. */
export async function changesNothing(h, prefix, device, fn) {
  const before = [await dump(h, prefix), await device.tree()];
  const value = await fn();
  assert.deepEqual([await dump(h, prefix), await device.tree()], before);
  return value;
}

/* Asserts that an action was refused with this stop reason and page text. */
export function assertStopped(reply, stop, text) {
  assert.equal(reply.ok, false);
  assert.equal(reply.status.last.status, 'stopped');
  assert.equal(reply.status.last.stop, stop);
  assert.match(reply.message, text);
}

/* Syncs by button, asserting that it was not refused. */
export async function sync(...devices) {
  for (const d of devices) assert.equal((await d.syncNow()).message, 'Sync finished.', d.name);
}

/* Opens a guarded action and cancels it. */
export async function cancel(device, label) {
  await device.press(label, { wait: false });
  await device.press('Cancel', { wait: false });
}

export const deleteLabel = (n) => `Delete ${n} old snapshot${n === 1 ? '' : 's'} from the server`;

/* The derived keys the extension keeps, without their names, which hold the endpoint. */
export function storedKeys(device) {
  return device.page.evaluate(async () => {
    const result = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open('bookmark-sync-keys'));
    const keys = await result(db.transaction('keys').objectStore('keys').getAll());
    db.close();
    return keys.map((k) => ({ type: k.type, algorithm: k.algorithm.name, bits: k.algorithm.length, extractable: k.extractable }));
  });
}

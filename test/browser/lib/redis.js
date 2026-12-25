/* Raw reads and writes with the same ACL token the extension uses. */
import { gunzipSync } from 'node:zlib';
import { decodeEnvelope, parseEnvelope } from '../../../src/core/codec.js';
import { deriveKey, snapshotCipher } from '../../../src/core/crypto.js';

/* Snapshots deleted beyond the highest version seen, in case a commit landed after the last look. */
const CLEANUP_MARGIN = 20;

/**
 * @param {{url: string, token: string}} options
 * @returns {object}
 */
export function createRedis({ url, token }) {
  const base = url.replace(/\/+$/, '');
  let commands = 0;
  /* Highest version seen under each prefix, so cleanup knows which names to delete. */
  const seen = new Map();

  async function pipeline(list) {
    commands += list.length;
    const res = await fetch(`${base}/pipeline`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(list),
    });
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error(`redis: HTTP ${res.status} ${body.error ?? ''}`);
    return body.map((reply, i) => {
      if (reply.error !== undefined) throw new Error(`redis ${list[i][0]}: ${reply.error}`);
      return reply.result;
    });
  }
  const cmd = async (...args) => (await pipeline([args]))[0];

  const saw = (prefix, v) => {
    const top = Math.max(seen.get(prefix) ?? 0, v);
    seen.set(prefix, top);
    return top;
  };
  async function head(prefix) {
    const score = await cmd('ZSCORE', `${prefix}head`, 'h');
    const v = score === null ? 0 : Number(score);
    saw(prefix, v);
    return v;
  }
  const json = async (key) => {
    const text = await cmd('GET', key);
    return text === null ? null : JSON.parse(text);
  };
  const meta = (prefix) => json(`${prefix}meta`);
  const envelope = (prefix, v) => json(`${prefix}snap:${v}`);

  async function devices(prefix) {
    const flat = (await cmd('HGETALL', `${prefix}devices`)) ?? [];
    const out = {};
    for (let i = 0; i < flat.length; i += 2) out[flat[i]] = JSON.parse(flat[i + 1]);
    return out;
  }

  /*
   * The stored tree of one version, null when it is absent. A plain profile is
   * decoded with Node's zlib, not with the extension's codec.
   */
  async function snapshotTree(prefix, v, passphrase) {
    const env = await envelope(prefix, v);
    if (env === null) return null;
    if (env.enc === 'none') {
      const bytes = Buffer.from(env.data, 'base64');
      return JSON.parse(String(env.comp === 'gzip' ? gunzipSync(bytes) : bytes));
    }
    if (passphrase === undefined) throw new Error('the snapshot is encrypted: pass the passphrase');
    const kdf = env.newEpoch?.kdf ?? (await meta(prefix)).kdf;
    const cipher = snapshotCipher(await deriveKey(passphrase, kdf), prefix, env.epoch, v);
    return decodeEnvelope(parseEnvelope(JSON.stringify(env), v), cipher);
  }

  const names = (prefix, top) =>
    ['meta', 'head', 'devices', ...Array.from({ length: top }, (_, i) => `snap:${i + 1}`)].map((suffix) => prefix + suffix);

  /* The profile's existing keys, looking for snapshots up to one past the highest version seen. */
  async function keys(prefix) {
    await head(prefix);
    const all = names(prefix, seen.get(prefix) + 1);
    const found = await pipeline(all.map((name) => ['EXISTS', name]));
    return all.filter((_, i) => found[i] === 1);
  }

  /* Deletes a profile's keys by name: the ACL user can neither SCAN nor use patterns. */
  async function deleteProfile(prefix) {
    await head(prefix);
    const all = names(prefix, seen.get(prefix) + CLEANUP_MARGIN);
    const deleted = await cmd('DEL', ...all);
    return { deleted, left: await cmd('EXISTS', ...all) };
  }

  return { cmd, pipeline, head, meta, envelope, devices, snapshotTree, keys, deleteProfile, saw, commands: () => commands };
}

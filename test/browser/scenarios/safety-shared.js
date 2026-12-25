/* Helpers shared by the safety scenarios; not a scenario itself. */
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { normalize } from '../lib/tree.js';

/**
 * Made-up bookmarks: `<label> 1`, `<label> 2`, ...
 * @param {string} label
 * @param {number} count
 * @returns {{title: string, url: string}[]}
 */
export const pages = (label, count) =>
  Array.from({ length: count }, (_, i) => ({ title: `${label} ${i + 1}`, url: `https://example.com/${label}/${i + 1}` }));

/**
 * Number of bookmarks, folders and separators in a `device.tree()`.
 * @param {object} tree
 * @returns {number}
 */
export function countNodes(tree) {
  const count = (list) => list.reduce((n, node) => n + 1 + count(node.children ?? []), 0);
  return Object.values(tree).reduce((n, list) => n + count(list), 0);
}

/**
 * Titles of every node, in document order.
 * @param {object} tree
 * @returns {string[]}
 */
export function titles(tree) {
  const walk = (list) => list.flatMap((n) => [n.title, ...walk(n.children ?? [])]);
  return Object.values(tree).flatMap(walk);
}

/**
 * Downloads a backup through the options page and returns it in the shape of `device.tree()`.
 * @param {object} device
 * @param {'now' | 'earlier'} which
 * @returns {Promise<object>}
 */
export async function backupOf(device, which) {
  // Chromium overwrites a download of the same name here, and downloadBackup() waits for a new name.
  for (const file of await readdir(device.downloads)) await rm(path.join(device.downloads, file));
  const { tree } = await device.downloadBackup(which);
  const pinned = await device.scoped('pinned');
  return normalize(tree[0], device.kind === 'chromium' ? pinned?.menu ?? null : null);
}

/**
 * Removes several nodes.
 * @param {object} device
 * @param {unknown[]} refs
 */
export async function removeAll(device, refs) {
  for (const ref of refs) await device.remove(ref);
}

/**
 * Presses "Sync now" and checks how the run ended.
 * @param {object} device
 * @param {...string} statuses Accepted `last.status` values, or a stop reason.
 * @returns {Promise<object>}
 */
export async function syncAs(device, ...statuses) {
  const result = await device.syncNow({ timeout: 600_000 });
  const { last } = result.status;
  const got = last.stop ?? last.status;
  assert.ok(statuses.includes(got), `${device.name}: expected ${statuses.join(' or ')}, got ${got}: ${result.message} ${last.message ?? ''}`);
  return result;
}

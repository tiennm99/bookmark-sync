/**
 * Works out, after a browser restart, which of the last changes never reached
 * the browser's own bookmark file. Chromium writes it seconds after a change,
 * while `storage.local` survives a kill at once: without this check, `base`
 * would name bookmarks the browser lost, and the next merge would read them
 * as deleted by the user and delete them on every device.
 * @module ext/unwritten
 */

import { ROOT_KEYS, SCHEMA } from '../core/codec.js';

/** @import { Tree, TreeNode } from '../core/codec.js' */
/** @import { IdMap, LocalTree, LocalNode } from './local-tree.js' */
/** @import { BrowserNode } from './roots.js' */

/**
 * @typedef {object} FlatNode
 * @property {'b' | 'f' | 's'} t
 * @property {string} n
 * @property {string | undefined} u
 * @property {string} parent Parent gid or root key; `''` under an unmapped folder.
 */

/**
 * @typedef {object} FlatTree
 * @property {Map<string, FlatNode>} nodes
 * @property {Map<string, string[]>} kids Parent gid or root key → child gids in order.
 */

const ROOT_SET = new Set(/** @type {readonly string[]} */ (ROOT_KEYS));

/**
 * Flattens a canonical or a local tree, without unmapped nodes and without
 * the subtrees of `skip`.
 * @param {Tree | LocalTree} tree
 * @param {ReadonlySet<string>} skip
 * @returns {FlatTree}
 */
function flatten(tree, skip) {
  /** @type {FlatTree} */
  const out = { nodes: new Map(), kids: new Map() };
  /**
   * @param {(TreeNode | LocalNode)[]} nodes
   * @param {string} parent
   */
  const walk = (nodes, parent) => {
    /** @type {string[]} */
    const list = [];
    for (const node of nodes) {
      const gid = 'g' in node ? node.g : node.gid;
      if (gid !== null && skip.has(gid)) continue;
      if (gid !== null) {
        list.push(gid);
        out.nodes.set(gid, { t: node.t, n: node.n, u: 'u' in node ? node.u : undefined, parent });
      }
      if ('c' in node && node.c) walk(node.c, gid ?? '');
    }
    out.kids.set(parent, list);
  };
  for (const key of ROOT_KEYS) walk(tree.roots[key], key);
  return out;
}

/**
 * The base that fits what the browser holds: `after`, less every change that
 * led to it and is missing on disk. Merging with it brings the missing changes
 * again from the server and keeps the edits the user made since. Per node:
 *
 * - A node of `after` that is not on disk was lost, unless `base` and every
 *   tree in between have it: then the user deleted it, and the result keeps it.
 *   Without a `base`, even the first tree in between may not have been written.
 * - A node that is on disk and in an older tree, but not in `after`, is a lost
 *   removal: the base has it, so it is removed again, unless the user edited it since.
 * - A title, URL, parent or child order that is as in an older tree is a lost
 *   change: the base takes the value on disk. Any other value is a user edit.
 *
 * Undoing within seconds exactly what a sync brought looks like a loss, so the
 * sync brings that one change again.
 * @param {object} trees
 * @param {Tree | null} trees.base The base from before the changes, which was surely written; null
 *   when they began with a first sync or a replace.
 * @param {Tree[]} trees.between The trees the browser held since then: before every apply, and
 *   after every one but the last.
 * @param {Tree} trees.after What the browser held after the last apply.
 * @param {LocalTree} trees.disk What the browser holds now.
 * @param {ReadonlySet<string>} trees.skip Gids the browser cannot hold; they are never in the result.
 * @returns {Tree | null} Null when nothing is missing.
 */
export function baseOnDisk({ base, between, after, disk, skip }) {
  const olds = [...(base ? [base] : []), ...between].map((tree) => flatten(tree, skip));
  const want = flatten(after, skip);
  const have = flatten(disk, skip);
  let missing = false;
  /** @type {Map<string, FlatNode>} */
  const nodes = new Map();

  /**
   * The value the base takes for one field of a node that is on disk.
   * @template {'n' | 'u' | 'parent'} F
   * @param {string} gid
   * @param {F} field
   * @returns {FlatNode[F]}
   */
  const settled = (gid, field) => {
    const wanted = /** @type {FlatNode} */ (want.nodes.get(gid))[field];
    const now = /** @type {FlatNode} */ (have.nodes.get(gid))[field];
    if (now === wanted || !olds.some((old) => old.nodes.get(gid)?.[field] === now)) return wanted;
    missing = true;
    return now;
  };
  for (const [gid, node] of want.nodes) {
    if (have.nodes.has(gid)) nodes.set(gid, { t: node.t, n: settled(gid, 'n'), u: settled(gid, 'u'), parent: settled(gid, 'parent') });
    else if (base && olds.every((old) => old.nodes.has(gid))) nodes.set(gid, { ...node });
    else missing = true;
  }
  for (const [gid, node] of have.nodes) {
    if (want.nodes.has(gid)) continue;
    const known = olds.flatMap((old) => old.nodes.get(gid) ?? []);
    const newest = known.at(-1);
    if (!newest) continue;
    const older = (/** @type {'n' | 'u' | 'parent'} */ field) => (known.some((old) => old[field] === node[field]) ? node : newest);
    nodes.set(gid, { t: node.t, n: older('n').n, u: older('u').u, parent: older('parent').parent });
    missing = true;
  }

  // Every parent must be a root or a folder of the result, without a cycle.
  const isParent = (/** @type {string} */ key) => ROOT_SET.has(key) || nodes.get(key)?.t === 'f';
  for (const [gid, node] of nodes) {
    if (!isParent(node.parent)) node.parent = [have, ...olds].map((tree) => tree.nodes.get(gid)?.parent ?? '').find(isParent) ?? 'other';
  }
  for (const [gid, node] of nodes) {
    const seen = new Set([gid]);
    for (let key = node.parent; !ROOT_SET.has(key); key = /** @type {FlatNode} */ (nodes.get(key)).parent) {
      if (seen.has(key)) {
        node.parent = 'other';
        break;
      }
      seen.add(key);
    }
  }

  // Child order: as wanted, unless the shared children are still in an older order.
  /** @type {Map<string, string[]>} */
  const kids = new Map();
  for (const [gid, { parent }] of nodes) kids.set(parent, [...(kids.get(parent) ?? []), gid]);
  for (const [parent, list] of kids) {
    const here = new Set(list);
    const wanted = want.kids.get(parent) ?? [];
    const now = have.kids.get(parent) ?? [];
    const shared = new Set(wanted.filter((gid) => here.has(gid) && now.includes(gid)));
    const order = (/** @type {string[]} */ gids) => gids.filter((gid) => shared.has(gid)).join();
    const lost = order(now) !== order(wanted)
      && olds.some((old) => order(old.kids.get(parent) ?? []) === order(now));
    if (lost) missing = true;
    const [first, second] = lost ? [now, wanted] : [wanted, now];
    kids.set(parent, interleave(list, first, second));
  }
  if (!missing) return null;

  /**
   * @param {string} key
   * @returns {TreeNode[]}
   */
  const build = (key) => (kids.get(key) ?? []).map((g) => {
    const { t, n, u } = /** @type {FlatNode} */ (nodes.get(g));
    if (t === 's') return { g, t, n: '' };
    return t === 'b' ? { g, t, n, u: /** @type {string} */ (u) } : { g, t, n, c: build(g) };
  });
  return { schema: SCHEMA, roots: { toolbar: build('toolbar'), menu: build('menu'), other: build('other'), mobile: build('mobile') } };
}

/**
 * `set` in the order of `first`; what only `second` holds goes after its
 * nearest preceding sibling there, and the rest goes last.
 * @param {string[]} set
 * @param {string[]} first
 * @param {string[]} second
 * @returns {string[]}
 */
function interleave(set, first, second) {
  const wanted = new Set(set);
  const out = first.filter((gid) => wanted.has(gid));
  const placed = new Set(out);
  let at = 0;
  for (const gid of second) {
    if (!wanted.has(gid)) continue;
    if (placed.has(gid)) {
      at = out.indexOf(gid) + 1;
    } else {
      out.splice(at, 0, gid);
      placed.add(gid);
      at += 1;
    }
  }
  return [...out, ...set.filter((gid) => !placed.has(gid))];
}

/**
 * Fits `idMap` to the nodes the browser holds after a restart. Entries that
 * name another node by now are dropped: Chrome gives the ids of nodes it lost
 * out again, and the new node has another creation time. Then a gid whose node
 * is not there takes an older entry whose node is, which is the case when a
 * sync removed or replaced that node and the change was lost. Last, on Chrome,
 * an entry whose node is gone gets a negative id, which Chrome never gives out:
 * the gid stays known for matching, but the next new node cannot be taken for it.
 * @param {IdMap} idMap Changed in place.
 * @param {[string, string, number?][]} older Gid, local id and creation time.
 * @param {BrowserNode} treeRoot `(await getTree())[0]`.
 * @param {boolean} reusesIds True on Chrome; Firefox ids are random.
 * @returns {void}
 */
export function restoreIds(idMap, older, treeRoot, reusesIds) {
  /** @type {Map<string, number | undefined>} */
  const live = new Map();
  const stack = [treeRoot];
  while (stack.length) {
    const node = /** @type {BrowserNode} */ (stack.pop());
    live.set(node.id, node.dateAdded);
    stack.push(...(node.children ?? []));
  }
  const isSame = (/** @type {string} */ localId, /** @type {number | undefined} */ born) => {
    const now = live.get(localId);
    return live.has(localId) && !(reusesIds && born !== undefined && now !== undefined && born !== now);
  };
  for (const [localId, gid] of [...idMap.byLocal]) {
    if (!live.has(localId) || isSame(localId, idMap.born?.get(localId))) continue;
    idMap.byLocal.delete(localId);
    idMap.born?.delete(localId);
    if (idMap.byGid.get(gid) === localId) idMap.byGid.delete(gid);
  }
  for (const [gid, localId, born] of older) {
    if (live.has(idMap.byGid.get(gid) ?? '') || idMap.byLocal.has(localId) || !isSame(localId, born)) continue;
    idMap.byGid.set(gid, localId);
    idMap.byLocal.set(localId, gid);
    if (born !== undefined) idMap.born?.set(localId, born);
  }
  if (!reusesIds) return;
  for (const localId of [...idMap.byLocal.keys()]) if (!live.has(localId)) idMap.byLocal.delete(localId);
  for (const [gid, localId] of [...idMap.byGid]) {
    if (live.has(localId) || localId.startsWith('-')) continue;
    idMap.byGid.set(gid, `-${localId}`);
    idMap.byLocal.set(`-${localId}`, gid);
  }
}

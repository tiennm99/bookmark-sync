/* Bookmark trees in one shape for both browsers. */

export const ROOTS = ['toolbar', 'menu', 'other', 'mobile'];
const GECKO_IDS = { toolbar: 'toolbar_____', menu: 'menu________', other: 'unfiled_____', mobile: 'mobile______' };
const FOLDER_TYPES = { toolbar: 'bookmarks-bar', other: 'other', mobile: 'mobile' };

/**
 * Local ids of the four roots, null for one this browser does not have (yet).
 * @param {object} root `(await bookmarks.getTree())[0]`
 * @param {string | null} menuId Chromium: id of the extension's "Bookmarks Menu" folder.
 * @returns {Record<string, string | null>}
 */
export function rootIds(root, menuId) {
  const top = root.children ?? [];
  if (root.id === 'root________') {
    return Object.fromEntries(ROOTS.map((r) => [r, top.some((n) => n.id === GECKO_IDS[r]) ? GECKO_IDS[r] : null]));
  }
  const local = top.filter((n) => n.syncing !== true);
  const byType = Object.entries(FOLDER_TYPES).map(([r, type]) => [r, local.find((n) => n.folderType === type)?.id ?? null]);
  return { ...Object.fromEntries(byType), menu: menuId };
}

/* Every node of a `getTree()` root by id. */
export function indexNodes(root) {
  const byId = new Map();
  const walk = (node) => {
    byId.set(node.id, node);
    (node.children ?? []).forEach(walk);
  };
  walk(root);
  return byId;
}

function plain(node, skipId) {
  if (node.type === 'separator') return { separator: true };
  if (node.url !== undefined) return { title: node.title, url: node.url };
  return { title: node.title, children: (node.children ?? []).filter((n) => n.id !== skipId).map((n) => plain(n, skipId)) };
}

/*
 * `{toolbar, menu, other, mobile}`, each a list of `{title, url}`,
 * `{title, children}` or `{separator: true}`. Chromium's menu folder is lifted
 * out of Other bookmarks into `menu`.
 */
export function normalize(root, menuId) {
  const byId = indexNodes(root);
  const ids = rootIds(root, menuId);
  return Object.fromEntries(ROOTS.map((r) => [r, byId.has(ids[r]) ? plain(byId.get(ids[r]), menuId).children : []]));
}

/* A stored tree (`{roots: {toolbar: [{g, t, n, u, c}], ...}}`) in the same shape. */
export function normalizeStored(tree) {
  const one = (n) => {
    if (n.t === 's') return { separator: true };
    return n.t === 'f' ? { title: n.n, children: n.c.map(one) } : { title: n.n, url: n.u };
  };
  return Object.fromEntries(ROOTS.map((r) => [r, tree.roots[r].map(one)]));
}

/* Drops what Chromium cannot hold: separators and `place:` queries. */
export function withoutFirefoxOnly(tree) {
  const keep = (list) => list
    .filter((n) => !n.separator && !n.url?.startsWith('place:'))
    .map((n) => (n.children ? { ...n, children: keep(n.children) } : n));
  return Object.fromEntries(Object.entries(tree).map(([r, list]) => [r, keep(list)]));
}

/* One line per node, `root[index][index] title <url>`; folders end with `/`. */
export function lines(tree) {
  const out = [];
  const walk = (list, path) => list.forEach((n, i) => {
    const at = `${path}[${i}]`;
    out.push(`${at} ${n.separator ? '---' : n.title}${n.url ? ` <${n.url}>` : ''}${n.children ? '/' : ''}`);
    if (n.children) walk(n.children, at);
  });
  for (const r of ROOTS) walk(tree[r] ?? [], r);
  return out;
}

/* Lines found in only one of two trees; both lists are empty when the trees are equal. */
export function difference(a, b) {
  const [first, second] = [lines(a), lines(b)];
  return { onlyFirst: first.filter((l) => !second.includes(l)), onlySecond: second.filter((l) => !first.includes(l)) };
}

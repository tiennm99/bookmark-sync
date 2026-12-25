/**
 * Builds the unpacked extension into dist/chrome and dist/firefox: copies
 * src/, ui/ and the icons and writes a per-browser manifest.json.
 * Usage: node scripts/build.js [chrome|firefox]...  (no argument builds both)
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

/**
 * Firefox floor: MV3 (109), `background.type: "module"` (112),
 * `optional_host_permissions` (128), CompressionStream (113), and
 * `gecko.data_collection_permissions` (140, required for new AMO
 * submissions), per MDN browser-compat-data. There is no `gecko_android`
 * key: its presence would offer the extension on Android, which has no
 * bookmarks API. web-ext lint therefore warns that Android 140 lacks
 * `data_collection_permissions`; that warning is expected.
 */
const FIREFOX_MIN_VERSION = '140.0';

const BACKGROUND = 'src/ext/background.js';

/** Drawn from icons/icon.svg, and icons/icon-small.svg for 16 and 32 pixels. */
const ICONS = Object.fromEntries([16, 32, 48, 128].map((size) => [size, `icons/icon-${size}.png`]));

/**
 * Manifest keys shared by both browsers.
 * @returns {Record<string, unknown>}
 */
function baseManifest() {
  return {
    manifest_version: 3,
    name: 'bookmark-sync',
    version: pkg.version,
    description: pkg.description,
    homepage_url: pkg.homepage,
    icons: ICONS,
    permissions: ['bookmarks', 'alarms', 'storage', 'unlimitedStorage', 'notifications', 'idle'],
    optional_host_permissions: ['https://*/*'],
    action: { default_title: 'bookmark-sync', default_popup: 'ui/popup.html', default_icon: ICONS },
    options_ui: { page: 'ui/options.html', open_in_tab: true },
  };
}

/** @type {Record<string, () => Record<string, unknown>>} */
const MANIFESTS = {
  chrome: () => ({
    ...baseManifest(),
    background: { service_worker: BACKGROUND, type: 'module' },
  }),
  firefox: () => ({
    ...baseManifest(),
    background: { scripts: [BACKGROUND], type: 'module' },
    browser_specific_settings: {
      gecko: {
        id: 'bookmark-sync@redisusers',
        strict_min_version: FIREFOX_MIN_VERSION,
        // What leaves the browser, though only for the user's own database: Mozilla's
        // policy counts any data handled outside the browser. Firefox shows it at install.
        data_collection_permissions: { required: ['bookmarksInfo', 'authenticationInfo'] },
      },
    },
  }),
};

/**
 * Builds one browser target.
 * @param {string} target
 * @returns {Promise<void>}
 */
async function build(target) {
  const out = path.join(root, 'dist', target);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const dir of ['src', 'ui']) {
    await cp(path.join(root, dir), path.join(out, dir), { recursive: true });
  }
  for (const icon of Object.values(ICONS)) await cp(path.join(root, icon), path.join(out, icon));
  const manifest = MANIFESTS[target]();
  await writeFile(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`built dist/${target}`);
}

const targets = process.argv.slice(2);
for (const target of targets.length ? targets : Object.keys(MANIFESTS)) {
  if (!MANIFESTS[target]) {
    console.error(`unknown target: ${target} (expected ${Object.keys(MANIFESTS).join(' or ')})`);
    process.exit(1);
  }
  await build(target);
}

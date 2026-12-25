/* What a scenario gets: devices, a prefix of its own, raw Redis access, steps and evidence. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Device } from './device.js';
import { sleep, waitFor } from './processes.js';
import { createRedis } from './redis.js';
import { ROOTS, difference, normalizeStored, withoutFirefoxOnly } from './tree.js';

const KINDS = ['chromium', 'firefox'];

/**
 * @param {{scenario: string, url: string, token: string, prefix: string, out: string}} options
 * @returns {object} What a scenario receives.
 */
export function createHarness({ scenario, url, token, prefix: base, out }) {
  const host = new URL(url).hostname;
  const secrets = [token, encodeURIComponent(url), url, host].filter(Boolean);
  const redact = (text) => secrets.reduce((t, s) => t.replaceAll(s, '<redacted>'), String(text));
  const log = (text) => console.log(redact(text));

  const allowedHosts = new Set([host]);
  const redis = createRedis({ url, token });
  const started = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = (name) => path.join(out, `${scenario}-${started}-${name}`);
  /** @type {Device[]} */
  const devices = [];
  const prefixes = new Set();
  const steps = [];
  const evidence = [];

  const h = {
    redis,
    redact,
    sleep,
    waitFor,
    devices,

    /* A new profile prefix for this scenario; its keys are deleted at the end. */
    prefix(label = scenario) {
      const p = `${base}${label.slice(0, 64 - base.length - 8)}-${randomBytes(3).toString('hex')}:`;
      prefixes.add(p);
      return p;
    },

    /**
     * Starts a browser on a new profile, without bookmarks unless `keepDefaultBookmarks` is set.
     * @param {'chromium' | 'firefox'} kind
     * @param {{name?: string, prefs?: Record<string, unknown>, keepDefaultBookmarks?: boolean}} [options]
     *   `prefs` are extra Firefox preferences.
     * @returns {Promise<Device>}
     */
    async launch(kind, { name = `${kind}-${devices.length + 1}`, prefs = {}, keepDefaultBookmarks = false } = {}) {
      if (!KINDS.includes(kind)) throw new Error(`unknown browser: ${kind}`);
      const device = new Device({
        name, kind, prefs, allowedHosts,
        dir: path.join('/tmp/devices', name),
        credentials: { url, token },
        onLine: (line) => { void appendFile(outFile(`${name}.log`), `${redact(line)}\n`); },
      });
      devices.push(device);
      await device.open();
      if (!keepDefaultBookmarks) await device.clearBookmarks();
      log(`     ${name}: ${await device.running.browser.version()}`);
      return device;
    },

    /* Lets the devices reach another host; without it only the database is reachable. */
    allowHost: (name) => allowedHosts.add(name),

    /* Runs one named step. A failure saves a screenshot of every device and ends the scenario. */
    async step(name, fn) {
      const begin = Date.now();
      try {
        const value = await fn();
        steps.push({ name, result: 'pass', ms: Date.now() - begin });
        log(`PASS ${name} (${Date.now() - begin} ms)`);
        return value;
      } catch (error) {
        steps.push({ name, result: 'fail', ms: Date.now() - begin, error: redact(error?.stack ?? error) });
        log(`FAIL ${name}: ${error?.message ?? error}`);
        for (const d of devices) await h.screenshot(d, 'failure').catch(() => {});
        throw error;
      }
    },

    /* Records and prints something observed, with the credentials removed. */
    evidence(label, value) {
      const text = redact(typeof value === 'string' ? value : JSON.stringify(value));
      evidence.push({ label, value: text });
      log(`     ${label}: ${text}`);
    },

    /* Saves a picture of a device's options page, credentials blanked, in the output folder. */
    async screenshot(device, name) {
      const file = outFile(`${device.name}-${name}.png`);
      await device.screenshot(file);
      return path.basename(file);
    },

    /**
     * Compares two trees, each a Device or a `{toolbar, menu, other, mobile}` object. Separators and
     * `place:` URLs are left out when a Chromium device takes part, unless `strict` is set.
     * @param {Device | object} a
     * @param {Device | object} b
     * @param {{strict?: boolean}} [options]
     * @returns {Promise<{equal: boolean, onlyFirst: string[], onlySecond: string[]}>}
     */
    async compare(a, b, options) {
      const strict = options?.strict === true;
      let trees = await Promise.all([a, b].map((x) => (x instanceof Device ? x.tree() : fullTree(x))));
      if (!strict && [a, b].some((x) => x.kind === 'chromium')) trees = trees.map(withoutFirefoxOnly);
      const diff = difference(...trees);
      return { equal: diff.onlyFirst.length + diff.onlySecond.length === 0, ...diff };
    },

    /* Asserts that two trees are the same; see `compare`. */
    async assertSameTree(a, b, options) {
      const { equal, ...diff } = await h.compare(a, b, options);
      assert.ok(equal, `the trees differ: ${JSON.stringify(diff, null, 1)}`);
    },

    /* Waits, without Redis commands, until two trees are the same. */
    async waitForSameTree(a, b, { timeout = 120_000, ...options } = {}) {
      try {
        await waitFor(async () => (await h.compare(a, b, options)).equal, { timeout, every: 2000, what: 'the same tree' });
      } catch {
        await h.assertSameTree(a, b, options);
      }
    },

    /* The newest stored tree in the same shape as `device.tree()`, with its version. */
    async storedTree(prefix, { v, passphrase } = {}) {
      const version = v ?? await redis.head(prefix);
      const tree = await redis.snapshotTree(prefix, version, passphrase);
      return { v: version, tree: tree && normalizeStored(tree) };
    },

    /* Closes the devices, deletes the scenario's keys and reports. */
    async finish(error) {
      const failures = error ? [redact(error?.stack ?? error)] : [];
      for (const d of devices) {
        for (const e of d.errors()) failures.push(`${d.name}: extension error: ${redact(e.text)}`);
      }
      const consoles = Object.fromEntries(devices.map((d) => [d.name, d.console.map((e) => ({ ...e, text: redact(e.text) }))]));
      for (const d of devices) await d.close().catch((e) => failures.push(`${d.name}: close: ${redact(e.message)}`));
      for (const p of prefixes) {
        const { deleted, left } = await redis.deleteProfile(p).catch((e) => ({ deleted: 0, left: redact(e.message) }));
        log(`     cleanup ${p}: deleted ${deleted}, left ${left}`);
        if (left !== 0) failures.push(`cleanup of ${p}: left ${left}`);
      }
      const report = { scenario, result: failures.length ? 'fail' : 'pass', failures, steps, evidence, consoles, harnessCommands: redis.commands() };
      await writeFile(outFile('report.json'), `${redact(JSON.stringify(report, null, 2))}\n`);
      for (const f of failures) log(`FAIL ${f}`);
      log(`${failures.length ? 'FAIL' : 'PASS'} ${scenario}: ${steps.length} steps, ${redis.commands()} harness Redis commands`);
      return failures.length === 0;
    },
  };
  return h;
}

/* Fills in the roots a scenario left out of an expected tree. */
function fullTree(tree) {
  return Object.fromEntries(ROOTS.map((r) => [r, tree[r] ?? []]));
}

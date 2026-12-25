/*
 * Starts one real browser on one profile folder, with the built extension
 * installed, and connects Puppeteer to it. The browsers are started directly,
 * not through Puppeteer, so only the settings listed here differ from a normal run.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { sleep, start, stop, waitFor } from './processes.js';

const EXTENSIONS = '/work/extension';
const GECKO_ADDON_ID = 'bookmark-sync@redisusers';
/* Firefox picks a random UUID for each profile; a fixed one makes the page address known. */
const GECKO_UUID = '5b0c4c3e-6d1f-4a52-9f57-2f1c5b7f4a10';
const START_TIMEOUT = 60_000;

/* Chromium's id for an unpacked extension: the first 32 hex digits of the path's SHA-256, written as a to p. */
function unpackedId(dir) {
  const hex = createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/* Waits for the address the browser prints, or fails with its last output. */
async function debuggerAddress(child, log, pattern) {
  return waitFor(() => {
    if (child.exitCode !== null) throw new Error(`the browser exited with ${child.exitCode}:\n${log.slice(-15).join('\n')}`);
    return log.map((line) => pattern.exec(line)?.[1]).find(Boolean);
  }, { timeout: START_TIMEOUT, what: 'the browser to start' });
}

/** @returns {{classify: (line: string) => {text: string, fatal: boolean} | null}} */
const chromiumLog = {
  /* A console line of an extension page or worker; a console error counts as an extension error. */
  classify(line) {
    if (!line.includes('chrome-extension://')) return null;
    const match = /:(INFO|WARNING|ERROR):CONSOLE[^\]]*\] (.*)$/.exec(line);
    if (!match) return null;
    return { text: match[2], fatal: /Uncaught|bookmark-sync:/.test(match[2]) };
  },
};

const firefoxLog = {
  /* `console.<level>:` lines from content, and `JavaScript error:` lines that name the extension. */
  classify(line) {
    if (/^JavaScript error: moz-extension:/.test(line)) return { text: line, fatal: true };
    if (/^console\.(error|warn)/.test(line)) return { text: line, fatal: line.includes('bookmark-sync:') };
    return null;
  },
};

async function launchChromium({ profile, display, proxyPort, onLine }) {
  const dir = path.join(EXTENSIONS, 'chrome');
  const log = [];
  const child = start('/usr/lib/chromium/chromium', [
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    `--load-extension=${dir}`,
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--enable-logging=stderr',
    '--window-size=1200,900',
    'about:blank',
  ], display.env, (line) => { log.push(line); onLine(line); });
  const browserWSEndpoint = await debuggerAddress(child, log, /DevTools listening on (ws:\S+)/);
  const browser = await puppeteer.connect({
    browserWSEndpoint,
    defaultViewport: null,
    // An attached debugger would keep the service worker alive for ever.
    targetFilter: (target) => target.type() !== 'service_worker',
  });
  return { browser, child, origin: `chrome-extension://${unpackedId(dir)}` };
}

function firefoxPrefs({ proxyPort, downloads, extra }) {
  return {
    // The build is not signed by Mozilla; Firefox ESR may be told to accept that.
    'xpinstall.signatures.required': false,
    'extensions.autoDisableScopes': 0,
    'extensions.webextensions.uuids': JSON.stringify({ [GECKO_ADDON_ID]: GECKO_UUID }),
    'network.proxy.type': 1,
    'network.proxy.http': '127.0.0.1',
    'network.proxy.http_port': proxyPort,
    'network.proxy.ssl': '127.0.0.1',
    'network.proxy.ssl_port': proxyPort,
    'browser.dom.window.dump.enabled': true,
    'devtools.console.stdout.content': true,
    'browser.startup.page': 0,
    'browser.aboutwelcome.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'browser.download.folderList': 2,
    'browser.download.dir': downloads,
    ...extra,
  };
}

async function launchFirefox({ profile, display, proxyPort, downloads, prefs, onLine }) {
  await mkdir(path.join(profile, 'extensions'), { recursive: true });
  await copyFile(path.join(EXTENSIONS, 'firefox.xpi'), path.join(profile, 'extensions', `${GECKO_ADDON_ID}.xpi`));
  const userJs = Object.entries(firefoxPrefs({ proxyPort, downloads, extra: prefs }))
    .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`).join('');
  await writeFile(path.join(profile, 'user.js'), userJs);
  const log = [];
  const child = start('firefox-esr', [
    '--profile', profile, '--no-remote', '--remote-allow-system-access', '--remote-debugging-port=0', '--width=1200', '--height=900', 'about:blank',
  ], display.env, (line) => { log.push(line); onLine(line); });
  const address = await debuggerAddress(child, log, /WebDriver BiDi listening on (ws:\S+)/);
  const browser = await puppeteer.connect({
    browserWSEndpoint: `${address}/session`, protocol: 'webDriverBiDi', defaultViewport: null,
  });
  return { browser, child, origin: `moz-extension://${GECKO_UUID}` };
}

/**
 * @param {'chromium' | 'firefox'} kind
 * @param {object} options
 * @param {(line: string) => void} options.onLine Every line the browser prints.
 * @returns {Promise<{browser: import('puppeteer-core').Browser, origin: string, close: () => Promise<void>, kill: () => Promise<void>}>}
 */
export async function launchBrowser(kind, options) {
  const { browser, child, origin } = await (kind === 'firefox' ? launchFirefox : launchChromium)(options);
  return {
    browser,
    origin,
    async close() {
      await Promise.race([browser.close().catch(() => {}), sleep(10_000)]);
      await stop(child, null, 10_000);
    },
    kill: () => stop(child, 'SIGKILL'),
  };
}

export const classifyLine = { chromium: chromiumLog.classify, firefox: firefoxLog.classify };

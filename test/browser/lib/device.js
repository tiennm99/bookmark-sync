/*
 * One device: a browser profile with the extension installed, driven through
 * the real options page and popup, and through the browser's own bookmarks API
 * called from that options page.
 */
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { classifyLine, launchBrowser } from './browsers.js';
import { sleep, startDisplay, waitFor } from './processes.js';
import { startProxy } from './proxy.js';
import { ROOTS, indexNodes, normalize, rootIds } from './tree.js';

const PAGE_TIMEOUT = 60_000;
/* Keys that answer the browser's own permission prompt. Chromium focuses Deny first. */
const PROMPT_KEYS = {
  chromium: { allow: ['Tab', 'Return'], deny: ['Return'] },
  firefox: { allow: ['alt+a'], deny: ['alt+d'] },
};
/* Both prompts ignore input for a moment after they open, against accidental clicks. */
const PROMPT_DELAY = 1500;

export class Device {
  /* Use `harness.launch()`. */
  constructor({ name, kind, dir, allowedHosts, credentials, prefs, onLine }) {
    this.name = name;
    this.kind = kind;
    this.profile = path.join(dir, 'profile');
    this.downloads = path.join(dir, 'downloads');
    this.credentials = credentials;
    this.prefs = prefs;
    this.onLine = onLine;
    this.allowedHosts = allowedHosts;
    /* Every console error, warning and message seen from the extension: `{at, text, fatal}`. */
    this.console = [];
    this.allowed = [];
  }

  async open() {
    await mkdir(this.profile, { recursive: true });
    await mkdir(this.downloads, { recursive: true });
    this.display = await startDisplay();
    this.proxy = await startProxy(this.allowedHosts);
    await this.#launch();
  }

  async #launch() {
    this.running = await launchBrowser(this.kind, {
      profile: this.profile,
      downloads: this.downloads,
      display: this.display,
      proxyPort: this.proxy.port,
      prefs: this.prefs,
      onLine: (line) => {
        const entry = classifyLine[this.kind](line);
        if (entry) this.console.push({ at: new Date().toISOString(), ...entry });
        this.onLine(line);
      },
    });
    if (this.kind === 'chromium') {
      await this.running.browser.defaultBrowserContext().setDownloadBehavior({ policy: 'allow', downloadPath: this.downloads });
    }
    this.page = await this.#openPage('options');
  }

  /* Opens an extension page in a new tab and waits until it has rendered. */
  async #openPage(which) {
    const page = await this.running.browser.newPage();
    await this.#load(page, which);
    return page;
  }

  async #load(page, which) {
    // Firefox reports no load event for an extension page, so readiness is read from the page itself.
    page.goto(`${this.running.origin}/ui/${which}.html`).catch(() => {});
    await waitFor(() => page.evaluate((w) => {
      const ready = location.pathname === `/ui/${w}.html` && document.querySelector(`main[data-page="${w}"] h1`);
      if (ready && !globalThis.harnessReplies) {
        globalThis.harnessReplies = { count: 0 };
        const observer = new MutationObserver(() => { globalThis.harnessReplies.count += 1; });
        document.querySelectorAll('.notice, [role=alert]').forEach((el) => observer.observe(el, { childList: true }));
      }
      return !!ready;
    }, which).catch(() => false), { timeout: PAGE_TIMEOUT, what: `${this.name}: the ${which} page` });
  }

  /* Reloads the options page. */
  async reloadPage() {
    await this.page.close();
    this.page = await this.#openPage('options');
  }

  /**
   * Stops the browser and starts it again on the same profile.
   * @param {{crash?: boolean, whileClosed?: () => Promise<void>}} [options] `crash` kills it instead of closing it.
   */
  async restart({ crash = false, whileClosed } = {}) {
    await (crash ? this.running.kill() : this.running.close());
    await whileClosed?.();
    await this.#launch();
  }

  /* Closes the browser for good. */
  async close() {
    await this.running?.close();
    this.proxy?.close();
    await this.display?.close();
  }

  // --- Network ---------------------------------------------------------------

  /* Cuts the device's open connections and refuses new ones. `navigator.onLine` does not change. */
  offline() {
    this.proxy.setOnline(false);
  }

  online() {
    this.proxy.setOnline(true);
  }

  // --- Options page ------------------------------------------------------------

  /**
   * Fills in the Connection form, presses Save and answers the browser's permission prompt when one opens.
   * @param {{endpoint?: string, token?: string, prefix?: string, deviceName?: string, pollMinutes?: number}} settings
   *   Omitted fields keep their value, but endpoint and token default to the test database when still empty.
   * @param {{allow?: boolean}} [options] `allow: false` denies the prompt.
   * @returns {Promise<object>} As {@link Device.press}, plus `prompted`.
   */
  async configure(settings, { allow = true } = {}) {
    const current = await this.page.evaluate(() => Object.fromEntries(
      [...document.querySelectorAll('form input')].map((input) => [input.name, input.value])));
    const wanted = { ...settings };
    if (!current.endpoint) wanted.endpoint ??= this.credentials.url;
    if (!current.token) wanted.token ??= this.credentials.token;
    for (const [name, value] of Object.entries(wanted)) await this.fill(name, String(value));

    const granted = await this.hasAccess(wanted.endpoint ?? current.endpoint);
    const seen = await this.#replies();
    await this.page.bringToFront();
    await this.#click('Save');
    let prompted = false;
    // A form error answers at once; an already allowed origin opens no prompt.
    await sleep(PROMPT_DELAY);
    for (let i = 0; i < 5 && !granted && (await this.#replies()) === seen; i += 1) {
      // Keys go to the prompt only once it holds the focus; otherwise they would reach the page.
      if (this.kind === 'firefox' || !(await this.page.evaluate(() => document.hasFocus()))) {
        prompted = true;
        for (const key of PROMPT_KEYS[this.kind][allow ? 'allow' : 'deny']) {
          await this.display.xdotool('key', key);
          await sleep(300);
        }
      }
      await sleep(1000);
    }
    return { prompted, ...(await this.#reply(seen, PAGE_TIMEOUT, 'Save')) };
  }

  /* True when the extension may reach the endpoint's origin. */
  async hasAccess(endpoint = this.credentials.url) {
    if (!URL.canParse(endpoint)) return false;
    return this.api('permissions.contains', { origins: [`${new URL(endpoint).origin}/*`] });
  }

  /* Withdraws the endpoint's host permission, as the user can in the browser's extension settings. */
  async revokeAccess(endpoint = this.credentials.url) {
    return this.api('permissions.remove', { origins: [`${new URL(endpoint).origin}/*`] });
  }

  /* Replaces the text of an input by typing: `endpoint`, `token`, `prefix`, `deviceName`, `pollMinutes`, `passphrase`. */
  async fill(name, value) {
    await this.page.bringToFront();
    const input = await this.page.$(`input[name=${name}]`);
    await input.evaluate((el) => {
      el.focus();
      el.select();
    });
    if (value === '') await this.page.keyboard.press('Backspace');
    else await input.type(value);
    const got = await input.evaluate((el) => el.value);
    if (got !== value) throw new Error(`${this.name}: the ${name} field did not take the typed value`);
  }

  async #click(label, page = this.page) {
    const handle = await page.evaluateHandle((text) => [...document.querySelectorAll('button, a')]
      .find((el) => el.textContent.trim() === text && el.checkVisibility() && !el.disabled) ?? null, label);
    const button = handle.asElement();
    if (!button) {
      const visible = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.checkVisibility()).map((b) => b.textContent));
      throw new Error(`${this.name}: no visible button "${label}"; there are: ${[...new Set(visible)].join(' | ')}`);
    }
    // The page's message bar sticks to the top; a button under it would lose the click.
    await button.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await button.click();
  }

  #replies() {
    return this.page.evaluate(() => globalThis.harnessReplies.count);
  }

  async #reply(seen, timeout, what) {
    await waitFor(async () => (await this.#replies()) > seen, { timeout, what: `${this.name}: the outcome of "${what}"` });
    // The page redraws its status right after the outcome.
    await sleep(300);
    const [ui, status] = [await this.ui(), await this.status()];
    return { ok: ui.alert === '', message: ui.alert || ui.notice, ui, status };
  }

  /**
   * Presses a button of the options page by its exact text and waits for the outcome the page reports.
   * @param {string} label
   * @param {{confirm?: string, wait?: boolean, timeout?: number}} [options] `confirm` is the text of
   *   the second button that a guarded action shows; `wait: false` returns at once.
   * @returns {Promise<{ok: boolean, message: string, ui: object, status: object} | undefined>}
   */
  async press(label, { confirm, wait = true, timeout = 120_000 } = {}) {
    await this.page.bringToFront();
    const seen = await this.#replies();
    await this.#click(label);
    if (confirm) await this.#click(confirm);
    return wait ? this.#reply(seen, timeout, label) : undefined;
  }

  syncNow = (options) => this.press('Sync now', options);
  approveDeletions = () => this.press('Approve these deletions', { confirm: 'Yes, delete them' });
  replaceLocal = () => this.press('Replace local with remote', { confirm: 'Yes, replace local' });
  replaceRemote = () => this.press('Replace remote with local', { confirm: 'Yes, replace remote' });
  turnEncryptionOff = () => this.press('Turn encryption off', { confirm: 'Yes, turn it off' });

  /* Enters the passphrase and presses Unlock: creates a new profile encrypted, or unlocks an encrypted one. */
  async unlock(passphrase) {
    await this.fill('passphrase', passphrase);
    return this.press('Unlock');
  }

  /* Turns encryption on, or changes the passphrase. */
  async encrypt(passphrase) {
    await this.fill('passphrase', passphrase);
    return this.press('Encrypt with this passphrase', { confirm: 'Yes, encrypt' });
  }

  /* Text now on the options page. It is not a live view: background syncs appear after `press('Refresh', {wait: false})`. */
  ui() {
    return this.page.evaluate(() => {
      const text = (sel) => document.querySelector(sel)?.textContent ?? '';
      const all = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.checkVisibility()).map((el) => el.textContent.trim());
      return {
        notice: text('.notice'),
        alert: text('main [role=alert]'),
        statusText: text('.status-text'),
        statusDetail: all('.status-detail li'),
        statusActions: all('section[aria-labelledby=status-h] button, section[aria-labelledby=status-h] a'),
        review: all('.removals li'),
        devices: all('.devices > li'),
        conflicts: [...document.querySelectorAll('section[aria-labelledby=conf-h] tbody tr')].map((tr) => [...tr.cells].map((td) => td.textContent)),
        fieldErrors: Object.fromEntries([...document.querySelectorAll('input[aria-invalid=true]')]
          .map((input) => [input.name, document.getElementById(input.getAttribute('aria-describedby')).textContent])),
        acl: text('.acl'),
      };
    });
  }

  /* The background's `StatusReply` (src/ext/background.js), asked as the page asks it. No Redis command. */
  status() {
    return this.api('runtime.sendMessage', { type: 'status' });
  }

  /**
   * Waits, without Redis commands, until the background's status satisfies `predicate`.
   * @param {(status: object) => boolean} predicate
   * @param {{timeout?: number, what?: string}} [options]
   * @returns {Promise<object>} The status that matched.
   */
  waitForStatus(predicate, { timeout = 120_000, what = 'the expected status' } = {}) {
    return waitFor(async () => {
      const status = await this.status();
      return predicate(status) ? status : null;
    }, { timeout, every: 1000, what: `${this.name}: ${what}` });
  }

  /**
   * Presses a backup button and reads the file the browser downloaded.
   * @param {'now' | 'earlier'} [which]
   * @returns {Promise<{file: string, tree: object[]}>}
   */
  async downloadBackup(which = 'now') {
    const before = new Set(await readdir(this.downloads));
    await this.press(which === 'now' ? 'Download backup' : 'Download the earlier backup');
    const file = await waitFor(async () => (await readdir(this.downloads)).find((f) => !before.has(f) && f.endsWith('.json')),
      { what: `${this.name}: the downloaded backup` });
    await sleep(500);
    return { file, tree: JSON.parse(await readFile(path.join(this.downloads, file), 'utf8')) };
  }

  /**
   * Opens the popup page in a tab, optionally presses one of its buttons, and returns its text.
   * @param {{press?: string, timeout?: number}} [options]
   * @returns {Promise<{state: string, last: string, error: string, review: string}>}
   */
  async popup({ press, timeout = 120_000 } = {}) {
    const page = await this.#openPage('popup');
    const read = () => page.evaluate(() => ({
      state: document.querySelector('#state').textContent,
      last: document.querySelector('#last').textContent,
      error: document.querySelector('#error').textContent,
      review: document.querySelector('#review').textContent,
    }));
    try {
      await sleep(300);
      if (press) {
        await this.#click(press, page);
        await sleep(300);
        await waitFor(async () => (await read()).state !== 'Syncing…', { timeout, what: `${this.name}: the popup` });
      }
      return await read();
    } finally {
      await page.close();
    }
  }

  // --- Extension internals --------------------------------------------------------

  /* Calls an extension API function by its dotted name from the options page. */
  api(name, ...args) {
    return this.page.evaluate(async (dotted, params) => {
      const keys = dotted.split('.');
      const method = keys.pop();
      const owner = keys.reduce((o, k) => o[k], globalThis.browser ?? globalThis.chrome);
      return (await owner[method](...params)) ?? null;
    }, name, args);
  }

  /* All of `storage.local`, without the endpoint and the token. */
  async storage() {
    const all = await this.api('storage.local.get', null);
    if (all.settings) all.settings = { ...all.settings, endpoint: '<redacted>', token: '<redacted>' };
    delete all.activeScope?.endpoint;
    return all;
  }

  /* One scoped field of the extension's state for the current endpoint and prefix, such as `deviceId` or `pinned`. */
  async scoped(field) {
    const { settings } = await this.api('storage.local.get', 'settings');
    if (!settings) return null;
    const key = `scope:${encodeURIComponent(settings.endpoint)}|${encodeURIComponent(settings.prefix)}:${field}`;
    return (await this.api('storage.local.get', key))[key] ?? null;
  }

  /* The alarms now set: `[{name, scheduledTime, periodInMinutes}]`. */
  alarms() {
    return this.api('alarms.getAll');
  }

  /* Text on the toolbar icon's badge. */
  badge() {
    return this.api('action.getBadgeText', {});
  }

  /*
   * Returns once the background is stopped: the next event starts it again.
   * Chromium's service worker is stopped at once. Firefox's event page stops by
   * itself after about 30 idle seconds, so nothing else may use the device meanwhile.
   */
  async stopBackground() {
    if (this.kind === 'chromium') {
      const cdp = await this.page.createCDPSession();
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      await sleep(500);
      await cdp.detach();
      return;
    }
    const page = await this.running.browser.newPage();
    try {
      page.goto('about:debugging#/runtime/this-firefox').catch(() => {});
      // This list shows the state without waking the event page.
      await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.qa-debug-target-item')]
        .some((el) => el.textContent.includes('bookmark-sync@redisusers') && el.querySelector('.extension-backgroundscript__status--stopped')))
        .catch(() => false), { timeout: 120_000, every: 1000, what: `${this.name}: the background to stop` });
    } finally {
      await page.close();
    }
    await this.page.bringToFront();
  }

  /* Unhandled errors and errors the extension logged, except those matched by `allowErrors()`. */
  errors() {
    return this.console.filter((e) => e.fatal && !this.allowed.some((re) => re.test(e.text)));
  }

  /* Accepts expected errors, such as one the scenario provokes. */
  allowErrors(...patterns) {
    this.allowed.push(...patterns);
  }

  // --- Bookmarks ----------------------------------------------------------------------

  async #root() {
    const [root] = await this.api('bookmarks.getTree');
    const pinned = await this.scoped('pinned');
    return { root, menuId: this.kind === 'chromium' ? pinned?.menu ?? null : null };
  }

  /* The browser's raw `getTree()` root node. */
  async rawTree() {
    return (await this.#root()).root;
  }

  /* The bookmarks as `{toolbar, menu, other, mobile}`; see `normalize` in tree.js. */
  async tree() {
    const { root, menuId } = await this.#root();
    return normalize(root, menuId);
  }

  /*
   * Finds one node. A reference is a root (`toolbar`, `menu`, `other`, `mobile`), a local id,
   * a path of titles that starts at a root (`['toolbar', 'Folder', 'Page']`), or `{title}` / `{url}`.
   * It throws when nothing or, for `{title}` and `{url}`, more than one node matches.
   */
  async find(ref) {
    const { root, menuId } = await this.#root();
    const byId = indexNodes(root);
    const ids = rootIds(root, menuId);
    let found;
    if (Array.isArray(ref)) {
      const [first, ...titles] = ref;
      let node = byId.get(ids[first]);
      for (const title of titles) node = node?.children?.find((n) => n.title === title);
      found = node ? [node] : [];
    } else if (typeof ref === 'object') {
      found = [...byId.values()].filter((n) => Object.entries(ref).every(([k, v]) => n[k] === v));
    } else {
      found = [byId.get(ROOTS.includes(ref) ? ids[ref] : ref)].filter(Boolean);
    }
    if (found.length !== 1) throw new Error(`${this.name}: ${found.length} bookmarks match ${JSON.stringify(ref)}`);
    return found[0];
  }

  /**
   * Creates one node or a list of nodes: `{title, url}`, `{title, children}` or, on Firefox, `{separator: true}`.
   * @param {unknown} parent A reference to a folder.
   * @param {object | object[]} nodes
   * @param {number} [index] Position of the first node; the end by default.
   * @returns {Promise<string[]>} Local ids of the top nodes.
   */
  async add(parent, nodes, index) {
    const { id } = await this.find(parent);
    return this.page.evaluate(async (parentId, list, at) => {
      const { bookmarks } = globalThis.browser ?? globalThis.chrome;
      const create = async (where, node, position) => {
        const made = await bookmarks.create({
          parentId: where,
          ...(position === undefined ? {} : { index: position }),
          ...(node.separator ? { type: 'separator' } : { title: node.title }),
          ...(node.url === undefined ? {} : { url: node.url }),
        });
        for (const child of node.children ?? []) await create(made.id, child);
        return made.id;
      };
      const ids = [];
      for (const [i, node] of list.entries()) ids.push(await create(parentId, node, at === null ? undefined : at + i));
      return ids;
    }, id, [nodes].flat(), index ?? null);
  }

  /* Changes a title or URL. */
  async update(ref, changes) {
    return this.api('bookmarks.update', (await this.find(ref)).id, changes);
  }

  /* Moves a node to another folder, or to another index in its own folder. */
  async move(ref, { parent, index } = {}) {
    const destination = { ...(parent === undefined ? {} : { parentId: (await this.find(parent)).id }), ...(index === undefined ? {} : { index }) };
    return this.api('bookmarks.move', (await this.find(ref)).id, destination);
  }

  /* Removes a bookmark, or a folder with everything in it. */
  async remove(ref) {
    return this.api('bookmarks.removeTree', (await this.find(ref)).id);
  }

  /* Removes everything the user could remove, such as the browser's default bookmarks. */
  async clearBookmarks() {
    await this.page.evaluate(async () => {
      const { bookmarks } = globalThis.browser ?? globalThis.chrome;
      const [root] = await bookmarks.getTree();
      for (const top of root.children) for (const node of top.children ?? []) await bookmarks.removeTree(node.id);
    });
  }

  // --- Evidence ---------------------------------------------------------------------------

  /* A picture of the options page with the credentials blanked. `file` is an absolute path. */
  async screenshot(file) {
    const host = new URL(this.credentials.url).hostname;
    const toggle = (from, to, hide) => this.page.evaluate((a, b, on) => {
      document.querySelectorAll('input[name=endpoint], input[name=token], input[name=passphrase]')
        .forEach((el) => { el.style.visibility = on ? 'hidden' : ''; });
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (walker.currentNode.data.includes(a)) walker.currentNode.data = walker.currentNode.data.replaceAll(a, b);
      }
    }, from, to, hide);
    await toggle(host, '<redacted-host>', true);
    await this.page.screenshot({ path: file });
    await toggle('<redacted-host>', host, false);
  }
}

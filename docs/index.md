# Your bookmarks, the same in every browser

[![Available in the Chrome Web Store](assets/chrome-web-store.png)](https://chromewebstore.google.com/detail/bookmark-sync/clinecgegnpfhlieckjfhmnadpfhaadn)
[![Get the add-on for Firefox](assets/firefox-add-ons.svg)](https://addons.mozilla.org/firefox/addon/bookmark-sync-by-tiennm99/)

bookmark-sync is a free extension for Chrome and Firefox. It keeps your
bookmarks in sync between browsers and computers through a Redis database that
you own. There is no account with us and no server of ours.

**Install it** with one of the buttons above, then **[set it up](setup.md)** in a
few minutes.

## What it does

- **Syncs** titles, addresses, folders and their order.
- **Merges** changes made offline or on several devices at once, and shows what
  was kept when two devices changed the same bookmark.
- **Encrypts** your bookmarks end to end, if you set a passphrase.
- **Protects** against accidents: it stops and asks before a large deletion, and
  saves a backup before the first sync.

## What you need

- Chrome or another Chromium-based browser, or Firefox 140 or later, on a
  computer.
- A Redis database: a free one from [Upstash](https://upstash.com), or your own
  Redis or Valkey behind
  [serverless-redis-http](https://github.com/hiett/serverless-redis-http). The
  [limits](limits.md) page shows how much of the free plan it uses.

## Help

Look in the [known issues](known-issues.md) first. If your problem is not there,
[report it on GitHub](https://github.com/tiennm99/bookmark-sync/issues).
Issues are public, so never include your REST token, REST URL, passphrase or a
backup file.

For developers: the [data format](data-format.md) and how to
[build and test](development.md) the extension.

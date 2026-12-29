# Setup

**Before you start, export your bookmarks from your browser** and keep the file.
The extension also saves its own backup before the first sync.

## 1. Install the extension

- **Chrome and other Chromium-based browsers:** install it from the
  [Chrome Web Store](https://chromewebstore.google.com/detail/bookmark-sync/clinecgegnpfhlieckjfhmnadpfhaadn).
- **Firefox 140 or later:** install it from
  [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/bookmark-sync-by-tiennm99/).

## 2. Create a database

In the [Upstash console](https://console.upstash.com), create a Redis database.
Keep eviction off, which is the default. Note its REST URL, which looks like
`https://<db>.upstash.io`.

To use your own server instead, see
[self-hosted Redis or Valkey](access-control.md#self-hosted-redis-or-valkey).

## 3. Create a limited user

Do not give the extension the database's main token. Run the three commands in
[Access control](access-control.md#upstash) in the database's CLI. The last one
returns the REST token that you need next.

## 4. Connect

1. Open the extension's options.
2. Paste the REST URL and the REST token, and give the device a name.
3. Keep the prefix `bookmarks:`, or use the one you chose in step 3. It must be
   the same on every device that shares these bookmarks.
4. Press **Save**, and allow access to that address when the browser asks.

## 5. Start the first sync

Nothing syncs until you choose one of these:

- **Encrypted:** enter a passphrase under **Encryption** and press **Unlock**.
  Nobody can recover a lost passphrase.
- **Not encrypted:** press **Sync now**. Anyone with access to the database can
  read the bookmarks.

## 6. Add your other devices

Repeat steps 1, 4 and 5 on each device, with the same REST URL, token, prefix
and passphrase. The first sync merges the device's bookmarks with those in the
database and deletes nothing.

Do not let Chrome Sync or Firefox Sync handle the same bookmarks.

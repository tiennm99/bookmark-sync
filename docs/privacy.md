# Privacy policy

This policy covers the bookmark-sync browser extension. In short: your
bookmarks go only to the database you connect. The developer runs no server and
receives nothing.

Last updated: 25 December 2026.

## What the extension handles

- **Bookmarks:** titles, addresses, folders and their order, to sync them.
- **Connection settings:** the database's REST URL, its access token and the
  key prefix.
- **Device details:** the name you give the device, whether it is Chrome or
  Firefox, a random device id, and the version and time of its last change.
- **An optional passphrase**, for end-to-end encryption.

It does not read your browsing history, page contents, passwords or cookies. It
has no analytics, telemetry, advertising or tracking.

## Where the data goes

- **Your database.** Bookmarks and device details are sent over HTTPS to the
  REST URL you enter, and to no other address. The token is sent with each
  request to sign in. That database is run by you or by a provider you chose,
  such as Upstash, whose own privacy policy applies.
- **Your browser.** Settings, the token, a copy of the last synced bookmarks, a
  backup and the encryption key stay in the extension's storage on your device.

Nothing is sent before you enter a database and allow access to it, and no
bookmark is sent before you start the first sync yourself.

## Encryption

Without a passphrase, bookmarks are stored in your database as readable text,
so anyone with access to it can read them. With a passphrase, they are encrypted
on your device first. The passphrase is never stored or sent; the key made from
it stays on your device. Device names, version numbers and times stay readable.

## Sharing and use

The developer does not collect, sell or share your data, and cannot see it. Data
is used only to sync your bookmarks. This use complies with the Chrome Web Store
User Data Policy, including the Limited Use requirements.

If you open the "Report a problem" link, the extension and browser versions are
passed to GitHub to fill in the form. Issues are public, so do not put private
data in them.

## Deleting your data

- **On a device:** remove the extension. Its storage goes with it, and your
  bookmarks stay in the browser.
- **In your database:** delete the keys that start with your prefix
  (`bookmarks:` by default).

## Changes and questions

Changes to this policy are published on this page, with their history. For a
question, [open an issue](https://github.com/tiennm99/bookmark-sync/issues).

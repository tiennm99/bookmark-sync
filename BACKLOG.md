# Backlog

Candidates not picked yet. Once one is picked, it moves to `TODO.md`.

## Static web app to view and organize bookmarks

A static site (no server) where the user pastes their Upstash REST URL and
token to browse, search and reorganize the stored bookmarks. It reads and
writes the documented data format (`docs/data-format.md`) under the same key
prefix (default `bookmarks:`), and commits edits through the same protocol as
an extension device, reusing the extension's shared core module.

## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Changed

- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Fixed

- A test of bulk moves used a fixed date that aged out of a connection view's 90-day window on 2026-11-30 and has
  failed since; it now counts back from today. CI now also runs every Monday on `main`, and by hand, so a test that
  fails with the calendar is seen that week.

### Added

- **Jump to anything.** Ctrl+K (⌘K on a Mac), `/` when you aren't typing in a field, or the new "Jump to…" button
  in the sidebar — the magnifier in a phone's bar — opens a palette: type a few letters to reach an item, a shelf, a
  tag, a creator, a publisher, a series or any of the app's pages, move with the arrow keys and press Enter. Its last
  line searches the catalog for what you typed. The `/` key can be switched off in the palette. Without JavaScript the
  button is a link to Search (ARCH.md §16 #111).
- A canary test of the privacy rules (`test/privacy-canary.spec.ts`): a sentinel in every private field, then every
  share page, feed, gift list and connection endpoint searched for it, with every switch on.

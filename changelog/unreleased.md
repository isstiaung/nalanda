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

- **Spines**: a third way to look at a shelf, beside Table and Covers — the page's items standing on a shelf as
  spines. A book is as wide as its page count, a record is a thin sleeve, a game a wide box; each spine takes its
  colour from its own cover, worked out in your browser and remembered there, with the title in whichever ink
  reads on it. Every spine is a link named in full, and what is being read, lent or not owned is marked with a
  shape and said in words (ARCH.md §16 #109). The installed app's service worker moves to version 4.
- **Catalogue cards**: "Print catalogue card" on an item's page prints it as a library card — accession number,
  title, who made it, publisher and year, ISBN, format, series, tags, its shelf and where it is kept — and
  "Print cards" on a shelf prints the page you are looking at, eight to a sheet. A card never carries notes,
  prices, a record's condition, loans or reading, since it may stay in a book that is lent (ARCH.md §16 #110).
- **Bookplates** (under Settings): a sheet of 4, 6, 9 or 12 "Ex libris" plates with the household's name, or a
  line you type for that sheet — it is never saved — or a blank line to sign. Both print in black on white,
  without the app around them, in the household's display font where it has one.
- A canary test of the privacy rules (`test/privacy-canary.spec.ts`): a sentinel in every private field, then every
  share page, feed, gift list and connection endpoint searched for it, with every switch on.

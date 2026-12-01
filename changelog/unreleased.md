## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Upgrading

- **Migration 0063** adds one table, `play_players` (and two indexes); it changes no existing data, so no backup is
  needed for it beyond your usual one. `npm run deploy` (or a fork's Sync fork) applies it.
- An export made after this release writes a play's players into the `plays` column
  (`2026-09-14@asha|asha*,ravi,~Guest`). Older versions of Nalanda import such a file but drop the players and credit
  that play to whoever imports it; files from older versions import here exactly as before.
- `npm run backup` now backs up `play_players` as well.

### Changed

- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Fixed

- **A shelf's name now takes up to 100 characters.** It had no limit, and every page lists the shelves: a name of a
  million characters, which any member could save, made each page megabytes and many times the work a request is
  allowed, for everyone — the shelf's own page, with its Rename, included. Shelves already named keep their names.
- **A long run of spaces in an item's creators slowed pages for everyone.** The creators field takes any length, and
  the trim that splits it into people took time with the square of a run of spaces: one item saved with forty
  thousand of them between two letters added seconds of work to the creators index, that item's page and every
  import's title matching, where a request is allowed 10 ms, until someone edited it. The trim now takes time in
  proportion to the length.
- The same slowness, one request at a time: a quote, a quote's note or a Kindle highlight with a long run of spaces
  that no line break ends took seconds to tidy, before it was cut to its length. Tidying now takes time in proportion
  to the length.
- And a purchase price typed with tens of thousands of zeros after the point and a digit after them took over a
  second to refuse. It is refused at once.
- A title of thousands of opening brackets, or of spaces, cost every later import, Kindle file, "Add all" and cover
  backfill that matched titles against it seconds too. Matching and a provider's query now read a title's first 500
  characters, as the series parser already did; no real title is longer.
- A LibraryThing file whose Publication cell held a long run of spaces took seconds a row to import. The publisher is
  now cut at the first bracket without a pattern.
- A provider's description made of thousands of `<`, `[` or `](` that nothing closed — Open Library's text is edited
  by the public — took seconds to clean, in the lookup or cover-backfill pass that met it. Cleaning now takes time in
  proportion to the length. One reading changes: of two `<` in a row before a `>`, only the second starts the tag.
- The test that keeps typed and received names out of inline event handlers knew ten events, read a line at a time,
  and looked at `src/` alone: `onerror`, camelCase `onClick`, a handler spread in from an object or split over two
  lines, htmx's `hx-vals`, `hx-headers` and `hx-trigger` filters, `srcdoc`, and anything a browser script wrote with
  `innerHTML` all passed. It now refuses every `on…` attribute but names it is told are not handlers, those htmx
  attributes, and unescaped markup beyond the five places that have it. No page was affected.
- A JSON body that wasn't an object (`null`, a number), or an import row with a cell that wasn't text, ended the
  CSV import, the Kindle import, "Add all" and the cover backfill in a 500. They now answer 400, or skip the row and
  count it.
- The test that keeps migrations additive (ARCH.md §16 #102) listed what a migration may not open with, and let
  through an upsert's `DO UPDATE`, `WITH … DELETE`, `DROP TABLE [name]`, `ALTER TABLE … DROP` without `COLUMN`, a
  full-text `'delete-all'`, a trigger fired by its own migration, and any new file numbered under 0063. It now lists
  what a migration may be, and knows the 63 older migrations by name. No migration was affected. SECURITY.md now says
  what syncing a fork trusts.

- A test of bulk moves used a fixed date that aged out of a connection view's 90-day window on 2026-11-30 and has
  failed since; it now counts back from today. CI now also runs every Monday on `main`, and by hand, so a test that
  fails with the calendar is seen that week.

### Added

- **Who played, and who won.** A board game's play can name its players — members of the household, and guests typed
  by hand — and tick whoever won (several, for a tie or a co-op win). It is optional: **Played** is still one tap, with
  "Who played?" folded beside it, and each play has a **Players** link to fill in or fix later, which anyone in the
  household may use. A game's page shows each person's plays and wins. Players and winners are private: share pages
  still say only how many times a game was played, and nothing goes to connections. They round-trip through the
  export's `plays` column, and a deleted game's come back with it from the Trash (ARCH.md §16 #108).
- **What should we spin tonight?** (`/spin`) — the game picker's twin for records. Say what you're in the mood for —
  a format (LP, 7", CD…), a tag, a decade, something not played in a while or never played — and see the records
  that fit, in random order, or let it pick one ("Not this one" draws another). Only records in the collection with
  a copy not out on loan. Linked from the Overview and from any shelf showing records. In the app only (ARCH.md §16 #107).
- **Jump to anything.** Ctrl+K (⌘K on a Mac), `/` when you aren't typing in a field, or the new "Jump to…" button
  in the sidebar — the magnifier in a phone's bar — opens a palette: type a few letters to reach an item, a shelf, a
  tag, a creator, a series or any of the app's pages, move with the arrow keys and press Enter. Its last
  line searches the catalog for what you typed. The `/` key can be switched off in the palette. Without JavaScript the
  button is a link to Search (ARCH.md §16 #111).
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
- **Stocktake.** A shelf page has a Stocktake button: walk along the shelf — or one location on it — scanning every
  barcode with the camera, a handheld scanner or by typing, and each scan is listed and said aloud ("Scanned 12: The
  Dispossessed"). The report then shows what is **Here**, what is **Missing** (owned, has a barcode, not scanned —
  with who has it on loan), what is **Elsewhere** (with a one-tap "Move here"), what is **Not catalogued** (hand
  those to Add items) and what **Can't be scanned** (no barcode: tick off by eye). The scans stay on the device, as
  held scans do, until you start over; the server stores nothing, and nothing leaves the app (ARCH.md §16 #112).
- A canary test of the privacy rules (`test/privacy-canary.spec.ts`): a sentinel in every private field, then every
  share page, feed, gift list and connection endpoint searched for it, with every switch on.

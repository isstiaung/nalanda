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
- **Pages now carry a Content-Security-Policy** (see Added). Nothing to do on a `workers.dev` address or a plain
  custom domain. If your library is on a custom domain **proxied by Cloudflare with features that inject code into
  pages**, switch them off for it, or the browser will refuse what they add (and say so in its console): **Rocket
  Loader** and **Email Address Obfuscation** (Speed and Scrape Shield settings), and **Web Analytics**' automatic
  setup (use it without the injected snippet, or not at all). The same goes for any other proxy, extension-like
  "optimiser" or snippet that adds scripts or styles to the HTML. Pages can also no longer be shown inside a frame
  on another page of the same address (`X-Frame-Options: DENY`); nothing in Nalanda did.
- The installed app's service worker updates itself (version 5): two small scripts joined what it keeps for scanning
  offline. Nothing to do.

### Changed

- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Fixed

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
- **A Content-Security-Policy on every page** (ARCH.md §16 #118). Each page now tells the browser exactly what it may
  load and run: this library's own scripts, styles and fonts, its own images, and nothing else — no inline script,
  style or event handler (the app no longer has any), no `eval`, and nothing sent to another address by script or
  form. Until now, escaping was the only thing between a name someone typed — or a connected household sent — and a
  script running in your browser; this is a second barrier behind it. A page asks for more only where it needs it:
  the barcode scanner's pages may compile its WebAssembly decoder, search results may show the catalogues' own cover
  previews (Open Library, Google Books, BoardGameGeek, Discogs), and a connected household's pages may show covers
  from that household's address. Share pages, gift lists, the login page, print pages and the offline page are all
  covered. Pages also send a `Permissions-Policy`: the camera and the clipboard for this library alone, and
  microphone, location, payment and the like switched off. Nothing looks or works differently.
- For contributors: a test (`test/no-inline.spec.ts`) fails, with what to do instead, when a change adds an inline
  script, style or handler; `test/csp.spec.ts` holds every kind of page to its policy.

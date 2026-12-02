## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Security

- **Forms no longer read a request body of any size.** The forms anyone can post without signing in — login, setup,
  pairing a device, a one-time link, the recovery code — read the whole body they were sent, however large, before
  doing anything else. Each now reads at most 16 KB, counted as it arrives (so a body sent in chunks, or one that
  lies about its length, is counted too), and answers 413 past that before touching the database or hashing a
  password. Signed-in requests have ceilings as well: 1 MB for a form, 8 MB for a photo or font upload or a batch of
  import rows (ARCH.md §16 #123).

- **The login throttle can no longer be made to spend the day's database reads.** Someone with an IPv6 line — which
  has 2^64 addresses to itself — could send each login from a new address under a made-up username: neither count of
  ten ever filled, every request hashed a password and left a row, and every check read the whole table, so about
  1,800 logins in an hour would have used up D1's free reads for the day and stopped the library answering, share
  pages included. Now an IPv6 address counts by its /64 (an IPv4 address as before, and so do the counters for
  pairing codes, sign-in requests and setup); the table has an index and every check reads the same few rows however
  large it is; and the instance as a whole takes **thirty failed attempts in ten minutes**, from any addresses,
  before each new one is answered "Too many attempts" (429) unchecked (ARCH.md §16 #121).
  **What that costs:** anyone can now keep everyone from signing in *anew*, for as long as they keep sending a
  request every twenty seconds. Devices already signed in are untouched, changing your password under Account still
  works, an admin's recovery code still works, and so do invite and reset links and `npm run reset-admin`
  ([accounts runbook](../runbooks/accounts-and-access.md)).

- **Approving a device from your phone now shows you the device, and asks you to say it is yours.** Anyone can open
  a "Sign in with your phone" request and send its approve link to a member; a member talked into opening it and
  typing the two digits let that device into their account. The page already warned against that. Now it also shows
  the device that is asking — its browser and system, roughly where it is (the city Cloudflare places its network
  address in; approximate, and wrong behind a VPN, as the page says), and when it asked — next to the phone's own,
  says in words when the country or the kind of device is different, and has a box to tick, **This is my device, and
  I started this just now**, without which the number is not accepted. Leaving it unticked ends nothing: the request
  stays open. The place is kept on the request for its five minutes and nowhere after (ARCH.md §16 #122,
  [docs/privacy.md](../docs/privacy.md)).

### Upgrading

- **No migration for the new length limits, and nothing stored is changed or cut.** An item saved before with a
  value over a limit keeps it: it still shows, searches, exports, lends, moves and comes back from the trash as it
  was. Its **edit form will refuse to save until that field is shortened** — the message names the field and its
  length, with the whole value in the field — and an export of it is left out, by name, when imported. To find them
  first, run this against your database (`npm run wrangler:remote -- d1 execute DB --command "…"`, read-only):
  `SELECT id, title FROM items WHERE length(title) > 500 OR length(creators) > 500 OR length(publisher) > 500 OR
  length(location) > 500 OR length(original_title) > 500 OR length(description) > 10000 OR length(notes) > 10000 OR
  length(review) > 10000;` — a household that never pasted a very long text into one of these has none.
- **Migration 0069** adds three empty tables for KOReader's progress sync — `kosync_devices`, `kosync_documents` and
  `kosync_attempts` — and their indexes. It changes no data and needs no backup beyond your usual one. `npm run backup`
  now carries the first two (the third is transient, as `login_attempts` is). KOReader talks to `/kosync/…` on your
  library's own address; if a Cloudflare rule or a proxy in front of it challenges or blocks non-browser clients
  (Bot Fight Mode, a WAF challenge), allow that path.
- **Nothing already imported changes.** The new rule for unrecognised CSV columns (above) applies to imports
  from now on; there is no migration, and whatever an earlier import put into an item's details stays there and
  stays public. To see what your share pages show from details, open any shared item's page signed out — or look
  down the `details` column of an export.
- **Migration 0068** adds two empty columns to the table of open sign-in requests, `device_pairings.place` and
  `country`. It changes no data and needs no backup; a request open across the upgrade shows "location unknown".
- **Migration 0067** adds one index, `idx_login_attempts_at`, on the table of failed sign-in attempts. It changes no
  data and needs no backup. Failed attempts already counted against an IPv6 address are counted under the old key
  and age out within the hour. Sign-in works without the index too, only slower under attack, so a migration that
  hasn't run yet never locks anyone out; `npm run deploy` and a fork's Sync fork apply it before the code.
- **Migration 0063** adds one table, `play_players` (and two indexes); it changes no existing data, so no backup is
  needed for it beyond your usual one. `npm run deploy` (or a fork's Sync fork) applies it.
- An export made after this release writes a play's players into the `plays` column
  (`2026-09-14@asha|asha*,ravi,~Guest`). Older versions of Nalanda import such a file but drop the players and credit
  that play to whoever imports it; files from older versions import here exactly as before.
- `npm run backup` now backs up `play_players` as well.
- **Migration 0064** adds one column, `site_settings.reviews_on_shares`, off. It changes no existing data and nothing
  any share link serves: the new page and feeds exist only once an admin turns them on under **Shared links**.
- **Migration 0065** adds one column, `site_settings.now_on_shares`, off, in the same way: nothing changes until an
  admin turns it on.
- **Migration 0066** adds two columns, `site_settings.year_on_shares` and `goals_on_shares`, both off, likewise. None
  of 0064–0066 needs a backup beyond your usual one, and no switch you had is changed.
- **Pages now carry a Content-Security-Policy** (see Added). Nothing to do on a `workers.dev` address or a plain
  custom domain. If your library is on a custom domain **proxied by Cloudflare with features that inject code into
  pages**, switch them off **for the library's hostname only**, or the browser will refuse what they add (and say so
  in its console). The rest of the domain keeps them: a **Configuration Rule** (Rules → Configuration Rules) matching
  the library's hostname (`http.host eq "library.example.com"`) with **Rocket Loader** and **Email Obfuscation** off,
  and a **Web Analytics** rule (Manage site → Advanced options) that doesn't inject on that hostname. Of the three,
  Rocket Loader is the one that breaks pages; the other two, left on, only fail quietly. The same goes for any other proxy, extension-like
  "optimiser" or snippet that adds scripts or styles to the HTML. Pages can also no longer be shown inside a frame
  on another page of the same address (`X-Frame-Options: DENY`); nothing in Nalanda did.
- The installed app's service worker updates itself (version 5): two small scripts joined what it keeps for scanning
  offline. Nothing to do.

### Changed

- **Every text field now has a length limit, and a value over it is refused — never cut** (ARCH.md §16 #123). A
  title, original title, creators, publisher and location take 500 characters; a description, private notes and a
  review 10,000; a tag 100; a series' name 200; a share link's name 500; a borrower's or lender's name and contact
  200. Characters are counted as you see them — an emoji or a Tamil letter is one. A form that is over says which
  field, how long it is and the most it takes, and shows everything you typed again so nothing is lost. **An import
  leaves out a row with an over-long value, whole,** and the preview and the result say how many and why ("3 rows
  left out: a title longer than 500 characters") — shorten the value in the file and import those rows again. A
  description that comes from Open Library, Google Books or another household and is too long is shortened at the
  end of a sentence, with an ellipsis, so adding a book from a scan never fails on it (BoardGameGeek's, which must
  not be altered, is left out instead). A saved view's name, a borrow's details and an API token's name, which used
  to be cut silently, are now refused the same way. Until now most of these fields took any length, and one very
  long title made every page that lists it slow for everyone.

- **Opening a page no longer changes anything.** Four pages used to write as they were opened; now each asks with a
  small request of its own once you are looking at it (ARCH.md §16 #120). **Notifications** and **Feed** are marked
  read that way — so a tab opened in the background no longer clears your badge until you look at it — and the
  badges update without a reload. Feed, **Loans**, **Borrowed** and **Recommended** fetch news from connected
  households the same way. With JavaScript off, each of those pages has a button instead ("Mark all as read",
  "Check connected households for news"). The **Trash** no longer deletes expired items when it is opened: they
  simply stop being listed after their 30 days, and are removed for good — covers included — the next time anything
  is deleted or a Trash button is pressed. **Sign in with your phone** works as before, and now has a Continue
  button for a browser without JavaScript. A test now checks every page for this on every change.
- **A CSV column Nalanda doesn't recognise is now imported as a private custom field**, not into the item's
  details. Details are shown on share pages and to connections, so a spreadsheet's own columns ("Insurance ref",
  "Gift from") were published the moment a shelf was shared. Now each becomes a text field of that name — on the
  item's page and in the export, never on a share page unless an admin switches that field on under Members. The
  preview and the result name the fields made and every column left out: past the household's ten fields, in a
  member's import (only an admin's adds a field), a header longer than 40 characters, a value longer than 500. A
  format's own catalogue columns (libib's `ensemble`, Goodreads' `Binding`…) stay in details as before, and a
  Nalanda export imports exactly as it did (ARCH.md §16 #119).
- The libib import reads "EAN/ISBN13" and "UPC/ISBN10" as libib's `ean_isbn13` and `upc_isbn10`, and a plain
  spreadsheet's `Author` and `ISBN` columns as the creators and the ISBN.
- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Security

- **A share link could be used to spend the household's database reads.** Share pages are kept in memory for an hour
  so that a busy link costs the database nothing, but there were ways round it: a page number past the last
  (`?page=2`, `?page=3`… without end), an item's number spelt differently (`/items/01`, `/items/1.0`), a `HEAD`
  request — each was rendered afresh every time — and anyone at all could empty the whole cache by posting to the
  logout or login address. On Cloudflare's free plan that could use up the day's reads and take the library offline
  until midnight UTC. Now a page past the last is sent to the last page without asking the database, an item has
  one address, `HEAD` is answered from memory, and only a signed-in change clears the cache (ARCH.md §16 #19).
- **A restored copy with `FEDERATION_OFFLINE` set still contacted a connected household in one case**: pressing
  **Want** on a recommendation fetched the cover from that household's own address. It no longer does — the item
  joins the want list without a cover (ARCH.md §16 #92).
- **A cover URL typed into an item's form is held to stricter rules.** Any member could have the library fetch a
  cover from any address — one by number, or the machine itself — and whatever came back with no type was stored
  as a "JPEG" and served publicly at `/covers/…`. Now a cover is fetched only from a public host by name
  (redirects are followed one at a time under the same rule), and it is kept only if its bytes are a JPEG, PNG,
  GIF, WebP or AVIF — stored as what the bytes are, whatever the host called it. A URL that no longer qualifies
  saves the item without a cover, as an unreachable one always did. Covers already stored are untouched, and are
  served sandboxed as before. A development instance (`npm run dev`) can still fetch from `localhost`.

### Fixed

- The demo seed (`npm run seed:demo`) sent its books' ISBNs under a header the import didn't know, so every seeded
  book had none. It sends libib's own `ean_isbn13` now.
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
- A long tag — or an author's name or a title with nowhere to break — no longer pushes an item's page, the Tags page
  or a shared item's page wider than a phone's screen: the tag wraps inside its chip, and the name breaks where it
  must. Short tags look as they did.
- "What should we play tonight?", the bar that changes several selected items at once, and the note under a shelf's
  share links were in English whatever the interface language; they now follow it (Hindi and Tamil drafts, ARCH.md
  §16 #93).
- A test of bulk moves used a fixed date that aged out of a connection view's 90-day window on 2026-11-30 and has
  failed since; it now counts back from today. CI now also runs every Monday on `main`, and by hand, so a test that
  fails with the calendar is seen that week.
- A shelf's **Not played lately** and **Unread for years** views counted back wrongly from the last days of a long
  month: on 30 or 31 March, "a month ago" came out as 2 or 3 March, so a game played four weeks earlier was listed as
  not played in the last month; and on 29 February "three years ago" was 1 March. They now count back to the same day
  of the earlier month, or its last day (28 February from 31 March), from your device's today.
- **An import or a bulk "Add a tag" never gives a book more tags than its edit form takes.** The form takes 50, but
  bulk edit could add a tag to a book that already had 50, and an imported row could
  bring any number, and a Goodreads, StoryGraph or LibraryThing row merged onto a book already here added its tags
  to the book's own — leaving a book whose form refused to save until tags were removed. A row with more than 50 is
  now left out and counted, as an over-long one is, and a merge adds the file's tags only while the book holds fewer
  than 50, saying how many books were full; bulk edit skips a book the new tags would take past 50 and says how
  many it skipped. Books tagged past 50 before keep their tags.

### Added

- **Record progress as a percentage.** The page field on **Now** and on a book's page also takes how far through
  you are — `47%` — and records it as the page it is of the book's page count (100% is the last page; finishing is
  still its own button). A book with no page count says so and links to where you add it. Long-pressing the
  installed app's icon now offers **Reading now** beside Scan (ARCH.md §16 #126).

- **Your reading, from your Kindle highlights.** Previewing a `My Clippings.txt` now also suggests, for each book
  already in Nalanda, the furthest page your clippings reached — "You reached at least page 212 on …" — and, if you
  had no read of it, a read started on the day of your first clipping. Each is a ticked box you can untick; only
  what is ticked is recorded, in your own reads, never moving your progress backwards and never marking a book
  finished. Only clippings that carry a page count — a Kindle Location is not a page — and imported pages don't
  appear on connections' feeds ([runbook](../runbooks/import-from-kindle.md), ARCH.md §16 #125).

- **Import your Calibre library.** The Import page now reads a Calibre catalogue — the CSV from *Convert books →
  Create a catalog of the books in your calibre library*, or the JSON `calibredb list --for-machine` writes — and
  adds its books as **e-books** (audiobooks when the files are audio). A book already in Nalanda is matched, by ISBN
  or by title and author, and only gains what it lacked: the e-book format beside the paperback, an ISBN, its
  series, the file's tags, your rating if you had given none — nothing you typed is changed, and importing the same
  file again changes nothing. New books are **owned** unless you choose "Catalogue them as not owned" on the page.
  The paths in the file (where the books and covers sit on your disk) are never stored; a Kindle book's ASIN and
  your Calibre custom columns are kept as private custom fields. The column names were taken from Calibre's
  documentation rather than a real export, so the preview is worth a look before the first import
  ([runbook](../runbooks/import-from-calibre.md), ARCH.md §16 #124).

- **Reading progress from KOReader.** KOReader — free reading software for Kobo, Kindle and PocketBook e-readers and
  for Android — can now send the page you reach in an e-book to Nalanda, so your reading moves on as you read. Under
  **Account → KOReader**, add a device: Nalanda shows a server address, a username and a password, once, to type into
  KOReader's **Progress sync** (Custom sync server, then Login). Each book KOReader reports is listed there as "A book
  on Kobo, 41% through" — KOReader never sends a title — until you say which of your books it is; from then on its
  page is recorded on your own reading: a read started for you if you had none, pages forward only, one entry a book
  a day. Two devices of yours keep each other's place through Nalanda. A device can do nothing else; revoke it on
  Account, and it goes with the member. Nothing new reaches share pages or connections beyond the reading itself,
  under the switches you already have (ARCH.md §16 #116).

- **Ratings and reviews on a share link — off until you turn it on.** A new switch under **Shared links** gives every
  shelf and tag link a Ratings and reviews page (`/share/…/reviews`) and an Atom and an RSS feed, linked from its share
  page: each member's rating and review of the items inside that link, a rating alone included, newest first, with
  the day it was written. Entries are unsigned unless names are on for share pages; then each carries its writer's
  display name, or "A member". Never a username, a time of day, or when a book was read; never on a gift list. Off —
  as every instance starts, new or upgraded — the pages don't exist and share links serve exactly what they did
  (ARCH.md §16 #113).
- **Reading now on a share link — off until you turn it on.** A second switch under **Shared links** gives every shelf
  and tag link a Reading now page (`/share/…/now`): the books inside that link someone is reading at the moment, and
  below it up to twelve of its games and records in the order they were last played. A book shows how far along it
  is only while reading progress is on for share pages, and names its readers — by display name, or "A member" —
  only while names are; otherwise one line a book and nobody. Never a start date, how long a book has taken, a play's
  date or who played; a book you don't own is listed too, marked Not owned and without its page; no feed; never on a gift list (ARCH.md §16 #114).
- **Year in review on a share link, and reading goals on it — each off until you turn it on.** A third switch under
  **Shared links** gives every shelf and tag link a Year in review page for each year it has something for
  (`/share/…/year/2026`): the household's year counted over the items inside that link only — books finished and
  pages, a month-by-month chart, most-read authors, most-used tags, average and highest rated, the longest and
  shortest book, records spun and games played. The chart shows how many books were finished in each month, which no
  share page said before; never a day, and nothing about any one member. Books you don't own count too when they are
  inside the link. A pasted link previews as "Our 2026 in
  books — 42 finished". A fourth switch, which needs names on for share pages, adds each member's reading goal for
  that year — "Asha: 14 of 24" — for members with a display name only; a goal counts everything its reader finished
  that year, not just the link's books, and the page says so (ARCH.md §16 #115).
- **Who played, and who won.** A board game's play can name its players — members of the household, and guests typed
  by hand — and tick whoever won (several, for a tie or a co-op win). It is optional: **Played** is still one tap, with
  "Who played?" folded beside it, and each play has a **Players** link to fill in or fix later, which anyone in the
  household may use. A game's page shows each person's plays and wins. Players and winners are private: share pages
  still say only how many times a game was played, and nothing goes to connections. They round-trip through the
  export's `plays` column, and a deleted game's come back with it from the Trash (ARCH.md §16 #108) — every play, and
  the players of as many of the newest plays as fit a megabyte: thousands of plays of a household of five, entire.
- **What should we spin tonight?** (`/spin`) — the game picker's twin for records. Say what you're in the mood for —
  a format (LP, 7", CD…), a tag, a decade, something not played in a while or never played — and see the records
  that fit, in random order, or let it pick one ("Pick another" draws another). Only records in the collection with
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

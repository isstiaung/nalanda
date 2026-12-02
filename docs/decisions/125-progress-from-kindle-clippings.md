# §16 #125 — A Kindle file suggests your reading of the books already here: ticked, written only when ticked, forwards only, never a finish, never news

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #125`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

`My Clippings.txt` already imports as quotes (#77). Each clipping also says where in the book the reader was, and
when. **The owner approved** using that for reading progress; the rules below were set by the lead.

**What was decided:**
- **A suggestion, never silent.** The Kindle preview shows, per **matched** book (a book the file adds as Not owned
  gets its quotes only), up to two ticked boxes: **"Start a read on <day>"** and **"You reached at least page N on
  <day>"**. Only what is ticked when Import is pressed is written: each posted book carries `accept: {start, page}`,
  and the server recomputes the suggestion against the reads as they are then (`clippingSuggestion()` in
  `src/lib/quotes.ts`), so a stale or crafted tick can write only what is still true. Import without a preview, or
  everything unticked, writes quotes alone.
- **Pages only, no Location scaling.** The page is the furthest a clipping carrying a page names (`p. 212`, or
  the far end of `p. 211-212`), dated by the first clipping that reached it. A Kindle Location is not a page and is
  never turned into one: locations count bytes of the e-book, not any edition's pages, and an item's `length` is
  often a different edition's — a scaled page would look exact and be invented. Location-only clippings suggest no
  page. Clippings with no date (the app's notebook export) or dated after the device's today suggest nothing.
- **The read** is offered only to a member with **no** read of the book at all, on the day of their first clipping
  (`startReadStatements(…, { firstOnly: true })`). **The page** only to a member with no read (recording it opens one
  on the page's day, as recording a page always has, #34) or with an open read it moves **forwards**: past every page
  that read has, dated at or after the latest of them, on or after the day it began — checked in the statement too
  (`progressStatements(…, { at })`, the one function every page goes through: `addProgress()`, a KOReader sync
  (#116) and this import).
  The time matters as well as the page: a read's current page is its latest by time (`items.progress_page`), so a
  clipping older than the read's last entry would land behind it in the log and never show. Both times are compared
  as written, `YYYY-MM-DD HH:MM:SS` — the clipping's is the Kindle's clock, a page's the server's UTC, so on the
  day of the latest entry the order is only as good as those clocks agree.
  A member whose reads are all finished or stopped is offered nothing: reading it again is their "Read again" (#41).
  **Nothing is ever marked finished**, whatever the last clipping's page.
- **The member's own reads.** Every statement names the importer as the reader (`reader_id IS ?`), so another
  member's reads and pages are never touched — even when theirs are further along. No admin path: the file is yours.
- **One batch per book, inside the import marker.** The book's quotes, the read, the page and
  `refreshReadState()` are one batch (#39), between `import_in_progress`'s statements (`asImport()`), so the read's
  member-activity trigger stays quiet. The page's own triggers (migrations 0015 and 0036) **don't look at the
  marker**, and no migration was to be added, so the same batch deletes the `activity_log` and `member_activity`
  entries that the page's insert made — identified by the page's item, reader, page and clipping time. A page from a
  file is never connections' news, dated today or in the past. `updated_at` is not touched.
- **Field limits (#123).** A book whose title or author is over 500 characters is left out whole before anything
  is matched (`kindleBookTooLong()`): no quotes, no suggestion, no read or page, counted as `tooLong` in the preview
  and the result. A suggestion names its book by its place in the batch the page posted — the route maps the place
  among the books it kept back to that, so a book left out never moves a suggestion onto its neighbour.
- **Budget.** One more D1 call per request than before: the importer's reads of the matched books, read once with
  their open read's furthest page and when its latest was recorded. Still one batch per book.

**What it rules out:** a Location scaled to a page; a finish from a file; a read or page for anyone but the
importer; moving a reading backwards or before it began; a page dated before the read's latest entry; a feed entry
for an imported page; writing without the preview's tick; suggestions for books the file creates.

Touches #34, #39, #40, #41, #69 (the device's day), #77, #116 and #123. `test/kindle-progress.spec.ts` holds it, with
[runbooks/import-from-kindle.md](../../runbooks/import-from-kindle.md).

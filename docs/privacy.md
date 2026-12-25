# Privacy invariants

The full privacy rules, grouped by the surface they protect. [CLAUDE.md](../CLAUDE.md) lists every
prohibition among them as a terse bullet; this file holds each rule whole, with the code that enforces it
and the reason. ARCH.md §9 is the share-page design, and §16 the decisions cited here. Read the section
for a surface before changing anything it shows to someone outside the household.

**The canary test.** `test/privacy-canary.spec.ts` checks these rules from the outside: it fills a household's every
private field with a sentinel (a location, a note, a price, a borrower, both usernames, a read's dates, an unshared
quote, a private custom field…), switches everything on, then crawls every page under a share link and a gift list,
asks every connection endpoint, and searches each answer for each sentinel. A new private column adds its sentinel
there; a new surface outside the app adds its crawl. The pages a share link has only by a switch of their own
(below) are crawled both ways: with the switch off, what it would publish is as forbidden as everything else and
its routes 404; with it on, each page carries what its switch is for and nothing else on the list.

## Share pages and published views

- `/share/:token` pages render a **field whitelist** via `toPublicItem()` in
  `src/lib/share.ts` — never add fields there without checking ARCH.md §9.
- **Never** render on share pages: private `notes`, where an item lives (`location`, ARCH.md §16 #51 —
  never published, and never a key of `toPublicItem()` or `toConnectionItem()`), loans/borrowers, the `copies` count,
  a record's condition (`media_condition`, `sleeve_condition`, §16 #55), `added_by`, usernames, reads or their
  dates, whose reads, or links into the authenticated
  app — and nothing per member unless names are switched on (next bullet). Four switches of their own, each **off
  for every instance until an admin says**, publish one thing from this list on pages of their own and nowhere else:
  each member's rating and review, unsigned, with the day it was written (§16 #113); that a book is being read now,
  and with names on by whom (§16 #114); how many books were finished in each month of a year (§16 #115); a named
  member's reading goal (§16 #115). Each has its bullet below, and with all four off this list is absolute. (The derived boolean
  `inCollection` — `copies > 0` — *is* whitelisted; it powers the "Not owned" badge. So is
  `readCount`, the household's finishes, only from two on — "Read N times", ARCH.md §16 #41 —
  and only of an item the household owns: **a Not owned item never claims a read** (§16 #13),
  so `toPublicItem()` adds neither `readCount` nor `progress` while `copies` is 0, whatever the
  household read of it — and, on a shared game's or record's page, `playCount`, the household's plays, never a play's
  date or who logged it, §16 #54 — nor who played or who won (`play_players`, §16 #108: members, guests' names typed
  by hand, the game's tally): none of it is a key of `toPublicItem()`, `toGiftItem()` or `toConnectionItem()`, no
  trigger watches the table, and `test/privacy-canary.spec.ts` carries a guest's name as a sentinel. And a shared item's page shows its series name and number —
  public catalogue data, like the publisher — only through `toPublicItem(item, { series })`,
  ARCH.md §16 #52: never the numbers missing from a series or anyone's "next up", and not on
  listings or to connections.)
  `rating` and `review` there are the household summary: the average of everyone's ratings
  and the review written last, with no author (§16 #43). Reading progress appears only when an
  admin turns on `site_settings.progress_on_shares` (off by default), and then only for a book
  being read now — in progress, or finished and being read again (`rereading`) — as the
  latest page anyone reading it recorded; `toPublicItem(item, { progress })` omits the key
  otherwise. Share pages get `noindex`, and so does every other answer the Worker gives, as a header
  (`src/index.ts`, ARCH.md §16 #135): a library is never listed by a search engine, whatever robots.txt a host's
  zone puts in front. Only the demo's front page is meant to be found.
- **An import puts into `details` only what a format is known to have** (ARCH.md §16 #119). `details` is
  published whole, so each mapper in `src/lib/csv.ts` — libib, Goodreads, StoryGraph, LibraryThing — keeps an
  allowlist of that format's own catalogue columns (`LIBIB_FACTS`, `GOODREADS_FACTS`, `STORYGRAPH_FACTS`,
  `LIBRARYTHING_FACTS`: an ensemble, a binding, a classification), and those alone land there, beside the ids
  the mapper writes itself. **A column nobody recognises is private by default**: it becomes a household
  custom field of its name — text, "Show on share pages" off — and its value goes to `items.custom`
  (`withUnknownColumns()`, the field made in the import's own batch). It is public only if an admin later
  switches that field on. Columns that can't become one — the household already has its ten fields, the
  importer is a member, the name is too long or is one of Nalanda's own — are skipped and named in the
  preview and the result, never kept in `details`. A new column for `details` is added to an allowlist on
  purpose, after checking it is a fact about the work and not about the household's copy.
- **Nor a private value, by any name** (`PRIVATE_COLUMNS`, applied by every mapper, now a second guard):
  a column by any name the private things travel under — `location`, `notes`, `private_notes`, `comment`,
  the reading dates and `reads`, `reviews`, `loans`, `borrowed`, `plays`, `wanted_by`, `purchase_links`,
  `editions`, `quotes`, the grades, money, `copies`, `added_by` — is mapped onto its own column where the
  mapper can (`location` and `notes` everywhere) and dropped otherwise, never kept — in `details` or as a
  custom field. So a Nalanda export that
  lost a column in a spreadsheet and is read as a libib file, or a Goodreads export someone added a Location
  column to, publishes nothing it shouldn't; the preview names the format it read, so a mis-read file is
  noticed. A Nalanda export's own `details` cell is the only way into `details` for that format.
- **The export never hands a spreadsheet a formula** (ARCH.md §16 #91): `csvEscape()` puts `'` before a
  text cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return (and before one starting with
  `'`), and `mapNalandaRow()` strips exactly one on the way back, so the round trip is exact. The one
  text that reaches the export without passing a form is a recommendation's title and creators, copied
  from what a connection sent when a member wants it — a connection can't plant a formula that opens
  with the file.
- **Formats are public, editions' identifiers are not** (ARCH.md §16 #75): `formats` (the forms an
  item is held in) is in `toPublicItem()` like the publisher, on shelves' and gift lists' pages and to
  connections; the `editions` table (another edition's ISBN or barcode, publisher, year) is as private as
  the main ISBN, never a key of `toPublicItem()` or `toConnectionItem()`. The shelf's Format filter is
  the shelf's own: `shareFilters()` doesn't capture it. A loan's `edition` is circulation detail, private
  like the borrower.
- **Language and original title are public** (ARCH.md §16 #76), like the publisher: `language` and
  `originalTitle` are keys of `toPublicItem()`, on gift lists, and to connections.
- **Quotes** (ARCH.md §16 #77) reach a share page one at a time, only those a member marked `shared`,
  as text and page through `toPublicItem(item, { quotes })` — never a note, never an unshared quote,
  never a username; signed with a display name only while `names_on_shares` is on. Not sent to
  connections yet. The Quotes page is inside the app.
- **Link previews** (ARCH.md §16 #71): every share page's Open Graph tags are a `LinkPreview` its
  route builds from `toPublicItem()`/`toGiftItem()` values and the page's own name and count —
  never a field the whitelist keeps back, never a display name while `names_on_shares` is off, and
  none at all on the 404 page. `og:url` is the page's own URL; `og:image` a `/covers/` key the page
  shows. `noindex` stays.
- Share tokens are random 128-bit, **one per published view** (`shares` table — filters, or a
  tag, captured at publish time; `itemMatchesShare()` guards the public item route, and its
  query-side twin `shareFilters()` must stay in step with it; a captured In progress holds a
  re-read too, through `matchesStatus()`/`statusWhere()`, ARCH.md §16 #64).
  Publish/rotate/remove is admin-only; `/shares` (`src/routes/shares.tsx`) is the
  admin-only inventory of everything published. A shelf is only "Shared" when a
  filterless link exposes it entire — `shareVisibility()`, ARCH.md §16 #23. Share pages are memory-cached per isolate for
  1 h (burst shield); every successful mutation by a signed-in session clears the handling isolate's cache,
  but rotation can lag up to 1 h on untouched isolates (ARCH.md §16 #19).
- The shelf's **"Read by" filter** (`ReaderFilter` in `src/db/queries.ts`) is never publishable:
  it is deliberately not part of `ItemFilters`, so `shareFilters()`, `itemMatchesShare()` and
  connection views have no room for it, and the publish form carries no field for it. Keep it
  that way — a published "read by ravi" would tell the world who read what.
- A shelf's search box (`ItemFilters.q`) matches `location`, so share links and connection views
  must never capture `q` (`shareFilters()`, `shelfPage()` don't) — a view filtered by "loft" would
  publish where things are kept.
- **The command palette** (ARCH.md §16 #111) searches the same index as `/search` — notes and
  `location` included — so `GET /palette` is registered after the session middleware and stays
  there: never before it, never under `/share/*`, never an answer the service worker keeps. Its
  rows show a title, creators, kind and shelf name, never the note or location that matched; its
  pages are the sidebar's (`navPages()`), so a member is offered no admin page; the dialog is
  rendered only for a signed-in member past a temporary password.
- **A share link's feeds** (ARCH.md §16 #86) — `/share/:token/feed.atom` and `.rss` — carry what
  `toPublicItem()` (or `toGiftItem()`) carries and nothing more, for the link's twenty newest
  items, each dated by the **day** of `added_at` — the day an item was added is public through a
  feed, the time of day never; a gift list's entries are all dated by the day of its newest want,
  never each want's own — never a read, a finish or its date, never progress, never a name. The
  feed is the page's whitelist in another shape.
- **A link's Ratings and reviews page and its feeds** (ARCH.md §16 #113) — `/share/:token/reviews`, `reviews.atom`,
  `reviews.rss` — exist only while an admin has `site_settings.reviews_on_shares` on, and it is **off for every
  instance, new or upgraded** (the column's default and `SITE_DEFAULTS`; unlike names, a new instance does not start
  with it). Off, the three routes answer exactly as an unknown path under the token does, the listing has no link
  and no `rel="alternate"` to them, and every other byte a link serves is what it was. On, they carry one entry per
  row of `reviews` — a rating, words, or both — for an item **inside that link** (`shareReviews()` filters by
  `itemFilterWhere()` with the link's `shareFilters()`, as the listing does, so no entry names a title the link
  doesn't already expose): the item through `toPublicItem()`, the member's rating and words, and the **day** it is
  dated by — the day the words were last written (`reviewed_at`), or for a rating alone the day it was given
  (`rated_at`). That day is the one thing published nowhere else; it is the review's own, never a read's date, and
  the time of day is never served. An entry is **signed only while `names_on_shares` is on** — the display name, or
  "A member", as a shared item's page signs — and unsigned otherwise, when no name is even read; never a username.
  So with names off these pages still show that several people rated a book, and each one's words: that is what the
  switch is for, and its text on Shared links says so. Never on a gift list. Entry ids are the review's own
  (`…/reviews#review-<id>`), so a rename changes none. Cached with the share pages (an hour per isolate; the admin's
  Save empties the handling isolate's cache, as for the other switches).
- **A link's Reading now page** (ARCH.md §16 #114) — `/share/:token/now` — exists only while an admin has
  `site_settings.now_on_shares` on, **off for every instance, new or upgraded**. Off, the route answers exactly as
  an unknown path under the token does, the listing has no link to it, and every other byte is what it was. On, it
  says what no share page said before — **that a book is being read now** — for the books inside that link
  (`shareNow()`, filtered by the link's `shareFilters()`) with a read still open: the read's own status, never
  `items.status` — owned or not (the owner's decision of 2026-12-02: e-books are catalogued Not owned, and are
  read all the same): a book the household doesn't own is listed when it is inside the link, with the Not owned
  badge a listing gives it, but **never with a page** — its own share page shows no progress, `toPublicItem()` is
  unchanged, and this page follows it. What is inside the link is the link's filters' to say. One line a book
  and **nobody named** while `names_on_shares` is off (no reader is read); a line per reader, by display name or
  "A member", while it is on — never a username. A page and percent only while `progress_on_shares` is on as well:
  the item's latest page with names off — what its own share page shows — each reader's own with names on. The
  list is in title order, and no start date, no time a page was recorded and no duration is selected, so the page
  can't say when anything began. Below it, **Recently played**: up to twelve of the link's games and records in the
  order last played — titles only. The play's date orders the rows and is never served; no count is shown there and
  nobody is named, whatever the names switch says: what is new is the order alone (the count stays on each item's
  page, §16 #54). No feed carries any of this. Never on a gift list.
- **A link's Year in review** (ARCH.md §16 #115) — `/share/:token/year/:year`, and `/share/:token/year` for the
  newest year the link has anything for — exists only while an admin has `site_settings.year_on_shares` on, **off
  for every instance, new or upgraded**. Off, the routes answer exactly as an unknown path under the token does, the
  listing has no link to them, and every other byte is what it was. On, it is the **household's** year counted
  **over the items inside that link alone**: `shareYear()` runs the statements the app's own Year in review runs
  (`yearStatements()`) with the link's filter added to each — `itemIdsSql()`, which is `itemFilterWhere()` with the
  link's `shareFilters()`, never a second counter — so no figure can count, and no list can name, an item the link
  doesn't already expose;
  and reading counts every book inside the link, **owned or not**, exactly as the app's own page counts (the
  owner's decision of 2026-12-02; a link captured as owned-only still counts only owned books, and a Not owned
  item's own share page still claims no read — `toPublicItem()` is unchanged). It shows books finished and
  pages read, most-read authors, the most-used tags of the link's own items (as text — their share pages show
  them), the average rating and the highest rated, the longest and shortest book as a page count each, and records
  spun and games played with the most played. Its chart is **how many books were finished in each month** — the
  one thing any share page says about when reading happened, and what the switch is for; never a day, never a
  title against a month (though a book named as highest rated, longest or shortest was finished that year). It
  never shows a member's own figure, a name, the fastest read (two dates: not queried), the undated count or how
  many members there are. Only a year with a dated finish or a play inside the link has a page — the rest 404 — and
  the pages never ask what today is. Its link preview (§16 #71) says the year and how many books, with no picture.
  Never on a gift list.
- **Saved views** (ARCH.md §16 #81) are the shelf's filter bar stored verbatim, so one may hold `q`,
  `readBy` and the decluttering filters (`addedYears`, `unplayedMonths` — `StaleFilter`, outside
  `ItemFilters` like `ReaderFilter`): never a share's source, never a key the publish form carries,
  never sent to connections.
- **Borrows** (ARCH.md §16 #82) — what is borrowed from someone not on Nalanda, the mirror of a loan —
  are as private as loans: the lender, dates and note reach no share page and no connection
  (`toPublicItem()` and `toConnectionItem()` have no key for them), the Borrowed pill is inside the
  app, and the Holding filter's Borrowed choice rides in `StaleFilter`, outside `ItemFilters`, so no
  share link can capture it.
- **Item history** (ARCH.md §16 #84) is admin-only and inside the app: `item_history` holds before and
  after values of an item's own fields — notes and location among them — and who changed them; no
  whitelist has a key for it, and a share page's bytes are unchanged by it.
- **Custom fields** (ARCH.md §16 #95) — the household's own, up to ten, text, yes/no or date, defined by an
  admin under Members — keep their values in `items.custom`, their own column and never `details`, which is
  published. A field is **private by default**: its values reach a share page only while its own "Show on
  share pages" switch is on, and then only on the shared item's page, by the field's name
  (`toPublicItem(item, { customFields })` → `custom: [{ name, kind, value }]`, filtered by `publicCustom()`
  whatever list it is given) — never a field's id, never the raw column, never on listings, feeds, link
  previews or gift lists, whose bytes are unchanged by a field's existence. The export's `custom` cell is
  by name and `custom` is in `PRIVATE_COLUMNS`, so no other format's import puts one into `details`.
  An import's unrecognised columns become fields too (§16 #119) — always with the switch **off**, and only
  in an admin's import; a member's fills the fields already here.
- **The interface language** (ARCH.md §16 #93) changes a share page only in its own few strings —
  the mark, the footer, the badges, "Not owned", "Read N times", the labels, the feed's titles —
  rendered in the **household's** language (`site_settings.language` where a translation is
  shipped, else English), never a member's choice (`users.locale` is for the signed-in app alone):
  a visitor can't tell from a share page what language anyone reads the app in. Item data, display
  names and everything else on the page are untouched. A household's own translation (the
  `translations` table) is imported by an admin alone, kept to the table's keys, and rendered
  escaped like any string — on share pages too, where it stands in for the shipped words of those
  same keys and nothing else; never inside an inline handler (the item page's delete confirmation
  moved to `data-confirm` for it).
- **The household's display font** (ARCH.md §16 #96) changes a share page only by a stylesheet link in its
  head (`/fonts/<key>.<format>.css`, a file since §16 #118 — public like the font, made from that address alone):
  an `@font-face` from `/fonts/<key>` and `--serif` with it in front — for the **household's**
  locale, never a member's, so a share page says nothing about what anyone reads the app in. Only the
  font's key, after its UUID check, and its format's fixed name reach the page (`displayFaceOf()`,
  `displayFaceHref()`); the file's name and size are shown on Members alone.
- **The read-only API** (ARCH.md §16 #88, `/api/v1/…`) is a member's own view, behind their token:
  it returns what that member's pages show — private notes, locations, prices included — to the
  holder of the token and nobody else. It is not a share: no route is public, a cookie never signs
  in there, and a token never signs into the pages. Tokens are kept as hashes, bound to the
  account's key and generation (#56, #70), and die with "Sign out other devices", a password
  change or the member's removal.

## Gift lists, want lists and purchase links

- **Gift lists** (ARCH.md §16 #53) are the one share kind that isn't a shelf: `shares.want_user_id`
  captures one member's **want list as it stands** and nothing else (no shelf, no filters).
  `shareFilters()` carries it as `wantedBy` and `itemMatchesShare(share, item, tags, wanters)`
  checks the item's wanters — the twins must keep agreeing (a test holds every share kind to it).
  They never count towards a shelf's visibility (`shareVisibility()`, `isWholeShelfShare()`).
  Their pages render `toGiftItem()` — title, creators, cover, type, publisher, published, length,
  description, `inCollection` and **purchase links** — built on `toPublicItem()`: no rating,
  review, reviews, read count, progress, tags or details. The title is "A want list", or the
  member's **display name** only while `names_on_shares` is on — never a username.
  Removing a member deletes their wants and their gift lists in `deleteUser()`'s batch.
- **"Wanted"** is a derived boolean — someone's want list holds the item and `copies = 0` — and the
  one public key want lists added: `toPublicItem(item, { wanted })` adds `wanted: true` only when
  asked and only while not owned, and `toConnectionItem(item, { wanted })` passes it to connections
  (shelf cards, item pages, feed entries) the same way — absent otherwise, so every other item's
  bytes are unchanged, and older peers drop the unknown key. Never whose want, never a count. It
  shows wherever "Not owned" does; a peer's `wanted` renders as our own fixed text. A Not owned
  item never claims a read: no status, no read count and no progress reach its share page (above).
- **Purchase links** are pasted, never generated, the item's (any member adds or removes one),
  and **public only on gift lists** — never on a shelf's share page or to connections
  (`toConnectionItem()` has no field for them). `checkPurchaseLink()` (`src/lib/links.ts`) takes
  only an absolute http(s) URL without credentials, on every way in (form, import) and again on
  the way out of a gift list; they render with `target="_blank" rel="noopener noreferrer"`,
  so a share token never reaches a shop. Want lists and links round-trip through `/export.csv`
  (`wanted_by`, `purchase_links`), with names as the reads and reviews cells carry them.

## Names outside the app

- **Names outside the app** (ARCH.md §16 #45) are a member's optional **display name**, never a
  username, and only while an admin has switched them on — two `site_settings` switches. A new
  instance starts with both on (§16 #49: the code's `SITE_DEFAULTS`, used only while there's no
  row); migration 0036 pinned every instance that already had members to what it had, so an upgrade
  never flips one. Tests about names off say so (`upgradedSwitches()` in test/member-helpers.ts).
  `names_on_shares`: a shared book's page adds `reviews` (each member's rating and review, signed
  with their display name or "A member"), still with no reads, no read dates and no "who read it".
  `names_to_connections`: the feed serves one entry per person with `by` (a display name),
  including kind `started`, and an item page adds `reviews`. Resolve names when serving,
  never when recording — `member_activity` rows point at a read, review, page or goal, never a person.
  **With both off, every served byte stays as before** (the pages that are a switch of their own, §16 #113–#115,
  aside — each says what it shows with names off): no `reviews` or `by` key at all, the
  household's `activity_log` stream and ids untouched; tests compare with and without display
  names. Named feed entries go out with ids past `MEMBER_ACTIVITY_BASE`; one stream is valid at a
  time, so named ids fail the removal check once names are off and household ids while they're on.
  A per-person start or finish is recorded only as it happens, dated then — never by a read's dates,
  never backfilled. A per-person entry also carries no `completedOn`: on an entry about one member that
  column is their read's end date, so `toFeedItem()` blanks it whenever the entry is a member's (named or
  not) and `keepForKind()` again on a named one; the household's own `finished` entry still carries the
  item's `completed_on`, as docs/proposals/connections.md §7 describes, so a connection learns when the
  household last finished a book and never when a person did. A rename or removal re-keys that member's entries in its batch
  (`rekeyMemberActivity()`), and a move of a read or review re-keys that one's (`rekeyMoved()`),
  so peers' held copies are withdrawn. Comments, borrow requests and recommendations are
  signed with `outwardName()` — the display name while names go to connections, else "A member",
  never the username. Names other instances send are strings from another instance (below).
  A session signed in with a temporary password (`must_change_password`) can set no display name
  — nor sign out other devices, nor make or revoke a token: `mustChangeMayReach()` in
  `src/index.ts` lets it reach only `GET /account` and `POST /account/password`, since whoever
  holds the temporary password isn't yet shown to be the member, and a name set there would go
  out on share pages with names on.

## Reading goals

- **Reading goals** (ARCH.md §16 #49) reach a share page only by a switch (§16 #115):
  `site_settings.goals_on_shares`, off for every instance, new or upgraded, greyed out on Shared links while names
  are off. It takes effect only while `year_on_shares` and `names_on_shares` are on too, and then a link's Year in
  review page for a year lists each goal set for that year by a member **with a display name** — the name, the
  target, the count — on a link that can hold books (no media type captured, or books). Never "A member": the
  statement requires a display name, so a member without one, and a member removed, has no line; never a username.
  The count is `goalCountSql()`, exactly what the member's own goal page shows — **every book they finished that
  year, on any shelf, owned or not: the one figure on a share page that isn't scoped to its link**, which the
  switch's text and a note beside the goals both say. Names are read when serving: a rename, a removal and either
  switch show at the next uncached render. Nowhere else on a share page, never on a feed or a gift list.
  To connections they are per-person
  entries — `goal_set`, `goal_halfway`, `goal_reached`, each `{ by, year, target, count }` and **no
  `item`** — served only while `names_to_connections` *and* `goals_to_connections` are on (the second
  greyed out on Connections while the first is off), and only for a member with a display name: never
  "A member". Their `member_activity` rows point at the goal (`goal_id`), never a person; a milestone
  also keeps the finish that crossed the line (`read_id`, `item_id`), so it goes only to views holding
  that book and goes when that read does, and a set goes to views that can hold books. Recorded only
  as they happen — the goal's own write in `setGoal()`'s batch, or migration 0036's triggers on a
  finish today or yesterday outside an import — never backfilled, and never dated by a read. A changed
  target re-keys the set and withdraws the old milestones; a deleted goal takes its entries; rename,
  removal and the switch re-key them (`rekeyMemberActivity()`, `setGoalsToConnections()`). What counts
  is `goalCountSql()` — a member's finished reads of books ending in the year — and the triggers
  carry it word for word. The goal kinds are the only item-less ones: `parseFeedEntry()` still needs an
  item on every other kind, and 1.3.0's parser (test/fixtures/items-v1.3.0.ts) skips goal entries.

## Connections

- Connections see only `toConnectionItem()` fields (`src/federation/items.ts`, built on
  `toPublicItem()`), and only for items inside a connection view. Availability is a derived
  boolean — never a borrower, due date or copies count, nor where the item is kept (`location`); reading history is a count
  (`readCount`, the household's), never the reads, their dates or their readers; the rating
  and review are the household summary, never a member's name — unless `names_to_connections` is
  on, and then only display names (see above). A view's status filters as the shelf does — In
  progress holds a re-read (§16 #64) — and a view filtered to In progress serves only reading still
  going on (`readingInView()`): no finish or goal milestone, and a reader's start and pages only while
  their read is open, though someone else still reading keeps the book in. Triggers on `items` record
  activity only while a connection view exists (migration 0007), dated by when it happened —
  an import's batch brackets itself with `import_in_progress` so old reads aren't news
  (migration 0021, ARCH.md §16 #40).
- **Custom fields never reach a connection** (ARCH.md §16 #95): `ConnectionItem` omits `toPublicItem()`'s
  `custom` key and `toConnectionItem()` passes no fields, so shelves, item pages, feeds and recommendations
  carry neither a field's name nor a value, whatever its share switch says — the switch is about share pages,
  and the fields are the household's own.
- Strings from another instance — household names, view names, feed entries, members' names (`by`, `reviews`), comments,
  recommendations (title, creators, the name it's signed with, the note) —
  render only as escaped text. Every *name* among them — a feed entry's `by`, a review's, a recommender's, a
  comment's author, a borrow requester's, a household's from its descriptor or connect request — is also cleaned
  on the way in as a display name typed here is (`parsePeerName()`, `cleanHouseholdName()`): control and format
  characters out, so a bidi override can't reorder the text around it on the Loans page, in a notification or in a
  loan's borrower, and a name that is nothing but them rejects what carried it. A comment thread is only ever shown to the two households in it. Never put them inside an inline handler such as `onsubmit="confirm('…')"`:
  the browser decodes HTML escapes back into quotes before it runs the script.

- **Asking for a title** (`GET /federation/find`, ARCH.md §16 #129) answers only with owned items inside a connection
  view, as `toShelfItem()` shows them, and compares the title column alone — never `items_fts`, which indexes notes and
  locations, so a "yes" would give away a word in them. This household asks only when a member presses the button:
  the title goes to every connected household, so no page, job or prefetch may ask by itself.

## Recommendations

- **Recommendations** (ARCH.md §16 #58) send `toRecommendedItem()` — built on `toConnectionItem()`: id, stamp,
  a view id, media type, title, creators, published, cover key, and `ids` (only `bgg_id`/`discogs_id` from
  details, whole numbers) — plus the note and an `outwardName()`; never a username, the ISBN or barcode
  columns, or anything toConnectionItem() lacks. Only for an item inside a connection view
  (`recommendableItem()`, checked at send time), and only to a household whose descriptor lists `Recommend`
  in `accepts`: 1.5.0 and older refuse a type they don't know (test/fixtures/*-v1.4.0.ts). A new directed
  type follows the same rule — advertise it in `ACCEPTS`, check `peerAccepts()` before queuing. What the
  receiver does with one (want, dismiss) is never sent back — though a wanted item on a shared shelf shows
  there as any item does. Wanting one copies its cover from their `/covers/`: `storeCover()` keeps raster
  types only and follows no redirect for a peer's URL, and `serveCover()` sends a sandboxing CSP, so no
  cover can run script on this origin.

## What describes this household's copy, and money

- A record's **condition** (ARCH.md §16 #55) — its media and sleeve grades — describes this
  household's copy, like `copies`: it is never published, not on share pages and not to
  connections. It lives in its own columns precisely because `details` is public; never move a
  grade into `details`, and an import drops an off-scale grade rather than keeping it there. Its
  **pressing** (label, catno, country, year, format, tracklist) is public catalogue data in
  `details`; connections get its plain values, not the tracklist. Discogs' API terms want
  "Data provided by Discogs." beside it, linked to the release, plus their not-affiliated notice
  (ARCH.md §16 #63): `discogsLink()` in `src/views/attribution.tsx` decides — a record with a
  `discogs_id` and something Discogs filled, never one typed in by hand — and builds the href from
  a numeric release id only (else discogs.com). Never `nofollow` on it.
- **Money is never published** (ARCH.md §16 #61). What was paid (`purchase_price`, integer minor
  units, with `purchase_currency`) is in no whitelist: never on share pages, never to connections,
  never a key of `toPublicItem()` or `toConnectionItem()`. `toPublicItem()` also strips money keys
  (`MONEY_DETAIL_KEYS` in `src/lib/money.ts` — libib's `price`) from the `details` it publishes; never
  move a price into `details`. Money is never a float: parse with `parseMoney()`, sum in SQL as
  `CAST(sum(…) AS TEXT)`, format with `formatMoney()`, and never add two currencies together.

## On paper: catalogue cards and bookplates

- **A catalogue card renders only `toCatalogueCard()`** (`src/lib/cards.ts`, ARCH.md §16 #110): the accession
  number, title, creators, publisher and year, ISBN and barcode, type and formats, series and number, tags, the
  shelf — and `location`, the one private field on it. Location is allowed because the pages that print a card
  (`/items/:id/card`, `/libraries/:id/cards`) are the household's own, behind the session middleware; it is
  still never on a share page or sent to a connection.
- **Never on a card**: notes, a price, a record's condition, a loan or its borrower, a read or its dates, a
  rating or review, the copy count, custom fields, `added_by`. A card is paper and may be left in a book that is
  lent out, so it is held to nearly what a share page shows, not to what the item page shows. Add a field to
  `toCatalogueCard()` only on purpose; test/print-pages.spec.ts holds its keys.
- **The line typed onto a bookplate** (`/bookplates?text=`) is rendered as escaped text and stored nowhere. The
  name it replaces is the household's own (`federation_settings.household_name`), shown here only to its
  signed-in members.
- None of these pages is public, and no share page links to one.

## Signing in a device

- **A "Sign in with your phone" request briefly holds a coarse location** (ARCH.md §16 #122). *What:* the asking
  device's browser and system as a session names a device (`deviceName()`, never the User-Agent), and the city,
  region and country Cloudflare's own lookup put on that one request (`placeOf(request.cf)`: "Pune, Maharashtra" and
  `IN`) — no coordinates, postcode, network name, time zone or address. *How long:* on the `device_pairings` row and
  nowhere else, so five minutes at most, less once the request is answered or claimed; never copied to the session
  (which keeps the device name, as it always did), never logged, never in a backup. *Who sees it:* the signed-in
  member who opens that request's approve link, and nobody else — not other members, not an admin, no share page,
  no connection. The approving phone's own place is read for that page and kept nowhere.
- Both are **untrusted text**: strings only, cut to a length, without control or direction-changing characters,
  rendered escaped in the page's text — never in an attribute, an inline handler or a script. "Location unknown"
  when Cloudflare says nothing; never a guess. (`wrangler dev` supplies a `cf` of its own — the developer's, looked
  up once by miniflare — so a local approve page shows the developer's own city on both sides.) The page says a location is
  approximate and can be wrong behind a VPN.

## KOReader's progress sync

- **A member's KOReader devices and the files they report are theirs alone** (ARCH.md §16 #116): `kosync_devices`
  (a name, a generated sync username, the SHA-256 of the MD5 the device sends — never the password) and
  `kosync_documents` (a file's hash, the device's model name, the last position and percentage, the book it is linked
  to). Read only by that member's Account page and by their device's own requests under `/kosync`, by the account's
  id **and** key: another member — an admin included — gets "not found". Never on a share page, a feed, a gift list or
  to a connection; not exported (settings about a device, like API tokens); in backups; gone in `deleteUser()`'s batch.
- **`/kosync` authenticates each request by its own username and key, never a cookie**, before the session
  middleware and skipped by the Origin check by path alone (`isKosyncPath()`); it writes only a page on the device
  owner's own open read of a book they linked (§16 #116 says when that starts the read). Devices and reported files
  are bound to `accountIdentity()`; failures count in `kosync_attempts`, never `login_attempts`; a GET counts nothing.
- **A device's GET hands back only what its own member's devices last sent for that file**; a wrong key and an
  unknown username get the same 401, and no answer names a member, a book or a title.
- **What a sync writes is the member's own reading** — a read started, a page on it — and reaches share pages and
  connections only as any page typed in the app does, by the existing switches and summaries. It clears the share
  cache when it writes a page, as a signed-in progress entry does.
- `test/privacy-canary.spec.ts` holds a device name, sync username, document hash and model name.

## Covers and the installed app

- `/covers/:key` is intentionally public — keys are random UUIDs; never make them
  enumerable or derived from item data.
- `/fonts/:key` is public too (ARCH.md §16 #96), before the session middleware, since the login page
  and share pages set their titles in the household's display font: its key is a random UUID like a
  cover's, and a font file carries nothing about the household — no name, no item, no member. Only
  an admin uploads or removes one (`/settings/*`); the upload form says the file becomes public like
  a cover, and that its licence is the household's responsibility. `/fonts/` serves only objects
  stored as fonts and `/covers/` never serves one, though they share the bucket.
- **The service worker never stores a page or an API answer** (ARCH.md §16 #48): only the
  files in `STATIC` in `public/sw.js`, and it leaves `/share/*` entirely alone. Held scans —
  offline, or with "Keep scanning" on (§16 #94): one queue — hold a barcode and a time, nothing
  else, and belong to the account signed in on the device: a different account's pages empty the
  queue, logout empties it, and POST /items and `POST /api/scans/add` each refuse a held scan
  (`scanOwner`) for anyone else. "Add all" sends the barcodes, the shelf and the device's stamp,
  nothing about anyone — twenty barcodes a request, made bare records, no covers (§16 #94); nothing new
  leaves the app. Bump `VERSION` in sw.js when `STATIC` or its
  behaviour changes.
- **A reminder's push is empty** (ARCH.md §16 #130): `wake()` sends no payload, so a push service never carries a title,
  a borrower or a date. The service worker asks `GET /reminders/due` with the device's session and stores nothing of the
  answer. `push_devices` rows work only while their session does (`LIVE_DEVICE`), never pass to another member on the
  same browser, are never shown or backed up, and take only the known push services' addresses (`pushEndpoint()`).
- **A stocktake stores nothing on the server** (ARCH.md §16 #112): its walk is on the device — a
  barcode and a time per scan, in a database of its own, and a note of which shelf and location it
  is of — and is the signed-in account's exactly as held scans are: another account's pages and
  logout empty it (`public/app.js`), and `POST /libraries/:id/stocktake/report` refuses another
  account's `scanOwner`. The page, the check and the report are in the app only, behind the session
  middleware (`no-store`); the report names a borrower only as the item's own page does, and none of
  it — the location least of all — reaches a share page, a feed, a gift list or a connection.
- **The browser keeps no signed-in answer either** (ARCH.md §16 #48, amended 2026-10-01): every
  response served behind the session middleware carries `Cache-Control: no-store` (set in
  `src/index.ts` after the handler), so Back or a restored tab on a shared device after a logout
  shows no notes, locations, borrowers or minted password; `POST /auth/logout` sends
  `Clear-Site-Data: "cache"`. Share pages, covers, static files and the login page are served
  before that middleware and cache as they did — never add `no-store` to `/share/*`, whose
  per-isolate cache (§16 #19) is a different thing and stays.
- **The spine view's colours** (ARCH.md §16 #109) are the one thing a signed-in page leaves in
  `localStorage` about the catalogue: `nalanda:spine:<cover key>` holding six hex digits. The key is
  the cover's random UUID, already public by design; never key it by an item's id or title, and
  never store anything beside the colour. The view itself is in the app only — a share page draws
  no spine.

# §16 #114 — A share link may have a Reading now page: the link's books being read at the moment, and its games and records in the order last played — a switch, off everywhere until an admin says

**Decided:** 2026-12-02. **Amended 2026-12-02:** the owner decided a book the household doesn't own is listed too (e-books are catalogued Not owned); it carries the Not owned badge and never a page. Cited as `ARCH.md §16 #114`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The app's own Now page (#104) answers "what are we in the middle of?" for the household. Nothing answered it for a
friend holding a share link: a share page shows no status at all, progress only by its switch (#34) and only on the
book's own page, and a play only as a count (#54). **The owner approved** a public twin of the Now page on a share
link, knowing it relaxes rules that were absolute: a share page never said a book was being read, never whose read it
was, and never anything of a play but how many.

**What was decided:**
- **A switch of its own, `site_settings.now_on_shares`,** admin-only on Shared links. **Off for every instance, new
  or upgraded** (migration 0065's column default, and `SITE_DEFAULTS`). Off, `/share/:token/now` answers as any
  unknown path under the token does, the listing carries no link to it, and every other byte a link serves is what
  it was.
- **`/share/:token/now`,** under the share router — its cache (#19), rotation, `noindex`, no link into the app, the
  service worker's hands off — linked from the listing ("Reading now") while the switch is on. **No feed.** Not on a
  gift list (#53).
- **Reading now** is what #104 means by it: a read whose own status is in progress (one per person per item), never
  `items.status` — the rule `readingInView()` keeps for connections too (#64): reading still going on, per read.
  Books only, only inside the link (`shareNow()` filters by `itemFilterWhere()` with the link's `shareFilters()`),
  **owned or not** — the owner's decision: e-books are catalogued Not owned (`copies = 0`) and are read all the
  same, so the page lists them as the app's own does, each with the "Not owned" badge a listing gives it. The link's
  own filters still decide what is inside it: a link captured as owned-only lists only owned books. Ordered by title — never by when anything began or was last touched.
  - **Names off** (`names_on_shares`): one line a book, nobody named, and no reader is read from the database.
  - **Names on:** one line per reader, signed with the display name, or "A member" for a member without one, as a
    shared item's page signs (#45). Never a username.
  - **Progress** only while `progress_on_shares` is on as well: with names off the item's latest page — exactly what
    its own share page shows; with names on each reader's own latest page. Page, length and percent, and the bar.
    **Never for a book the household doesn't own:** its own share page shows no progress (#13 — `toPublicItem()` is
    unchanged), and with the ownership condition gone this page would otherwise have shown a page the item's page
    withholds; the item page's rule wins, and the switch's text says so.
  - **Never** a start date, when a page was recorded, or how long a book has taken: none of them is selected.
- **Recently played:** the link's board games and records that have a play, the most recently played first, twelve
  at most (`SHARE_NOW_PLAYED`) — **titles only**. The play's date orders the rows and is not selected; no count is
  shown here, nobody is named, whatever the names switch says. What this adds to what was public is the *order*;
  the count stays on each item's own page (#54). There is no "last sixty days" window as the app's page has: a
  window would need a today a cached public page doesn't have (#69), and would say more about dates than an order
  does. A link that holds only books has no such list.
- **Cost:** two D1 calls — the link's row with the household's switches (#113), then one batch of both lists.
- **The cache** behaves as for every switch on Shared links (#113): the admin's Save empties the handling isolate's
  cache; others catch up within the hour.

**What it publishes that nothing did before**, and the switch's text says: that a particular book is being read now
(with progress off, a share page gave no sign of it); with names on, who is reading it; and the order in which the
link's games and records were last played.

**What it rules out:** a feed of this page; a date or a duration on it; a page for a not-owned book on it; a play's date, count
or players on it; the page on a gift list; starting a new instance with it on.

`test/share-now.spec.ts` holds it: off on a new and an upgraded instance; the route 404s with the unknown-path body
and every other page byte for byte, the listing differing by exactly its link; one line a book or a reader; progress
and names each by their own switch; no date anywhere; twelve at most; two D1 calls; the admin-only switch and the
cache. `test/privacy-canary.spec.ts` crawls it with the switch off and on.

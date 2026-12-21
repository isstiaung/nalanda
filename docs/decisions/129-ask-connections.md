# §16 #129 — "Do your connections have it?": one household asks the others about one title, when someone presses the button

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #129`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Before buying a book it helps to know that a friend could lend it. Connected households' shelves could be browsed, one
page at a time, but not asked about a title.

**What was decided:**
- **A button, never a lookup on its own.** Asking tells every connected household the title, so nothing is sent until
  someone presses **Do your connections have it?** — on the page of an item not owned, and on an Add result that isn't in
  the catalog. It shows only while a household is connected.
- **`GET /federation/find?type=&title=`**, signed as the shelves are. It answers with the owned items of that name inside
  a connection view, each as its shelf card already shows it plus the view it is in: nothing browsing wouldn't show.
  At most ten.
- **Matched on the title column alone**, up to a subtitle or a bracket on either side, ignoring ASCII case. Never the
  search index: it holds notes and locations, and "yes" to a word would say what they contain.
- **No protocol version, no `accepts` entry.** Nothing is queued, so an older household's 404 is answer enough; the page
  says it can't be asked until it updates.
- **Not stored.** An answer stays in the isolate's memory for five minutes, as a shelf page does (`SHELF_CACHE_MS`).
  The household asked records nothing.

**Cost:** two D1 calls to ask (a session aside); to answer, the views, one batch, and availability.

**What it rules out:** asking for every want in the background; a match by ISBN, which connections never carry (§9).

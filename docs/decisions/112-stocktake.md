# §16 #112 — Stocktake: a shelf checked against what was scanned along it

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #112`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A catalog drifts from its shelves: a book lent and forgotten, one put back in the wrong room, one bought and never
added. Nothing in Nalanda compared the two. A household can now pick a shelf — or one `location` in use on it — walk
along it scanning every barcode, and read what is there, what is missing, what belongs elsewhere and what the catalog
has never heard of.

**Decided:**

- **The page.** `/libraries/:id/stocktake`, linked from the shelf page, optionally `?location=` (only a location that
  shelf already uses; anything else is the whole shelf). It reuses the camera scanner (`public/scanner.js`), which
  hands every barcode to the page's own list through `window.nalandaScanSink` and keeps going, and has a labelled
  field for a handheld scanner or typing (an ISBN-10 with its `X` is taken there too). Each scan joins a visible list,
  newest first, with a count and a Remove; one `aria-live` line says what it was — "Scanned 12: The Dispossessed",
  "… — not in the catalog" — beside the camera's beep and buzz, never instead of words. The title comes from
  `GET …/stocktake/check`, one batch; with no signal the line gives the barcode and the scan stands.
- **Stateless on the server.** No table and no migration. The walk lives on the device (`public/stocktake.js`): a
  barcode and a time per scan, in an IndexedDB database of its own (`nalanda-stocktake`), plus a `localStorage` note
  of which shelf and location it is of, so another shelf's page offers "Go back to it" or "Start over here" rather
  than taking the scans for its own. It survives a reload. It belongs to the signed-in account exactly as held scans
  do (#48): scan-queue.js's stamp check, `app.js` emptying it when another account signs in and on logout, and the
  report refused (409) when asked with another account's `scanOwner`. It is separate from the Add page's queue: a
  stocktake never adds an item by itself. Titles shown in the list are kept in the page alone, so after a reload the
  list shows barcodes until the report is asked for.
- **The report.** `POST …/stocktake/report`, JSON, Origin-checked like every POST, at most `STOCKTAKE_CODES` (500)
  barcodes a request, answered as an HTML partial from **one D1 batch** (`stocktake()` in
  `src/db/queries/stocktake.ts`) — two D1 calls a request with the session's, whatever the number of codes. Each code
  is expanded into every form the catalog may hold it under (`stocktakeProbe()`: a 978 EAN-13 and the ISBN-10 it
  stands for, an ISBN-10 and its EAN-13, a UPC-A with and without its leading zero) and matched with `json_each`
  against `isbn13`, `isbn10_upc` (case aside, and everything `classifyBarcode()` sets aside in a scanned number:
  hyphens, dots, spaces, and a pasted tab, line break or non-breaking space) and the other editions' identifiers
  (#75), whatever the media type. The groups:
  1. **Here** — scanned, and in scope.
  2. **Missing** — in scope, owned (`copies > 0`), with something to scan, not scanned. An open loan's borrower shows
     ("Lent to …"), as the item's own page shows it: it explains the gap.
  3. **Elsewhere** — scanned and catalogued, on another shelf or at another location, with "Move here".
  4. **Not catalogued** — scanned, matching nothing, with "Hold these for Add items" and an "Add by hand" link each.
  5. **Can't be scanned** — in scope, owned, with no identifier at all: listed with a checkbox each to tick by eye
     (the ticks are not kept), and never counted as missing.
- **One scan, every copy.** An item is here after one scan, whatever its `copies`; two catalog entries under one
  barcode are both here after one. Counting copies is out of scope. Not-owned items (`copies = 0`) are never missing.
- **A long walk goes in parts.** A device holds up to `STOCKTAKE_SCANS` (2,000) scans. More than 500 are posted 500
  at a time; each answer names the items it found here (`data-seen`), and the last part is told them all (`seen`) so
  it calls none of them missing. The browser names each item once, and the server takes `STOCKTAKE_SEEN` (6,000) ids:
  the three earlier parts of a full walk, each naming as many items as one answer lists (`STOCKTAKE_MATCHES`, 2,000 —
  one barcode can name several entries, so the items found can outnumber the scans). A walk the device holds can
  therefore never be refused for the length of that list; a longer one is hand-made, and a 400. Past 2,000 entries
  named by one part's 500 barcodes — four entries a barcode, throughout — that part lists the first 2,000 by id and
  the rest are not called here. Only the last part lists Missing and Can't be scanned. The browser joins the parts
  into one report. Missing shows `STOCKTAKE_ROWS` (500) and Can't be scanned `STOCKTAKE_BY_EYE` (250), each with the
  whole count beside it and a line saying so when there is more: with up to 500 scanned rows in the same answer, that
  keeps one request's rendering near the house page of 1,000 rows (#57) and inside its CPU budget. A shelf with more
  missing than that is narrowed to a location.
- **"Move here" is the bulk move** (#47): a plain form to `POST /bulk`, `action=move`, back to the stocktake page,
  which shows the move's own notice and the report again. Any member may, as on a shelf page. Two small extensions:
  `/bulk`'s `back` also accepts `/libraries/:id/stocktake`, and a move may carry a `location`, which `bulkMove()` then
  sets too (an item already on the shelf but elsewhere on it counts as moved) — sent only by a stocktake narrowed to
  one, taken as that shelf already spells it (500 characters at most). A move without it is exactly what it was.
- **Not catalogued goes to the existing queue.** The button holds those barcodes in the Add page's own queue
  (`window.nalandaScanQueue`, 200 at most), where the review list and "Add all" (#94) take over. No new importer.
- **Privacy.** In the app only, behind the session middleware (`no-store`, and a temporary-password session can't
  reach it); any member may run one. Nothing is stored server-side, nothing reaches a share page, a feed, a gift list
  or a connection, and the service worker stores no answer — `stocktake.js` joins `STATIC` only as a file. `location`
  appears on the page, in its URL and in the device's note; all three are the signed-in app's.

**Why not a table of stocktakes.** A history of walks would be a new private table, a migration, an export column
and a retention rule, to answer a question nobody has asked yet. The report is worth reading once; what it changes
(a move, an add, a returned loan) is already recorded where it belongs.

**Costs accepted.** The report POST is a read, but the CSRF middleware's coarse rule clears this isolate's share-page
cache after any successful POST. A duplicate entry elsewhere under the same barcode is not listed when one in scope
matched. (When this was written the demo seed's books carried no ISBN — the script sent an `EAN/ISBN13` header
where libib's export writes `ean_isbn13`, and it landed in `details` — so on a seeded instance they all read as Can't
be scanned. The script sends libib's own header now, and #119 made the import read either spelling.)

**Tests:** `test/stocktake.spec.ts` (the forms a code matches under, every group, scope by location, the lent-out
note, the lists cut at 500 and 250, two D1 calls for a 300-code report, who is refused, the cap, the move through `/bulk`),
`test/stocktake-browser.spec.ts` (the script's parts loop against the app), and the stocktake steps in
`scripts/a11y.mjs`.

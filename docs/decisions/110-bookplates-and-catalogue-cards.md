# §16 #110 — On paper: catalogue cards and bookplates, printed from signed-in pages

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #110`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A household that numbers its books (`accNo()`) can now put that number on paper: a catalogue card for an item,
a shelf page's cards on one sheet, and "Ex libris" bookplates. All three are ordinary pages in
`src/routes/print.tsx`, behind the session middleware like every other — any member may print, a signed-out
request goes to log in, and every answer is `no-store`. No migration, no new table, nothing stored.

**Pages.**
- `/items/:id/card` — one card, 125 × 75 mm (the drawer's 3 × 5 inches); linked from the item page as "Print
  catalogue card". An item that isn't there, or an id that is no id, is a 404.
- `/libraries/:id/cards` — the cards of one page of a shelf, the same sixty its own address lists: the shelf page
  and this one share `shelfListing()` (routes/libraries.tsx), so the filters, sort, saved view and page are read
  once, the same way. Two across, eight to an A4 or Letter sheet, `break-inside: avoid`. Linked from the shelf
  page as "Print cards", which carries the shelf's view too (`view=grid` or `spines`): the cards are the same in any,
  and "Back to the shelf" returns to the one it was in.
- `/bookplates` — a sheet of 4, 6, 9 or 12 plates (`?per=`), in the sidebar under Settings for everyone.

**What a card carries** is `toCatalogueCard()` (src/lib/cards.ts), a whitelist like `toPublicItem()`: the
accession number, title, creators, publisher and year, ISBN and barcode, type and formats, series and number,
tags, the shelf — and **`location`**. That is the one private field on it, and it is allowed only because the
page is the household's own, authenticated one: a card exists to say where a thing goes back to. A card is
paper, though, and paper gets left in a book that is lent, so everything else the household keeps stays off it:
**never notes, a price, a record's condition, a loan or its borrower, a read or its dates, a rating or review,
the copy count, custom fields, or who added it**. A new field reaches a card only by being added to that
function on purpose. No cover is printed, and none is fetched.

**The name on a bookplate** is the household's name as its connections know it
(`federation_settings.household_name`), the only place a household names itself; where there is none the plate
has a ruled line to sign. One line typed on the page replaces it for that sheet: a GET parameter (`?text=`),
cut to one line of sixty characters, rendered as escaped text, **stored nowhere** — the next visit knows nothing
of it. Each plate also leaves a ruled `№` for the accession number, by hand.

**Printing.** The screen shows a preview in the theme's own paper and ink, at the paper's size (millimetres), and
a Print button: `button[data-print]`, pressed by one listener in `public/app.js` — never an inline handler —
and shown only where script runs; beside it, words say the browser's own Print does the same. `@media print`
in app.css applies only to a page that holds a `.print-sheet` (`html:has(.print-sheet)`), so every other page
prints as before: it hides the sidebar, the phone's bar and everything `.no-print`, and sets the colour tokens
themselves to black and white, so a sheet printed from the lamp-lit theme carries none of it. Titles and the
plate's name are in `--serif`, which is the household's display font where it has one (#96).

**Not done:** no `@page` size or margins (the browser's own apply, and both sheets fit A4 and Letter inside
them); no card for a whole shelf at once beyond its page of sixty; no QR or barcode on a card.

# §16 #111 — A command palette: one key to jump to an item, a shelf, a tag, a creator, a series or a page

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #111`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Getting from one place in the app to another meant the sidebar, then a list, then a row — or the Search
page, which finds items only. The owner approved one control that reaches anything by name.

**Decided:**

- **A dialog on every signed-in page**, rendered closed by the layout (`src/views/palette.tsx`) and opened by
  `public/palette.js`: Ctrl+K or ⌘K anywhere; `/` when focus is not in a field; and a visible "Jump to…"
  button — in the sidebar, and the magnifier in the phone's bar (which used to be a link to Search). No
  feature is keyboard-only, and the single-character key never fires while typing; it can also be switched
  off in the dialog, kept on the device (WCAG 2.1.4). Escape, Close, a click outside or the shortcut again
  close it, and focus goes back where it was.
- **Without script it is a link.** The button is served as `<a href="/search">` and palette.js makes it a
  button (links navigate, buttons act — §18). `GET /palette` asked for as a page redirects to `/search` with
  the same words: the list is only ever a part of the dialog, so that one handler has no page of its own.
- **A native `<dialog>` opened with `showModal()`** — the page behind is inert and focus is kept inside by
  the browser — holding WAI-ARIA's combobox with a listbox popup: focus never leaves the field, the arrow
  keys move `aria-activedescendant` over the options, Enter follows the active one, and a polite live region
  says how many there are. Each option is a real link with the option role, so a tap, a click and a switch
  need no script. Enter on a list that is a keystroke behind the field (its answer not in yet) submits the
  form instead: the search page for exactly what was typed, never a stale first option.
- **The pages are the sidebar's own list.** `navPages()` in `src/views/layout.tsx` flattens the pinned links
  and `navGroups()` — what the sidebar renders — so a link a member isn't shown isn't offered. They are in
  the dialog as served: opening it, and nothing typed, ask D1 nothing. Matching a page by name is done on
  the server, in the request's language.
- **Everything else is one D1 call.** `paletteMatches()` (`src/db/queries/items.ts`) is one `batch()` of up
  to five statements: 6 items — the search page's own id query, full-text index and operators (#80), with
  title, creators, kind and shelf name joined on, best first, no covers — and 4 each of shelves, tags,
  series (substring matches on their small tables) and creators (distinct `creators` strings from the index,
  split by `splitCreators()` and kept when a name holds every word typed — there is no creators table, #72).
  The last option is always "Search the catalog for …". Fewer than two characters match pages only: one
  letter would rank most of the catalogue. `test/query-cost.spec.ts` holds it to one call, a batch, and to
  100 rows read (measured: 8 to 45 on 2,000 items).
- **Publishers are left out.** No index holds `items.publisher`, and the full-text index has no publisher
  column, so matching one is a pass over every item: 2,010 to 2,047 rows read per request on 2,000 items,
  on every pause in typing, against 8 to 45 without it — and rows read are what D1's free plan rations
  (#68). A publisher is two steps away instead: "Publishers" is one of the palette's pages, and that page
  narrows by name. Bringing them into the palette wants an index, so a migration, first.
- **In the app only.** The index matches private notes and `location`; the rows show neither. The route is
  registered after the session middleware — `no-store`, a signed-out request sent to log in, a
  temporary-password session refused (and its pages carry no palette) — nothing under `/share` answers for
  it, and the service worker keeps only the script (`STATIC`, `VERSION` 4), never an answer.
- **The request is htmx's**, on the form (`hx-get`, 200 ms after the last keystroke, a newer request
  replacing one still out); app.js marks the form `aria-busy` as it does every sender (#105). A request
  that fails is said inside the dialog — the page's own message region (#65) is inert behind it. The
  script's state is one variable, closed or open, mirrored as the dialog's `data-state` (#105).

**Costs accepted.** Shelf and series names are matched in the Worker, not in SQL: SQLite's `lower()` folds ASCII only,
and the needle is folded by JavaScript, so "Österreich" met neither "österreich" nor its own name as typed. The two
statements return their whole tables — which `instr()` read in full anyway, so the rows D1 reads are unchanged — and
the names are folded as the needle is. A query is cut to its hundred characters between characters, never through
one: half an emoji is a string `encodeURIComponent` refuses. On a phone the bar's magnifier now opens
the palette rather than the Search page, which is its last option and the first of its pages.

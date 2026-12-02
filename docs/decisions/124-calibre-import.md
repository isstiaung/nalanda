# §16 #124 — A Calibre catalogue imports as e-books: matched and only ever added to, owned unless the importer says otherwise, no path kept

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #124`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Calibre is where people who read on a Kindle or a Kobo keep their e-books, and the household's e-books were
the part of its library Nalanda could not take in. **The owner approved** a fifth import format beside libib,
Goodreads, StoryGraph and LibraryThing; the mapping below was set by the lead and built without a real export
to hand — see **Unverified**, which is the part to check.

**What was decided:**
- **Two files, one mapper.** Calibre's catalogue CSV (*Convert books → Create a catalog of the books in your
  calibre library → CSV*, or `calibredb catalog books.csv`) is parsed in the browser as every CSV is (§12).
  `calibredb list --for-machine` writes JSON; `public/calibre.js` turns that array into the same rows of text
  cells (a list joined with ", ", the identifiers as `key:value` pairs, a custom column's `*name` as `#name`),
  so the server maps one shape and never parses a file.
- **Recognised by its columns** (`looksLikeCalibre()`): a `title` beside at least two of `author_sort`,
  `title_sort`, `series_index`, `identifiers`, `uuid`, `library_name`, `pubdate` — after our own export and the
  three reading sites, before libib, the fallback. Header case, spacing and order don't matter.
- **One place decides a row** (`acceptCalibreRow()`): accepted as an item, or left out with a reason the
  preview and the result both name — "no title", or a value past its field's length. Nothing is cut to fit.
- **Field limits (#123) hold as for every importer.** A row whose title, authors or publisher is over 500
  characters, whose description or notes are over 10,000, or with a tag over 100 or a series' name over 200
  (`wholeSeriesName()`, never the cutting `cleanSeriesName()`), is **left out whole** and counted by the field —
  `acceptCalibreRow()` asks `importRowProblem()` of the row it mapped, and the route counts it in the same
  `tooLong` report (`[{ reason, rows }]`) the other formats' rows go to, in the preview and the result; `left`
  keeps Calibre's own reasons. A book here such a row would match gains nothing from it. `mergeCalibreItems()`
  guards behind it with `assertImportRow()`, as `mergeImportItems()` does, so a caller that didn't check can write
  nothing over a limit — new or matched: its writes to a matched book (ISBNs, an edition, a series, tags) take only
  values a checked row carries. The ASIN's custom value is ten characters by its shape, inside a custom text
  field's 500, and takes the unknown-column path (#119), which leaves out any value over that.
- **`comments` is the member's data, not a provider's: kept whole, and its row left out when too long.** Calibre
  often fills `comments` from a metadata source, but the cell is in the member's own file and may be what they
  wrote or edited, and the owner's rule for #123 is that an import skips an over-long row and never truncates.
  So the description goes through `tidyDescription()` — `cleanDescription()`'s HTML and markdown tidying without
  its fit — and is measured as it would be stored (markup gone), not as the cell's raw length: a blurb of 10,000
  characters wrapped in HTML still comes in, whole. `cleanDescription()`, which shortens at a sentence with an
  ellipsis, stays for providers' text only; the two are one tidying, so they never disagree on what is stored.
- **The mapping.** A book. `authors` (joined with " & "; a "Last, First" piece turned round; `author_sort` only
  when `authors` is empty) → creators. `isbn`, then `identifiers`' `isbn:` → ISBN-13 or ISBN-10. `publisher`.
  `pubdate`'s day → published (Calibre's "undefined" date, the year 101, is none). `timestamp`'s day → the date
  added (#90). `tags` → tags. `series` + `series_index` → the series (#52; an index without a series is nothing
  — Calibre writes 1.0 on every book). The first of `languages` → ISO 639-1 through `languageFromProvider()`
  (`eng` → en, `fra`/`fre` → fr); one it does not know is left to the household's default. `comments` → the
  description through the providers' tidying, `tidyDescription()` — no second HTML cleaner, and no fit (above);
  like a provider's blurb, one under 40 characters is dropped. Calibre keeps no reading, so no read is made and status is Not started.
- **Held as** (#75): `ebook`. `formats` is read only for the kind of each file — what follows the last full
  stop — and when **every** file is audio (mp3, m4b, m4a, aax…) the book is `audiobook` instead; with both
  kinds, both. A row naming no file is still an e-book: it is in a Calibre library.
- **No path is ever stored.** `formats` and `cover` are paths on someone's disk. One is read for file kinds,
  the other not at all; `id`, `uuid`, `size`, `library_name`, `title_sort`, `author_sort` are dropped too.
  Nothing of a Calibre row goes to `details`. A test dumps every table the import writes and finds no path.
- **Ratings are the importer's own** review (#43), on 1–10, as a Goodreads row's rating is. Calibre stores
  half-stars 0–10 and its catalogue writes that number, but some versions and tools write stars 0–5, and a
  file can't say which: **the largest rating in the whole file decides** — past 5, out of ten; otherwise stars
  (the other reading would mean nobody rated anything above 2½). The page computes it once and sends it with
  every batch (`ratingMax`), so all batches agree; the preview says which reading was used.
- **Owned or not is asked.** E-books are why "Not owned" is ambiguous. The Import page has a choice, used only
  for a Calibre file: **"These are e-books I have (owned)"** — the default, `copies = 1`: the file is in the
  person's library — or **"Catalogue them as not owned"** (`copies = 0`). It is sent with every batch.
- **A book already here only gains** (`mergeCalibreItems()`). Matched as a Goodreads row is — ISBN-13, ISBN-10,
  then title and first author (`TitleIndex`, #14) — but among **books** only. A match gets: the file's formats
  added to its own; the file's ISBNs when it has none at all, or, when it has a different one, the file's as an
  **"also held as" edition** (#75), so a scan of either finds it; the series when it is in none; the file's
  tags, while it holds fewer than 50 (#123: the rest left out and counted, `tagsFull`); the importer's rating when they have no review of it (`reviewWriteStatements(…, 'add')`). Never its
  title, creators, description, publisher, shelf, date added or **copies** — a matched book catalogued Not
  owned stays so, and the preview counts those ("set it on the book's page"): flipping it would have to settle
  wants and borrows as the Holding toggle does (#13, #82). So a second import changes nothing, not even
  `updated_at`, and the preview says how many books are new, how many matched and what they would gain.
  **A book the file adds is matched the same way by the rows after it**, in the same batch: each planned insert
  is indexed by those keys as it is planned, and a later row for it is folded in by the rules above
  (`foldCalibreRow()`) — forms joined, tags added, a missing ISBN, series or rating filled, never one replaced —
  and counted as matched. So the same new book twice in one file (an EPUB and an MP3 kept as two Calibre entries)
  is one book with the same counts whether the two rows fall in one batch or two.
  Calibre does not go through `mergeImportItems()`: that merge is about *reading* (reads reconciled, the file
  winning for rating, review and notes), and Calibre brings none — it brings a holding.
- **The ASIN is kept, privately, as a custom field.** An `amazon:`, `amazon_<country>:`, `asin:` or `mobi-asin:`
  identifier shaped like a Kindle ASIN (ten characters from `B0`) is not a barcode and does not fit an
  edition's identifier, which is digits (`cleanEditionIsbn()`), and no migration was to be added. It takes the
  unknown-column path (#119) under the name **ASIN**: a private text field, made by an admin's import, within
  the household's ten, never on a share page or to a connection — findable later by whatever matches Kindle
  data. An `amazon:` id that is an ISBN-10 (a printed book's) is read as the ISBN. Every other identifier
  (`goodreads:`, `google:`, `url:`…) is dropped.
- **Custom columns** (`#genre`; `*genre` in the JSON) are never read as Calibre's own — `#isbn` is not `isbn`
  — and become private custom fields named without the mark, as any unrecognised column does (#119), on the
  books the file **adds**; a matched book takes none, as with every merging importer.
- **Budget.** A batch is three D1 calls at most beside the route's own reads: every item's match keys; with a
  match, one batch reading the matched books' editions, tags and the importer's reviews; and **one** batch for
  every write — new books and additions together, inside the import marker (#39, #40), the additions under the
  writer's name for the item history (#84). No more calls than a Goodreads batch; the same for one match or two hundred.

**Unverified — check against a real export.** Written from Calibre's documentation and memory:
- the catalogue CSV's header names: `author_sort`, `authors`, `comments`, `cover`, `formats`, `id`,
  `identifiers`, `isbn`, `languages`, `library_name`, `pubdate`, `publisher`, `rating`, `series`,
  `series_index`, `size`, `tags`, `timestamp`, `title`, `title_sort`, `uuid`;
- whether **`identifiers`** appears in the CSV at all, and as `isbn:…,amazon:…` or as a Python dictionary
  (`{'isbn': '…'}`) — both are read;
- whether **`formats`** holds kinds (`epub, azw3`) or full paths, and its separator — both are read;
- whether **`languages`** is `eng` or a name ("English") and how several are joined — both are read, the first used;
- **`rating`**'s scale, as above;
- the dates' form (`2011-06-14T00:00:00+00:00` assumed; only the first ten characters are read) and the
  "undefined" date's year;
- **custom columns'** prefix in the CSV (`#name` assumed) and in `calibredb list` (`*name` assumed);
- `calibredb list --for-machine`'s field names and shapes (`authors` a string, `formats` and `tags` lists,
  `identifiers` an object), and the `-f all` flag — an `authors` or `author_sort` list, if one comes, is joined with
  Calibre's own " & " (a ", " would read two people as one "Last, First");
- the columns known and dropped on a guess: `last_modified`, `series_sort`, `path`, `ondevice`, `marked`,
  `template`, `au_map`, `book_producer`, `has_cover`. One that is spelled otherwise becomes a custom field —
  private, but it would use one of the ten.
The fixture `test/fixtures/calibre-catalog.csv` is **hand-made** from the same knowledge.

**What it rules out:** storing a file path, a Calibre id or the library's name; the ASIN in `isbn10_upc`, an
edition or `details`; an import that marks a book here owned, re-dates it or rewrites what was typed; guessing
a rating's scale row by row; a Calibre page count (Calibre has none — a plugin's `#pages` is a custom column
like any other; mapping it to `length` would be a small later change); server-side parsing of either file.

Touches #14 (matching), #39 and #40 (the batch and its marker), #123 (field limits), #43 (whose a rating is), #52, #75, #76, #90,
#95 and #119 (where the ASIN and custom columns go). `test/calibre-import.spec.ts` holds it, with
[runbooks/import-from-calibre.md](../../runbooks/import-from-calibre.md).

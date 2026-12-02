# §16 #119 — A CSV column nobody recognises becomes a private custom field, never `details`

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #119`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

`details` is published: share pages and connections render it whole, minus the money keys (§9). Until now
every importer but Nalanda's own put a column it did not recognise into `details`, "so the import is
lossless", and only a denylist of private-sounding names (`PRIVATE_COLUMNS`) stood between such a column and
a share page. A spreadsheet's `Insurance ref`, `Gift from` or `Where I hid it` was public the moment a shelf
was shared. A security review on 2026-12-02 named it, and **the owner decided**: an unrecognised column is
imported as a **private custom field** (#95) — nothing is lost, and nothing new is published unless an admin
later switches that field on.

**What was decided:**
- **Three kinds of column, per format.** *Mapped* columns go to the item's own fields, as before. A format's
  *own catalogue facts* — the columns that format is known to have and that anyone could look up — stay in
  `details`, by an allowlist per mapper in `src/lib/csv.ts`: libib's `number_of_discs`, `number_of_players`,
  `age_group`, `ensemble`, `aspect_ratio`, `esrb`, `review_date`, `ddc`, `lcc`, `lccn`, `oclc` (and a `price`
  that could not be read as one, which published pages strip, #61); Goodreads' `average_rating`, `binding`,
  `original_publication_year`, `spoiler`; StoryGraph's `contributors`; LibraryThing's classification,
  subjects and physical size. The ids the mappers write themselves (`goodreads_book_id`,
  `librarything_book_id`, `storygraph_uid`, an ISBN cell that isn't one) stay too. **Everything else is
  unknown** — the allowlist replaces the fall-through, so a column is public only because someone listed it.
- **An unknown column is a household custom field of its name**: matched to a field already here the way the
  export's `custom` cell is (case and spacing aside), its cell checked by that field's kind; with no field of
  that name, a **text** field is made, `on_shares` **off**, after the fields already there, named as the file
  wrote the header. The value lands in `items.custom`. An admin who wants it public switches the field on
  under Members, as for any field.
- **One batch, one statement.** The fields a batch of rows needs are made by a single `INSERT … SELECT` over
  the names, at the head of the items' own batch (#39); a new item's values for them are looked up by name in
  its own insert (`json_patch` over a subquery), since a field's id exists only once the batch runs. The
  import's D1 calls do not grow with its columns: one more read (the household's fields), and only for a file
  that has an unknown column. A dry run writes nothing.
- **The household's limit holds** (`CUSTOM_FIELD_LIMIT`, ten). Columns are taken in the file's order while
  there is room; the ones that do not fit are **skipped and named** in the preview and the result — never
  silently, never by falling back to `details`. The statement checks the cap and the name's uniqueness itself,
  as `createCustomField()` does, so a field added by an admin at the same moment cannot make an eleventh.
- **Only an admin's import makes a field.** The fields are the household's and only an admin adds one under
  Members; a member's import fills the fields already here and names the columns it left ("only an admin's
  import adds a custom field").
- **What makes no field:** an empty column, or one whose every value fails to fit (a batch is 200 rows, so a
  column first filled in row 300 is made by the second batch); a header a field's name cannot hold (over 40
  characters once cleaned — named as "unusable"); a header that is one of Nalanda's own column names which
  that format does not read (`details` or `custom` in a libib file — "reserved", named); and anything in
  `PRIVATE_COLUMNS`.
- **Values.** Text of up to 500 characters (`MAX_CUSTOM_TEXT`), whitespace collapsed, as the item form takes
  it. A longer cell, or one that does not fit an existing field's kind (not a date for a date field, not
  `true`/`false`/`1`/`0` for a yes/no), is **left out and counted** ("N values don't fit") — not cut short.
- **`PRIVATE_COLUMNS` stays**, with a second job: those names are neither `details` nor a custom field. Each
  has a real home (`location`, `notes`, the reads, loans, grades, money) that the mapper fills where it can;
  a `loans` cell as a text field would be a private thing in the wrong place. It is no longer the only guard.
- **A row merged onto a book already here** (Goodreads, StoryGraph, LibraryThing, #14) brings its reading,
  rating, review, notes and tags, as ever, and none of its unknown columns: a merge never touched `details`
  either. The report covers the rows the file **adds**.
- **Nalanda's own export is unchanged**: it has no unknown columns, a column added to one by hand is dropped
  as before, and a `custom` cell naming a field this household lacks is still dropped and counted (#95) — an
  export is a statement of one household's fields, and importing one does not redefine another's.
- **Two mapping fixes found on the way.** The libib mapper now reads a header with every run of punctuation
  or spaces as one underscore, so "EAN/ISBN13" and "UPC/ISBN10" are libib's `ean_isbn13` and `upc_isbn10`
  (the demo seed sent the former, and every seeded book arrived without an ISBN); and it reads a plain
  spreadsheet's `Author`/`Authors` as the creators and `ISBN` as whichever ISBN it holds — otherwise each
  would now take one of ten fields.
- **Existing items are untouched.** No migration, no rewrite of `details` already stored: what an earlier
  import put there stays, and stays public. A household checks by opening a shared item's page (everything
  under "Details" there is what `details` publishes) or by reading the export's `details` column.

**What it rules out:** `details` as a catch-all; a field made by a member's import; raising the limit for an
import's sake; truncating a value to make it fit; making fields from a merged row; guessing a kind (a column
of dates is still a text field — an admin who wants a date field makes one first, and the import fills it).

**Costs accepted.** A wide spreadsheet uses up the household's ten fields, and an admin has to delete the
ones they did not want (which deletes their values). The preview samples the first 200 rows, so a column that
is empty there is first named by the import's result. A libib `review_date` and a Goodreads `spoiler` stay
in `details`, as they always were.

Touches §9 (how a value reaches `details`), #95 (who makes a field, and how), #39 and #57 (the batch), #87
(the reading-site mappers). `test/import-unknown-columns.spec.ts` holds it, and `test/privacy-canary.spec.ts`
imports a sentinel column and finds it on no share page, feed, gift list or connection endpoint.

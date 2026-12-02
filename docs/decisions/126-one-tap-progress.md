# §16 #126 — The progress field takes a page or a percentage; the installed app's long-press menu opens Reading now

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #126`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

An e-reader shows how far through a book is as a percentage; a paper book, as a page. Recording progress meant
working out the page first. **The owner approved** one field for both and a shortcut to Now; the rules below were
set by the lead.

**What was decided:**
- **One field, one parser.** The progress field on **Now** and on the **item page** (two forms, one route,
  `POST /items/:id/progress`) takes `212` or `47%` / `47 %` / `47.5%` (a comma for the point too).
  `parseProgressInput()` in `src/lib/progress.ts` is the only reader; the browser's `pattern`
  (`PROGRESS_PATTERN`) is a courtesy. A percentage becomes a **page** of the book's `length` — the only thing
  stored, as before (#34): rounded to the nearest page, **a half up** (47.5% of 300 is 142.5, page 143),
  computed in whole hundredths so the half is exact, never below page 1. **100% is the last page, not a finish**:
  finishing stays its own button, with its date (#41).
- **Refused, never guessed.** A percentage of 0 or over 100, a page outside 1–100,000, or anything else is
  refused with the reason. A percentage for a book with **no page count** is refused too — the page can't be known
  — and the refusal says so with a link to the book's edit form, where the count is set (on Now, the
  `nolength` refusal code; on the item page, in the swapped section). A whole page needs no count, as before.
  Where a book has no count, Now's field asks for a page only.
- **The text keyboard.** The field's `inputmode` is `text`: no numeric or decimal keypad on iOS or Android has a
  `%`, so a numeric one would make the percentage impossible to type. The placeholder and label say "Page or %";
  the item page adds a visible hint (`aria-describedby`).
- **Shortcuts.** The manifest gains **Reading now** (`/now`), first, beside the existing **Scan a barcode**
  (`/add`, which is how an item is added). The manifest is English only, as it already was; it is not in the
  service worker's `STATIC`, so `VERSION` doesn't move.

**What it rules out:** storing a percentage; a percentage guessed without a page count; 100% marking a book
finished; a second parser in the browser.

Touches #34, #41, #48 and #104. `test/quick-progress.spec.ts` and `test/pwa.spec.ts` hold it.

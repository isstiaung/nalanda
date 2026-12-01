# §16 #106 — The queries by domain: `src/db/queries/`, one module each, behind the same `queries.ts`

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #106`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

`src/db/queries.ts` had grown to 6,014 lines: 295 exports and some 120 private helpers under forty section
comments. The rule it kept — only `src/db/` touches D1 — was worth keeping; one file that nobody could hold in
their head was the cost. Its sections had also drifted from their headings (the reads' own writes sat under
"quotes", a member's removal under "display fonts"), and 47 private helpers were used from another section.

**What changed.** The statements moved, unedited, into `src/db/queries/`, one module per domain:

| Module | Holds |
|---|---|
| `core.ts` | the D1 handle, `Actor` and its guards, what several modules share. Imports no sibling |
| `settings.ts` | site settings, the interface language, the household's display fonts |
| `accounts.ts` | users, one-time links, device sessions, pairing, recovery, names, API tokens, login throttling |
| `libraries.ts` | shelves, their totals, saved views |
| `shares.ts` | share links and their feeds |
| `items.ts` | items, tags, search, creators and publishers, the cover backfill |
| `series.ts`, `bulk.ts`, `quotes.ts`, `reviews.ts`, `custom.ts`, `yearreview.ts` | what they say |
| `loans.ts` | loans, and borrowing from someone not on Nalanda |
| `reads.ts` | reads, reading progress, reading goals |
| `wants.ts` | want lists, purchase links, catalogue matches |
| `plays.ts` | plays, what to play tonight, now reading & playing |
| `importexport.ts` | bulk import, the Goodreads match-and-merge, the export's cells |
| `trash.ts` | the trash and item history |

`src/db/queries.ts` is now their public face: it re-exports, by name, exactly the 295 names it exported before, so
no route, test or script changed its import.

**Rules.**

- Everything outside `src/db/` imports from `src/db/queries`, never from a module. A name a module exports that
  `queries.ts` doesn't re-export is shared between modules only (`asWriter()`, `withReadState()`, …).
- A new query goes in its domain's module and, if the app calls it, in the list in `queries.ts`.
- The modules import each other in cycles, as the sections always called each other; that is safe for functions.
  A **constant** another module reads while it loads (`PLAYABLE_SQL`, in `YEARS_WITH_DATA`) lives in `core.ts`,
  which imports no sibling — otherwise the load order decides whether it exists yet.
- `test/lifecycles.spec.ts` reads `src/db/**/*.ts`, so the guard against a hand-written status covers the modules.

**Not done.** `src/db/federation.ts` stays one file. No statement was rewritten; this was a move.

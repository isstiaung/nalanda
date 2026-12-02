# §16 #107 — "What should we spin tonight?" is the game picker's twin for records: format, tag, decade and "not played lately", from what the catalogue already holds

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #107`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The owner asked for #60's page for the records: say what the household is in the mood for, see what fits in random
order, or let it pick one. `/spin` is that page, in the same family — the filter form, the status line, the list, and
"Pick one for us" with **Pick another** to draw again.

**The filters, each from data already there — no column, no migration, no request to Discogs:**
- **Format** — the forms a record is held in, `items.formats` (#75): LP, 7", 10", CD, cassette. Matched between commas,
  so one code never matches inside another. The pressing text in `details.format` ("2×Vinyl, LP, Album, Reissue") was
  looked at and left alone: it is free text from Discogs, and #75 already reduces it to these codes when a record is added.
- **Tag** — genre lives in tags. The form lists the tags carried by records that are here; the value is bound, never
  spliced into SQL.
- **Decade** — the first four digits of `published` ("1977", "1977-02-04"). The form lists the decades the records
  that are here come from.
- **Last played** — no play in the last N months, counted back from the device's today (`todayOf(c)`, #69), a record
  never played included, exactly as the shelf's "Not played lately" reads it (#81); or **Never**, only those.
- **No "not enough details" group.** A game missing its player count *might* fit, so #60 lists it apart. A record
  with no format or no year simply isn't an LP or from the 1970s until someone says so: it fits whenever that filter
  isn't set, and is left out when it is. Genre from `details.genres` is not a filter — tags are what the household
  curates, and two vocabularies in one list would be noise.

**What "here" means** is #60's: a record (`media_type = 'vinyl'`, the type that takes plays, #54) in the collection
(`copies > 0`) with a copy not out on loan. Random order; last played is shown on each row and doesn't steer it;
"Pick another" never repeats the pick just shown while another fits (`ORDER BY id = <shown>, random()`).

**One D1 call.** `recordsForTonight()` is one statement for the list (window functions for the random order and the
total, 60 rows at most) or the pick (`LIMIT 1`); the whole page adds the form's choices — tags and decades of the
records here — as a second statement in the same `batch()`, and the htmx answer, which has no form, leaves it out.
The page is 3 calls and its htmx answer 2, whatever the filters or the catalogue's size (a test holds both with 400
more records and 600 plays).

**Shared with `/play`, not forked.** `routes/play.tsx` now exports the list (`TonightList`) and the pick card with its
"again" form (`TonightPick`); each page supplies its own line of facts, its filter form and its status sentence. The
game picker's markup is unchanged and its spec passes untouched. The two pages use the same ids (`#play-results`,
`#play-status`, `#play-again`) and CSS — they are never on one page — so the design system gains nothing new.

**Where it is linked:** a shelf's header whenever the page shows a record or is filtered to them ("Spin tonight",
beside "Play tonight"), and the Overview ("Listening", once a record is in the collection) — both from data those
pages already load, so neither adds a D1 call. Not the sidebar, as #60.

**In the app only.** Behind `requireAuth`; no share page, feed, gift list or connection links to it or receives
anything from it. It shows title, artist, held formats, year and last play — what a shelf listing already shows — so,
like a shelf listing, it carries no Discogs credit (`discogsLink()` credits the pressing details on a record's page, #63).

**Chosen without asking, overrulable:** one filter value each (one format, one tag, one decade); the months offered
(1, 3, 6, 12, 24; any 1–99 from the URL); 300 tags at most in the list; `vinyl` only, not the `music` type (it takes
no plays); the Overview link, which the brief did not ask for but the game picker has. (The pick's button was first
worded "Not this one"; it now says "Pick another", as the game picker's does — the two pages share the component.)

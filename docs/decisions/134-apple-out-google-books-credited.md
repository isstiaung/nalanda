# §16 #134 — Apple's artwork is never asked for or kept; a book's details carry a credit and a link to Google Books and Open Library, and Google's logo sits beside the Add page's book results

**Decided:** 2026-12-24 (the owner, after an audit of every source's terms). Cited as `ARCH.md §16 #134`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

An audit of copyright and attribution read the terms of every source Nalanda asks. BoardGameGeek (#44) and
Discogs (#63, #67) were already credited as their terms ask. Three were not looked at before: Apple, Google
Books and Open Library.

## Apple: out

The backfill's exact pass ended with the iTunes Search API, as a last source of a book's cover by ISBN (#9).
Apple's terms for that API allow its promotional content, artwork included, only *"to promote store
content"*, placed *"proximate to"* a store badge that links to the store. A catalogue's cover is stored in
R2, shown with no badge, on share pages and to connections. That is the same shape of problem as Discogs'
images (#67), and it gets the same answer:

- `src/metadata/itunes.ts` is deleted. Nothing in Nalanda asks Apple for anything.
- `fetchCover()` refuses `apple.com` and `mzstatic.com` on every path (`isAppleUrl()`), redirects included,
  as it refuses Discogs'. A cover URL typed in from one is refused with the reason.
- Covers stored before this stay. Nalanda never recorded which source a cover came from, so the ones Apple
  supplied cannot be told from the rest. Apple was asked last, after Open Library and Google Books, so they
  are few.

## Google Books: kept, and credited

Google Books' [branding guidelines](https://developers.google.com/books/branding) (read 2026-12-24) say:
*"Whenever you display such information, you must include attribution to Google and link prominently to
Google Books features"*; *"the 'powered by Google' logo must appear adjacent to these results"*; *"Every
book result displayed in your application must have a prominent link to either (1) a page on your site
featuring Google Preview capabilities, or (2) the Google Books page for that book"*; and *"The Google logo
may never appear next to or on the same page with the logos of competing web or other search services."*

- **Beside the Add page's book results**, when Google Books answered for one: Google's own logo
  (`public/google/poweredby.png`, unmodified, on white in either theme), linked to Google Books, and on each
  such result a link to its page there. Those results are books only, so no other provider's logo shares
  the page.
- **On a book's page, a shared book's page, a connection's book and a share's footer**: a line in words,
  "Book details: Open Library · Google Books", each name a link. Words, not the logo, because a share page
  may also carry BoardGameGeek's.
- **The link** is the volume's own page when the book's details hold `google_books_id`, which the Google
  Books mapper writes with its data from now on. Without one, a signed-in page links the book by its ISBN
  and a share page links a Google Books search for its title: a share page publishes no ISBN (§9) and this
  adds none. The id itself is catalogue data, public like `bgg_id` and `discogs_id`.
- **Which books are credited:** a book with a volume id, a description or a cover. Books added before this
  recorded nothing of where their details came from, so the rule credits more than is owed rather than
  less. A book typed in by hand with a description is credited too; that is the cost of having no record.
- The backfill does not write the id: it fills blanks from several sources in turn and the rule above
  already credits what it fills.

**What this does not settle.** Google's API Terms of Service (5.e) say content from its APIs may not be kept
in permanent copies beyond what a response's cache header allows. Nalanda stores a book's description and
cover for good, as any catalogue must. The owner chose to keep Google Books and credit it, knowing this;
the alternative was to stop asking it, which costs most descriptions and many covers. `THIRD-PARTY.md` says
so plainly, so that someone running a fork can choose differently: leaving `GOOGLE_BOOKS_KEY` unset does not
turn Google Books off, removing it from `src/metadata/index.ts` does.

## Open Library: a courtesy link

Open Library asserts no rights over its data and requires no credit; its API page says *"a courtesy link
back to Open Library is appreciated"*. It gets one, in the same line as Google's, to the book by ISBN on
signed-in pages and to its front page elsewhere. It also asks that heavy users identify themselves with a
contact address in the User-Agent; Nalanda's names the project and no person, and that is left as it is.

## Held by tests

`test/book-credit.spec.ts` (where the credit shows and doesn't, what its links are built from, that a share
page gains no ISBN, that no Apple image is fetched or accepted) and `test/notices.spec.ts` (every host
`src/metadata/` names is listed in `THIRD-PARTY.md`, and none of them is Apple's).

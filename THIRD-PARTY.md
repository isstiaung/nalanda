# Third-party software

Nalanda is MIT-licensed (see [LICENSE](LICENSE)). It depends on the following, all under
licenses compatible with it. No package is vendored into git — `npm install` fetches the
packages, and `scripts/vendor.mjs` copies the browser-facing ones into `public/vendor/`
along with their license texts. The third-party files in git are two providers' logos,
BoardGameGeek's and Google's, below: they come from no package.

## Served to browsers

These ship to every visitor of a deployed instance, so their license notices are copied
into `public/vendor/` next to the assets themselves.

| Asset | Package | License | Notice lands at |
|---|---|---|---|
| htmx | [`htmx.org`](https://htmx.org) | 0BSD | `public/vendor/htmx.LICENSE.txt` |
| ZXing barcode decoder (JS + WASM) | [`zxing-wasm`](https://github.com/Sec-ant/zxing-wasm) | MIT | `public/vendor/zxing/LICENSE.txt` |
| QR Code Generator for JavaScript | [`qrcode-generator`](https://github.com/kazuhikoarase/qrcode-generator) | MIT | the header of `public/vendor/qrcode.js` (the package ships no separate file) |
| Eczar (display face, Latin and Devanagari subsets) | [`@fontsource/eczar`](https://fonts.google.com/specimen/Eczar) | SIL OFL 1.1 | `public/vendor/fonts/eczar.LICENSE.txt` |
| Tiro Tamil (display face for Tamil titles, Tamil subset) | [`@fontsource/tiro-tamil`](https://fonts.google.com/specimen/Tiro+Tamil) | SIL OFL 1.1 | `public/vendor/fonts/tiro-tamil.LICENSE.txt` |

Eczar is by the [Eczar Project Authors](https://github.com/rosettatype/eczar), copyright
2014. The OFL requires that the font be distributed with its license and that any derived
font not use the reserved name — Nalanda ships the woff2 files unmodified.

Tiro Tamil is by the [Indigo Project Authors](https://github.com/TiroTypeworks/Indigo) (Tiro
Typeworks), copyright 2020, under the same licence and the same terms: Nalanda ships its Tamil
subset's woff2 unmodified, beside the licence, and only for the Tamil range (ARCH.md §16 #93).

### BoardGameGeek's "Powered by BGG" logo

`public/bgg/powered-by-bgg-rgb.svg` (light theme) and `public/bgg/powered-by-bgg-reversed-rgb.svg`
(dark theme) are BoardGameGeek's own files, committed unmodified from the logo folder its API terms
link to: <https://drive.google.com/drive/folders/1k3VgEIpNEY59iTVnpTibt31JcO0rEaSw> (Color → SVG,
fetched 2026-09-29).

They are **not** under Nalanda's MIT license. The logo is a BoardGameGeek, LLC trademark
(<https://boardgamegeek.com/terms>, "Respect our Trademarks"), shown because the
[XML API Terms of Use](https://boardgamegeek.com/wiki/page/XML_API_Terms_of_Use) require it:
*"We require that you include the 'Powered by BGG' logo (linked back to BoardGameGeek) in
public-facing uses of the our XML API"*, displayed *"at a size such that the text is easily
legible."* Where Nalanda shows it: ARCH.md §16 #44. A fork that drops BoardGameGeek may delete
the folder; one that keeps BoardGameGeek keeps the logo.

### Google's "powered by Google" logo

`public/google/poweredby.png` is Google's own file, committed unmodified from
<https://books.google.com/googlebooks/images/poweredby.png>, the image Google Books'
[branding guidelines](https://developers.google.com/books/branding) give (fetched 2026-12-24).

It is **not** under Nalanda's MIT license. Google and the Google logo are trademarks of Google LLC,
shown because those guidelines require it: *"When rendering one or more book results from the
Google Books API Family, the 'powered by Google' logo must appear adjacent to these results."*
Where Nalanda shows it: ARCH.md §16 #134. A fork that drops Google Books may delete the folder;
one that keeps Google Books keeps the logo.

## Bundled into the Worker

| Package | License | Used for |
|---|---|---|
| [`hono`](https://hono.dev) | MIT | HTTP routing and server-rendered JSX |
| [`drizzle-orm`](https://orm.drizzle.team) | Apache-2.0 | D1 schema and queries |
| [`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser) | MIT | BoardGameGeek's XML API (Workers has no `DOMParser`) |

`fast-xml-parser` brings seven small packages of its own into the bundle, all MIT: `@nodable/entities`, `anynum`,
`fast-xml-builder`, `is-unsafe`, `path-expression-matcher`, `strnum` and `xml-naming`. A test holds this list to the lockfile
(`test/notices.spec.ts`): a package that reaches the Worker is named here, with a licence this file already accepts.

## Build and test only

`wrangler`, `drizzle-kit`, `vitest`, `@cloudflare/vitest-plugin`,
`@cloudflare/workers-types`, and `typescript` — all MIT or Apache-2.0, none shipped.

The accessibility audit (ARCH.md §18) adds these, also never shipped:

| Package | License | Used for |
|---|---|---|
| [`eslint`](https://eslint.org) | MIT | `npm run lint` |
| [`eslint-plugin-jsx-a11y`](https://github.com/jsx-eslint/eslint-plugin-jsx-a11y) | MIT | the accessibility rules `npm run lint` runs |
| [`@babel/core`](https://babeljs.io), [`@babel/eslint-parser`](https://babeljs.io) | MIT | parsing TSX for ESLint |
| [`axe-core`](https://github.com/dequelabs/axe-core) | MPL-2.0 | `npm run a11y`'s checks, injected into the audit's browser |
| [`playwright`](https://playwright.dev) | Apache-2.0 | `npm run a11y`'s browser automation |

axe-core's MPL-2.0 is a file-level copyleft that applies to distributing axe-core's own files,
modified or not. Nalanda doesn't distribute them — they stay in `node_modules` and run only in
the audit's browser — and nothing here modifies them. The Chromium that
`npx playwright install chromium` downloads for the audit is an open-source Chromium build under
its own licenses, fetched to your machine or the CI runner, never into the repo or a deployment.

## Data sources

Metadata and cover art are fetched at runtime from Open Library, Google Books,
BoardGameGeek, Discogs, and — for records' covers — MusicBrainz and its Cover Art Archive (a
joint project with the Internet Archive; keyless, asked with Nalanda's User-Agent and at most one
request a second, as MusicBrainz asks). Each has its own terms of use, and none of them are affiliated
with this project — if you run an instance, you are the API consumer and those terms are
between you and them. BoardGameGeek's, for example, require an approved application (its
token is your `BGG_TOKEN`) and the logo above.

### Discogs

This application uses Discogs’ API but is not affiliated with, sponsored or endorsed by Discogs. ‘Discogs’ is a trademark of Zink Media, LLC.

That notice is word for word what Discogs'
[API Terms of Use](https://support.discogs.com/hc/en-us/articles/360009334593-API-Terms-of-Use)
("Last Updated: May 27th, 2025") ask for, *"prominently on Your application and any other
public-facing use of Our API and the Content that You create"*; it *"may be included in Your
terms and conditions or usage documentation"*, which this file and the README are. The same
terms say: *"You must display the following notice directly next to any data You use from the
Discogs API: “Data provided by Discogs.” The notice must include a hyperlink to the discogs.com
page that includes the data. The link back must not use any mechanism that prevents passing
along search engine ranking credit to that page, such as 'nofollow'."*

So a record whose pressing came from Discogs says **Data provided by Discogs.** right below
it, linked to the release's page on discogs.com, with the notice under it: on the record's page,
on a share page showing it, on a connected household's copy, and beside each Discogs result on
the Add page. Where and why: ARCH.md §16 #63. Nalanda ships no Discogs file or logo; the terms
ask for none, and Discogs' [Application Name and Description
Policy](https://support.discogs.com/hc/en-us/articles/360009207054-Application-Name-and-Description-Policy)
limits how its mark may be used. A fork that drops Discogs drops the credit with it.

The terms split Discogs' data into CC0 Data — release titles, formats, track listings,
barcodes, labels — and **Restricted Data**, which includes *"'Marketplace Data' such as …
pricing"*. They also forbid showing their data more than six hours older than Discogs' own,
which is why Nalanda fetches and stores no marketplace prices (ARCH.md §16 #61).

Release images are Restricted Data too, licensed *"limited, personal, non-sublicensable"* and
not to be transferred to any third party. A stored cover is served on share pages and to
connected households, so Nalanda never stores a Discogs image: a record's cover comes from the
Cover Art Archive, or the record has none (ARCH.md §16 #67). The Add page still shows a Discogs
result's image while you choose, loaded by your browser straight from Discogs and never kept.

### Google Books

Google Books' [branding guidelines](https://developers.google.com/books/branding) say: *"Whenever
you display such information, you must include attribution to Google and link prominently to Google
Books features"*, and *"Every book result displayed in your application must have a prominent link
to either (1) a page on your site featuring Google Preview capabilities, or (2) the Google Books
page for that book."* So a book's page, a shared book's page and a share's footer say **Book
details: Open Library · Google Books**, linked to the book on Google Books, and the Add page shows
Google's logo beside the results Google Books answered for, each with its own link. Words rather
than the logo on those other pages, because the guidelines keep Google's logo off any page that
carries another search service's. Where and why: ARCH.md §16 #134.

**One thing the credit does not settle.** Google's
[APIs Terms of Service](https://developers.google.com/terms) (section 5.e) say content obtained
through its APIs may not be kept in permanent copies beyond what a response's cache header allows.
Nalanda stores a book's description and cover in your database and bucket for as long as the book
is there. If you run an instance, that use is yours to weigh. To run without Google Books, take it
out of `src/metadata/index.ts`; leaving `GOOGLE_BOOKS_KEY` unset only lowers the quota.

### Open Library

Open Library asserts no rights over its data and requires no credit; its
[API page](https://openlibrary.org/developers/api) says *"a courtesy link back to Open Library is
appreciated"*, and the line above gives one. It also asks that covers not be crawled in bulk
(its limit is 100 cover requests by ISBN in five minutes from one address), which is why the
backfill runs a few books at a time.

### Apple

Nalanda asks Apple for nothing. It once asked the iTunes Search API for book covers, as a last
resort; Apple licenses that artwork only *"to promote store content"*, beside a badge linking to
its store, which a catalogue's stored cover is not. So the lookup is gone and no image is fetched
from an Apple address, whoever asks (ARCH.md §16 #134).

### Where requests go

Every outside address the lookup code names, each under its owner's terms: `openlibrary.org` and
`covers.openlibrary.org` (Open Library), `archive.org` (the Internet Archive, where Open Library's
and the Cover Art Archive's images live), `www.googleapis.com`, `books.google.com` and
`books.googleusercontent.com` (Google Books), `boardgamegeek.com` and `cf.geekdo-images.com`
(BoardGameGeek), `api.discogs.com`, `i.discogs.com` and `st.discogs.com` (Discogs; the last two
only as previews in your browser), `musicbrainz.org` and `coverartarchive.org` (MusicBrainz and its
Cover Art Archive). `test/notices.spec.ts` holds this list to the code.

# §16 #135 — Search engines find the demo, by its front page alone, and never a household's library: every answer the Worker gives says noindex

**Decided:** 2026-12-26 (the owner, answering "should it be found by search engines?" for each thing he has deployed). Cited as `ARCH.md §16 #135`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Two public things are built from this repository: a household's library, and the read-only demo (#89). The
owner's answers were different for each.

## A library: never

A library is a household's catalogue. Share pages have carried `noindex` since §9, as a meta tag and, with
their feeds, as a header. What was left open:

- **The sign-in page said nothing.** So did a one-time link's page, a 404 and a cover.
- **`public/robots.txt` (`Disallow: /`) is not always the file a crawler reads.** A host's Cloudflare zone
  can put its own managed block in front of it. This repository's own library gets one that opens with
  `User-agent: *` / `Allow: /`, so the live file allows and disallows everything at once, and a crawler that
  takes the least restrictive rule is let in.

So the Worker now sends `X-Robots-Tag: noindex` on **every** answer, from the one middleware in `src/index.ts`
that sets the Content-Security-Policy: pages, partials, redirects, 404s, covers, fonts, feeds. A header, not
a tag in the layout, for two reasons: it covers answers that have no `<head>`, and the demo is built from
the app's rendered pages, whose front page must stay listable. Share pages keep their own tag and header.

A crawler let in by the zone's block reads the noindex, which is what keeps a page out of an index; a
`Disallow` alone only stops the reading, and a page linked from elsewhere can still be listed by its
address. So the two together are right, and the contradiction in the live file does no harm. Static files
(the stylesheet, icons, the service worker) are served before the Worker and carry no header; none is a page.

There is no switch. A household that wants a shelf found by search engines is asking for something this
project has decided against (§9: links are for the people you send them to).

## The demo: yes, by its front page

The owner chose to have the demo found, against the recommendation to keep it out. Until now nothing told a
search engine anything about it, and its front page was titled "Log in · Nalanda".

Only the front page is a page a visitor can land on. Every other page sends a browser that hasn't "signed
in" back to it (`demo.js`), and they are hundreds of pages of made-up books. So, in the build
(`scripts/demo-static.mjs`, `scripts/demo-build.mjs`):

- **The front page** gets the demo's own title and description (`DEMO_TITLE`, `DEMO_DESCRIPTION`), the same
  two as Open Graph tags, and a canonical address when the build knows its origin (`listed()`).
- **Its link preview has a picture** (amended 2026-12-27): `docs/social-card.png`, a 1280×640 card in the app's own
  look over a screenshot of seeded data, copied into the demo as `og.png` and named by `og:image` with its size and alt
  text. The same file is the repository's social preview on GitHub, which is uploaded by hand: GitHub has no API for it.
- **Every other page** gets `<meta name="robots" content="noindex">` (`unlisted()`), as does `404.html`.
- **`robots.txt`** allows everything and names the sitemap. It allows, because a noindex is read only by a
  crawler that is let in. Written only when the site is at its host's root: a robots.txt under
  `/<repo>/` is never read.
- **`sitemap.xml`** holds one address, the front page. Written only when the build knows the origin.

Adding the demo to Google Search Console is the owner's step, by hand
([runbooks/demo.md](../../runbooks/demo.md#search-engines)). The demo is still not an installable app and
keeps nothing (#89); that was asked at the same time and stays as it is.

## Held by tests

`test/search-engines.spec.ts`: the header on a sign-in page, a redirect, a share page and its feed, a 404, a
signed-in page; the shipped robots.txt. `test/demo-static.spec.ts`: the front page's title, description and
address; noindex on every other page, once; the robots.txt and the one-address sitemap.

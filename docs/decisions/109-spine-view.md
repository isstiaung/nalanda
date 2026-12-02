# §16 #109 — The spine view: a shelf's page as a row of spines, shaped by the server, coloured in the browser

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #109`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A shelf could be a table or a grid of covers. A third display, `?view=spines`, draws the same page of sixty as
books standing on a shelf. It is a display and nothing more: the same query, the same filters, sort, saved views
and pages, the same two D1 calls after the list as the covers view (a test holds it to the covers' count).

**In the app only.** The view is the signed-in shelf page's. A share page takes no `view` parameter and draws no
spine; nothing new is served to anyone outside.

**The markup is a list of links.** `SpineShelf` (src/views/spines.tsx) renders a `<ul>` whose every item is one
`<a>` to its item: the title is its text, and a visually hidden run after it says who made it and everything a
listing's pills say — reading status, Re-reading, Lent, Not owned, Wanted, Borrowed. Each of those is also a small
mark standing on top of the spine, in the room every row keeps above its tallest book (◐ ● × ↻ ↗ ○ ♡ ↙, hidden from
assistive technology, explained in a legend under the shelf that lists only the marks on the page), and a not-owned
spine has a dashed edge: never colour alone. The marks were first set at the spine's foot, where each cost the title
a letter or two — on a phone "Ledger volume 70" read "Ledger volume …" — so they moved off the spine: its whole
length is the title's. A title still too long is cut with an ellipsis; the link's name carries all of it. Tab
order is reading order; focus draws a two-colour ring that shows against any spine. There is no checkbox on a
spine, so bulk edit stays with the table and the covers.

**The shape is the item's own data** (src/lib/spines.ts), as classes — never an inline style, never changed by
script, so nothing moves after the first paint. A book's width comes from its pages in seven steps, 24px (the
least a target may be, WCAG 2.5.8) to 60px, with a middling width when the pages are unknown; `length` is read as
pages for a book only. A record is a thin sleeve as tall as the shelf; a game is a wide box with its title across.
One of five heights, chosen by hashing the id, keeps a row from reading as a bar chart; the height says nothing.

**The colour is the cover's, sampled in the browser.** The Worker has 10 ms and does no image work, so
`public/spines.js` does it: each cover (same-origin `/covers/<key>`) is drawn at 24 × 24 onto a canvas, the
commonest colour wins, and the title's ink is whichever of lampblack or palm-leaf reads better on it by WCAG's
contrast formula — a colour on which neither reaches 4.5:1 (a mid grey) is moved until one does. The sampled
colour is kept in `localStorage` as `nalanda:spine:<cover key>`: the key is a random UUID, the value six hex
digits, nothing about anyone. Before the script runs, without it, with no cover, or where a canvas can't be read,
the spine wears one of six tones chosen by the same hash: four pairs of existing tokens (indigo, lampblack, two
palm-leaf shades) and two bookcloth colours that are the spines' own tokens and mean nothing elsewhere — madder
brown (`--spine-madder`) and moss green (`--spine-moss`). Never vermilion, which is circulation and danger, nor
turmeric gold, which is ratings: a red spine beside a Lent mark would read as a warning. Each pair is at 4.5:1 or
better in both themes, which a test works out from app.css. A sampled cover may of course be any colour. Forced colours replace all of
it with the system's link colours and an outline.

**The service worker** lists `spines.js` in `STATIC` (`VERSION` 4), as every static script it may need; it still
keeps no page and no cover.

**Not done:** the view is not remembered per shelf or per device (the URL carries it, as it carries `view=grid`),
and a saved view stores no display.

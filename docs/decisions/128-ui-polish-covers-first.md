# §16 #128 — Covers first: glyphs and title pages for emoji, checkboxes and controls that wait to be wanted, a cover that travels to its page

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #128`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

An audit of every main page (both themes, desktop and phone) found the ledger (#16) holding up, and a few places
working against it. **The owner asked** for the audit and for polish.

**What was decided:**
- **No emoji.** Each platform draws its own, in its own colours, on a page of one ink. A media type is `MediaGlyph`: a
  line glyph app.css paints through a mask in the text's colour, one drawing for both themes. A cover `<img>` carries
  its media type in `data-fallback`, and `public/covers.js` makes the same glyph for one that fails to load.
- **A missing cover is a title page** (`CoverFallback`): the glyph over the title, set in the display face inside a
  ruled frame, wherever the box is 90px wide or more (a container query); a thumbnail keeps the glyph alone.
- **A cover's checkbox waits.** With a mouse it appears when the pointer or the keyboard reaches the card, or when any
  is ticked; it fades and is never removed, so Tab always finds it. A touch screen gets a **Select** button instead.
  The table keeps its column of checkboxes. Without script on a touch screen they all show, as before.
- **Save view shows only when a filter or a sort is on.** On the plain shelf it saved nothing, and cost a phone a row.
- **One primary action for a book never started:** Start reading. The page field comes after it, its button
  secondary, and so is Want to read everywhere.
- **The cover travels.** Pressing a cover carries it to the item page (a cross-document view transition, 240 ms). Any
  other navigation is skipped and stays instant: pages change too often to animate. Nothing moves for anyone who asked
  for reduced motion, and a browser without the feature just opens the page.

**What it rules out:** an icon font or icon package (§17); page transitions on ordinary navigation; hover as the only
way to reach anything.

# §16 #132 — The Overview leads with what you are reading, and a list keeps its pills for the exceptions

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #132`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The audit behind #128 left the larger layout changes to **the owner**, who chose these two first. The Overview opened with
sections about what wasn't there (no goal, a game to pick, a record to pick) above the shelves, and never showed the book
in your hand. In a shelf's table nearly every row carried the same two indigo pills, so none of them stood out.

**What was decided:**
- **Your own open reads come first**, the three last touched, as Now's cards (`ReadingCard`): a page recorded there comes
  back to the Overview (`back=home`); a refusal is said on Now, which has the words for it. Only the viewer's own: who
  else reads what is Now's (#104). Then the goal, if one is set, then the shelves.
- **Read next** (#46) follows the shelves while you have a book open, and leads when you have none.
- **What isn't there takes a line, low down:** tonight's two pickers, and that no goal is set.
- **No D1 call more:** the reads come in the goal's call, now a batch (`overviewReading()`).
- **In a list, the usual answers are plain words** (`.item-table` in app.css): not started, completed, owned. In progress,
  re-reading, dropped, lent, not owned, wanted, borrowed and a count of copies keep a pill. Nothing is hidden, so no
  column is ever blank for a reason to guess at, and Owned is still the button it was. An item's own page keeps its
  pills: there they are not repeated.

**What it rules out:** a dashboard each member arranges; leaving a status out of the table.

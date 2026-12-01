# §16 #19 — Share pages are burst-shielded by a per-isolate memory cache

**Decided:** 2026-07-18 (reading log (Goodreads redundancy, phase 1)). Cited as `ARCH.md §16 #19`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

(TTL 1 h,
raised from the initial 60 s by owner's call — public pages change rarely).
They are the many-readers surface and D1's read quota is shared with the
authenticated app — a hot link must not degrade the household's own use.
Mechanism chosen over (a) edge Cache API / `s-maxage` — a **no-op on
workers.dev domains** (no zone; becomes a worthwhile second layer if a custom
domain lands) — and over (b) materializing view JSON to R2 — write
amplification (every edit fans out to every affected view × page), unbounded
staleness on any missed invalidation hook, and a second data store violating
the D1-as-only-source invariant. **Writes invalidate, coarsely**: any
successful mutation clears the handling isolate's cache (index.ts →
`clearSharePageCache()`), so the household's own edits go public immediately;
untouched isolates converge within the TTL or on eviction. Accepted cost of
the long TTL: a rotated/removed link can keep serving from an untouched
isolate for **up to an hour**. `x-cache: hit|miss` header aids debugging;
hit/miss/bust regression-tested in test/items.spec.ts.

**Amended 2026-12-02 (security review).** The shield had four ways round it, each open to anyone holding one link —
or to nobody in particular — and each a fresh D1 render per request (a listing's count reads every row of its view):
- **Only a signed-in session's mutation clears the cache.** A bare `POST /auth/logout`, or a failed login, used to
  empty it. No public POST changes what a share page shows (the list, with the reason for each, is the comment in
  `src/index.ts`); one that ever does must clear there too.
- **A page number is normalised before it keys** (not digits, zero, negative, a leading zero → the first page), and
  the isolate remembers each listing's page count from its last render (`pageCounts`, bounded and aged like the
  cache, emptied with it): a page past the last is redirected to the last page without asking D1. A listing costs
  one render per real page, and at most one more to learn the count.
- **An item id is `^[1-9]\d{0,14}$`.** Any other spelling (`01`, `1.0`, `1e0`, `0x1`) takes the route's constant-work
  miss and its 404, which is never cached. The key is the path as the router decoded it, so a percent-escaped
  spelling of a token or an id is the same entry.
- **HEAD is served from the cache**, and what a HEAD renders on a miss is kept.

Tested in test/share-cache.spec.ts.

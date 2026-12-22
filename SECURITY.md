# Security policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on this
repository. That opens a private advisory only the maintainers can see. Please don't open a
public issue for a suspected vulnerability.

Include what you'd need yourself: the route or function, what an attacker gets, and the
smallest reproduction you have. A failing test against `main` is the fastest possible
report.

This is a household project maintained by one person in spare time — expect a reply in days,
not hours. There is no bounty.

## What's supported

`main`, and nothing else. There are no releases or version branches; self-hosters track
`main` and redeploy. Fixes land there and each operator deploys on their own schedule.

## The security model

Knowing what the design already promises makes it clearer what counts as a break.

**Authentication.** Passwords are PBKDF2-HMAC-SHA256, 100,000 iterations (workerd's ceiling)
over a 16-byte random salt, compared in constant time. Sessions are stateless: a
`userId + sessionKey + expiry` payload signed with HMAC-SHA256 under `SESSION_SECRET`, carried
in a `SameSite=Lax` cookie with a 30-day TTL, marked `Secure` over https. Every request
re-reads the user row and requires its `session_key` to match the cookie's: user ids are
reused (SQLite gives a new row max(id)+1), keys are 128 random bits and never are, so a
removed account's cookie never signs in whoever is later given its id (ARCH.md §16 #56).
Anything that trusts a user
id *across time* — a cookie, a stamp, a cached decision — without also binding the key is a
vulnerability. Login is throttled to 10 failed attempts in 10 minutes per IP *and* per
account (the username as typed, so guesses spread over many addresses still add up): the
attempt is counted in the statement that checks the count, before the password is verified,
so a burst of parallel guesses stops at ten too; past the limit the answer is 429, the right
password included, until the failures age out. A login that succeeds takes its row back. The
per-account count is a trade: anyone who knows a username can keep that account from signing in
anew with ten wrong guesses every ten minutes. Usernames are never published, and sessions already
signed in are untouched, so what it blocks is a new device, or a sign-in after "Sign out other
devices" or a password change; the way out is to wait the window out from a quiet moment, or to
clear the account's rows (`runbooks/accounts-and-access.md`). An
unknown username is checked against a fixed hash (`DUMMY_HASH`), so it costs what a wrong
password does and the response time says nothing about which usernames exist. The
current-password check under Account counts against the same limits, so a stolen session
cookie can't be turned into the password by guessing.

**Passkeys** (ARCH.md §16 #131) sign in beside the password. Adding one takes the password, under the same throttle; the
database holds public keys only. An answer must name this instance's own address, come from an unlocked device, and match
a challenge signed for that one use within five minutes, and it works once. Whatever ends every session (a new password,
a reset, "Sign out other devices") ends every passkey.

An IPv6 address counts by its /64, since one line has that many addresses to itself; an IPv4
address by itself. And the instance as a whole takes **thirty failures in ten minutes**, from
whatever addresses under whatever names, before every new attempt is answered 429 unchecked
(ARCH.md §16 #121). That is a second trade, larger than the first, and made on purpose: anyone
at all can keep everyone from signing in *anew* for as long as they keep sending a request every
twenty seconds. Without it the same person, with addresses and made-up usernames to spare, could
grow the table of attempts until the day's free database reads were spent and the whole library,
share pages included, stopped answering. Not held by that ceiling: sessions already signed in;
the current-password check under Account; an admin's recovery code, when it is right; one-time
links, `npm run reset-admin`'s among them. Held by it, with password login: device pairing and
`/setup`. Every statement on the table reads a range of one index, so a check costs the same
few rows however many attempts came before.

**KOReader's progress sync** (ARCH.md §16 #116) is a second token type, under `/kosync`, that can
write one thing: a page on its member's own open read of a book they linked. Each request carries a
generated sync username and the MD5 of a generated 99-bit password (`x-auth-user`, `x-auth-key`, as
KOReader sends them); Nalanda keeps the SHA-256 of that MD5 — one fast hash, since the secret is random,
not a person's — bound to the account's id and key, revocable per device and removed with the member.
Registration through the protocol is refused. A failed PUT is counted, before it is answered, in a table
of its own (`kosync_attempts`): five per sync username and twenty per address (an IPv6 /64) in an hour,
thirty across the instance, then 429 — never in `login_attempts`, so it touches neither login's ceiling
nor a member's account. A failed GET is answered 401 and counted nowhere (a GET never writes, below);
guesses sent that way are bounded by the key's 99 bits, not the five. A wrong key and an unknown name
are answered alike, and the key is hashed whatever the name. Bodies are read to 4 KB at most.

**CSRF.** `SameSite=Lax` cookies plus an Origin-check middleware on every mutation. All
mutations are POSTs; a state-changing GET would itself be a bug — and since ARCH.md §16 #120 a
test finds one: `test/get-never-writes.spec.ts` asks every GET route the app registers (read
off its own route table, so a new route is included), signed out, as a member, as an admin,
with an API token and as a signed peer, and fails on any `INSERT`, `UPDATE`, `DELETE` or
`REPLACE` the request or its deferred work sends to the database. HEAD and OPTIONS are held to
the same. What a page used to do as it was opened — mark notifications or the feed seen, purge
the trash, pull connections' news, claim an approved device pairing — is a POST the page (or
its button, without JavaScript) sends, and passes the Origin check like any other.

The Origin check skips one prefix, by path: **`/kosync` and what is under it** (§16 #116). A KOReader
device is no browser; its username and key are what protect it, and nothing there reads a cookie. A
browser gains nothing from the exemption: a cross-site form can only POST, and the one POST there is
registration, always refused; a PUT, or a request carrying `x-auth-*`, needs a CORS preflight that the
prefix answers 404 without CORS headers. `test/kosync.spec.ts` posts cross-site with an admin's cookie to
every kosync path and finds nothing written.

One write is exempt, by name, and it is the only one: **a device session's slide**. The session
middleware records that a signed-in device was used, at most once a day, on whatever request
comes first that day, GET included (ARCH.md §16 #98) — otherwise a session that only ever reads
would expire under its reader. It moves one timestamp on the asker's own session row; no other
account can trigger it, and it changes nothing anyone sees but "last used" on that member's own
Account page. Any other write on a GET, HEAD or OPTIONS is a vulnerability report worth
filing.

**Content-Security-Policy.** Every page is served with (ARCH.md §16 #118):

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self';
connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none';
frame-ancestors 'none'
```

No inline script, style or event handler exists in the app, so none is allowed: no `'unsafe-inline'`,
no `'unsafe-eval'`, no nonce. Escaping is still the first barrier against a string someone typed or
another household sent; the policy is the second, and it also stops a page sending anything to
another origin by script or by form. A route may add only two things, by name, to its own page:
`'wasm-unsafe-eval'` on the pages with the barcode scanner (WebAssembly only — `eval` stays refused),
and named image origins — the metadata providers' cover hosts on the pages that show search results,
a connected household's own origin on the pages that show its covers. Everything that isn't a page
(JSON, CSV, feeds, redirects) is `default-src 'none'`; covers and fonts are served sandboxed. Pages
also send `X-Frame-Options: DENY`, `nosniff`, HSTS, same-origin opener and resource policies, and a
`Permissions-Policy` that leaves the camera and clipboard to this origin and switches the rest off.
A way to run script on a page, to get an inline handler or style past `test/no-inline.spec.ts`, or to
widen a page's policy from outside its route is a vulnerability.

**Share links.** Tokens are 128-bit random, one per published view. Two mechanisms keep them
honest, and defeating either is a vulnerability:

- `toPublicItem()` in `src/lib/share.ts` is a **field whitelist**. Private notes, loans and
  borrowers, the `copies` count, `added_by`, and usernames must never reach a share page.
  (`inCollection`, the derived `copies > 0` boolean, is whitelisted deliberately.)
- `itemMatchesShare()` scopes a token to the filters captured when the view was published,
  so a "reviews only" link can't be walked into the rest of the shelf by guessing item ids.

**Cover art.** `/covers/:key` is public without authentication, by design. Its safety rests
entirely on keys being `crypto.randomUUID()` values that are never derived from item data
and never enumerable. Anything that makes cover keys guessable, listable, or derivable is a
vulnerability even though the route is "already public".

What is stored there is only ever a raster image, by its own bytes: an upload and a cover fetched
from a URL are both typed by their magic numbers (`sniffImageType()`), never by what a browser or a
host declared. A cover URL — any member can type one — is fetched only from a public host by name:
`fetchCover()` refuses an address by number in any spelling, `localhost` and a name with no dot,
follows redirects by hand under the same rule at every hop, and never fetches from Discogs. (An
instance served at a loopback address — `wrangler dev` — may fetch from loopback, and nothing
deployed is one.) A way to make the Worker fetch from a host that rule refuses, or to have
`/covers/` serve bytes that are not a raster image, is a vulnerability.

**Lengths and bodies** (ARCH.md §16 #123). Every free-text field a member can type or a file can carry has a length
limit, counted in characters, from one module (`src/lib/limits.ts`; the decision's table lists every one): a title
500, a description, notes or a review 10,000, a tag 100. A form refuses a value over its limit, an import leaves the
row out and says so, and the function that writes checks again — nothing is cut, and nothing over a limit is stored.
Values stored before the limits existed are left as they are and still render. And every POST's body is read by the
app up to a ceiling, counted as the bytes arrive rather than by what `Content-Length` claims: 16 KB for the forms
anyone can post (login, setup, pairing, a one-time link, recovery), answered 413 before any database call or
password hash; 1 MB for a signed-in form; 8 MB for an upload or an import's JSON batch. A signed-out request to a
signed-in route has no body read at all. A way to store a value over its limit, to make a public POST read more
than its ceiling, or to reach PBKDF2 with an oversized body, is a vulnerability.

## Already known, and intended

Please don't file these:

- **Share pages are unauthenticated.** Anyone with the URL sees the page — that is the
  feature. The control is that tokens are unguessable, revocable per view, and `noindex`.
- **Share pages are cached in-isolate for an hour.** After rotating or removing a share, an
  untouched isolate can keep serving the old page for up to 1 hour (ARCH.md §16 #19). It's a
  burst shield with a known, accepted lag.
- **No `database_id` in `wrangler.jsonc`**, and an all-zero `preview_database_id` that only keys
  local dev: this repo names no Cloudflare database, bucket, or account. Deploys take the real id from
  `D1_DATABASE_ID` in the environment or a gitignored `.deploy.env` (`scripts/deploy.mjs`); a household's fork, building in
  Cloudflare, uses its own account's `nalanda` database by name. Even a real D1 id would be
  inert without credentials for the account that owns it — keeping it out is hygiene.
- **Sessions are listed, and slide.** Every sign-in is a server-side row the signed cookie names,
  so Account lists each device and signs any one out, and Log out ends that device's session for
  any copy of its cookie (ARCH.md §16 #98). A session lives 30 days from its last use. Only the
  browser and system are kept from the User-Agent; no address or location.
- **Setting up a new instance** (ARCH.md §16 #101). Until its first admin exists, anyone who reaches
  `/setup` could make one, and a new library's address (`nalanda.<account>.workers.dev`) is easy to guess. So `/setup` asks first
  for the `SESSION_SECRET` that whoever deployed it set: compared in constant time, throttled, and
  never echoed back. The value this repository once published as an example counts as no secret at
  all, and nobody can sign in with it.
- **A fork that syncs trusts this repository** (ARCH.md §16 #101, #102). Pressing Sync fork has
  Cloudflare build whatever the synced commit holds — its build script, its dependencies' install
  scripts, its migrations, then the Worker itself — with the household's Cloudflare token and its
  data. The additive-migrations test runs in this repository's CI and guards against a mistake here;
  it is not a boundary in a fork's build. Read a release's notes before syncing, and give the build
  the narrowest token that deploys (`runbooks/deploy.md`).
- **Signing in from another device** (ARCH.md §16 #99). Either a code shown on a signed-in
  device's Account page (about 40 bits, five minutes, once, ten wrong an address in ten minutes on a
  counter apart from logins), or a QR on the new device that a signed-in phone approves by **typing** the two-digit
  number shown on that device. One wrong answer ends the request, so a link opened blind is approved
  once in ninety. It does not stop someone who sends the link *and* the number. Against that the
  phone's page shows the device that is asking (ARCH.md §16 #122) — its browser and system, roughly
  where it is by Cloudflare's lookup, when it asked, the account it would join — beside the phone's
  own, says in words when the country or the system differs, warns against exactly this, and takes
  a tick, "This is my device, and I started this just now", checked on the server, before any
  number is looked at. That makes the lie visible; it is not a second factor. A location is
  city-level at best and wrong behind a VPN (the page says so), a User-Agent says what it likes,
  and someone in the member's own city on the same kind of device looks the same. Opening either
  link signs nobody in; codes and requests are kept as SHA-256 and die with the account's
  generation.
- **No password reset emails.** Deliberate — there is no email infrastructure. An admin
  makes a one-time link instead (ARCH.md §16 #97): 256 random bits in its path, kept only as a
  SHA-256, bound to the account, good for seven days and once. Making a reset link stops the old
  password and signs the member out everywhere at once. Links aren't throttled — like share links
  and API tokens they can't be guessed — and a dead one answers the same way whatever the reason.
  With Workers Logs on, Cloudflare's request log records a live link's address, as it does a share
  link's; the link dies when used and after its week.
- **An admin's recovery code** (ARCH.md §16 #100) is how an admin with a forgotten password gets
  back in when no other admin can make them a link. It is shown once, at setup, or when made
  again on Account, which asks for the password. It is about 99 bits, kept as a SHA-256, used once,
  and replaced in the batch that uses it. A new password set any other way — changed, reset by
  another admin, a one-time link — deletes it in its batch, so a code made by whoever had the old
  password can't undo the remedy. `/recover` counts under login's throttle, by address and by account,
  and answers a wrong code and an unknown username alike. Failing that, `npm run reset-admin`, run
  with the Cloudflare credentials, makes the admin a one-time reset link.
- **Metadata providers are called server-side over plain `fetch`.** Nalanda sends them
  barcodes and search terms; it sends them nothing about your users.
- **GHSA-67mh-4wv8-2f99 (esbuild dev server).** Dismissed deliberately: it requires
  `esbuild --serve`, which this project never runs — esbuild is only ever a bundler
  library here, and both dev servers go through workerd. Development scope, so it never
  reaches the Worker bundle, and the vulnerable copy is pinned by a deprecated transitive
  dependency that cannot be upgraded (ARCH.md §16 #26).

## If you run an instance

Set a long random `SESSION_SECRET` and don't reuse it anywhere else — it signs every
session cookie, so rotating it logs everyone out (which is also how you revoke a stolen
session). Keep `.dev.vars` out of git; it already is, via `.gitignore`.

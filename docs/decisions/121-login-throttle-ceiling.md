# §16 #121 — The login throttle counts an IPv6 address by its /64, reads one index, and refuses everyone past thirty failures in a window — a lockout anyone can cause, chosen over a table anyone can grow

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #121`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A security review found that the login throttle (§8) could be made to spend the day's free D1 reads. Three things
together:
- `login_attempts` had **no index**, so each check read the whole table about three times: once for the address's
  count, once for the name's, once for the prune.
- The address's count keyed the **whole address**. One home line is given an IPv6 /64 at the least — 2^64 addresses —
  so a new address and a made-up username on each request kept both counters at one, and neither ever said no.
- So **every request ran PBKDF2** against `DUMMY_HASH` and left a row that lived an hour, and the next check read it.

Measured: 120 logins from 120 addresses left 120 rows; the next check read 242 rows and its prune 121, plan
`SCAN login_attempts`. The *n*-th attempt reads about 3*n* rows, so *N* of them read about 1.5·*N*²: **1,800 logins
in an hour is 5 million rows read**, D1's free allowance for a day, and the library answers nothing until midnight UTC.

**What was decided:**
- **One index, and every statement reads a range of it.** `idx_login_attempts_at (attempted_at, ip, username)`
  (migration 0067). The statement that checks reads the window's rows once — `attempted_at > now − 10 min`, a range
  of the index, which carries the address and the name — and counts three things in that one pass with `FILTER`:
  the address's, the name's, everyone's. The prune is the range before the hour. Taking a try back is by rowid. A test asks SQLite for the
  plan of all four statements (`LOGIN_THROTTLE_SQL`) and refuses any that is not a `SEARCH`. The statements do
  **not** say `INDEXED BY` (amended the day it was decided): with the hint, code running on a database without
  migration 0067 — a migration step that failed, an older backup restored under newer code — refused every sign-in.
  Without it such a database scans, as it did before, and people can still sign in; the test is what keeps the plan.
  - One index rather than one per count, because D1 counts an index entry as a row written: a recorded failure is
    2 rows written going in and 2 coming out, where three indexes would make it 8.
- **An IPv6 address is counted by its /64** (`addressKey()`, `src/lib/client-address.ts`): the key is
  `2001:db8:12:3400::/64`. An **IPv4 address is its own key, as before**. An IPv4-mapped IPv6 address
  (`::ffff:203.0.113.9`) is the IPv4 address it is. Brackets and a zone id are dropped. No `cf-connecting-ip` at all
  is `local`, as before (`wrangler dev`, tests). A header that is no address — Cloudflare never sends one — is the one
  key `invalid`, so making headers up makes no new counters. The address-only counters (`#code:`, `#scan:`,
  `#setup:`, #99, #101) take the same key behind their prefix.
  - Some lines are given a /56 or a /48: 256 or 65,536 keys. The /64 does not cover those; the ceiling does.
- **A ceiling across every address and name: thirty failures in a window** (`LOGIN_ATTEMPT_CEILING`). Counted in the
  same statement, before the password is looked at, answered **429** with the same sentence as the per-key limits.
  A refused attempt writes nothing, so the table stops at thirty rows a window.

**The arithmetic for thirty.**
- *What it has to clear.* Only failures stay: a login that works takes its row back. An address or an account is
  allowed ten. Thirty is three keys spending everything they have in the same ten minutes — three people each
  mistyping a password ten times, or a family opening "Sign in with your phone" thirty times. A household doesn't.
- *The table.* At most 30 rows a window, 180 in the hour rows live (plus, at the very most, ten a window for each
  signed-in account, below).
- *Rows read.* A check reads the window's rows: measured **3 rows, and 1 for the prune, with the window empty — the
  same with 0, 120 and 1,200 older rows in the table** — and 32 with the window full. At 33 a request, 5 million rows
  is about 150,000 logins a day, nearly two a second all day: a login now costs D1 less than opening a shelf does,
  and is no longer the cheap way to spend the allowance.
- *Rows written.* 30 a window × 144 windows × 4 = **17,280 a day** at the very worst, of the 100,000 free — taking
  D1 to bill an index entry as a row written. With no ceiling it had no bound.
- *PBKDF2.* At most 30 from strangers in ten minutes, 4,320 a day, where it was one per request.
- Lower (ten, twenty) and a household with a forgetful evening meets it. Higher (sixty, a hundred) and the day's
  writes under attack pass a third, then a half, of the allowance for no gain to anyone honest.

**What the ceiling costs — the trade, plainly.** Anyone on the internet can now keep **everyone** from signing in:
thirty requests every ten minutes, one every twenty seconds, from any addresses, with no username known. Before,
shutting an account out needed its username (§8), and shutting a household out needed its address. This was chosen
over the alternative, in which the same person takes the whole library offline for the day, share pages included,
by spending its reads. A lockout of *new sign-ins* that ends ten minutes after they stop is the smaller harm.

What the lockout does **not** touch:
- **Sessions already signed in.** No page a signed-in member opens goes through the throttle.
- **The current-password check under Account** (a password change, a new recovery code). It passes the ceiling
  (`{ signedIn: true }`): only a session's holder can make those rows, and the account's own ten and the address's
  still hold, so they add at most ten rows a window per account.
- **An admin's recovery code** (#100), when it is right. `/recover` hashes the code first and hands the hash to the
  statement that counts, which lets the attempt past the ceiling only if that username has that code — never past
  the address's ten or the account's. A wrong code during a lockout is answered 429 whoever it named, so the
  lockout tells nobody which usernames exist. While the ceiling is full a wrong code is not recorded, so guesses at
  it are not limited to ten in that time; the code is 99 bits, and that changes nothing.
- **One-time links** (#97), `npm run reset-admin`'s among them: `/join/<secret>` was never throttled.
- And the runbook's `DELETE FROM login_attempts` still clears it at once.

What it **does** shut, with password login: a code typed at `/pair` and "Sign in with your phone" (#99), and
`/setup`'s secret (#101). A member who must get a new device in during an attack is given a reset link by an admin.

**What it rules out:**
- **A counter table** (one row a window, incremented). A second write in the statement that checks, or a second
  statement that can disagree with the first. Counting the rows that are already there needs neither.
- **Letting a right pairing code past the ceiling**, as a recovery code is. It is 40 bits, not 99, and a full ceiling
  stops recording wrong guesses.
- **CAPTCHAs, proof of work, Turnstile.** A third party, or CPU the free tier doesn't have.
- **Keying IPv6 wider than /64** (a /56, a /48). It would put neighbours on some providers under one counter, and the
  ceiling already covers what the /64 doesn't.
- **A separate, larger ceiling for requests that don't hash a password** (a scan opened). Every row is a row: the
  bound on the table is the point.

A host under a sustained attack has one more tool outside the app: a Cloudflare rate-limiting rule on
`POST /auth/login`, which the free plan includes.

**Touches:** §5 (`login_attempts`), §8 (login throttling), #99, #100, #101, #37.

**Tests:** `test/login-throttle-scale.spec.ts` — `addressKey()` over IPv4, IPv6 in every spelling, mapped addresses
and what is no address; the /64 for logins and for the three address-only counters; IPv4 by the whole address; the
plan of every statement; rows read flat at 0, 120 and 1,200 rows and bounded by the ceiling when full; the ceiling
one after another and in a parallel burst; successes leaving nothing; a signed-in member's pages and password
change through a lockout; the recovery code through it, wrong ones answered alike, its own limits still holding;
`reset-admin`'s link through it. `test/login-throttle.spec.ts` is unchanged and passes.

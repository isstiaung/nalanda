# §16 #130 — Reminders of due dates: an empty Web Push at nine in each device's morning, from an hourly cron

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #130`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Overdue showed on the Overview, to whoever opened it. Nothing nudged anyone. Email stays out (it needs a paid or third
service), and §14 ruled out background jobs of any kind. **The owner asked** for reminders, so that non-goal now has
this one exception.

**What was decided:**
- **One cron trigger, hourly** (`wrangler.jsonc`, `src/reminders.ts`), so each device hears at nine in its own zone
  (#69) rather than at one hour UTC. Without `PUSH_PRIVATE_KEY` a run returns before touching D1.
- **When:** two days before, on the day, the day after, then weekly until it's back. Loans out, plain borrows (#82) and
  things borrowed from a connected household. One notification a day for all of them.
- **The push is empty.** It wakes the service worker, which asks `GET /reminders/due` with the device's own session and
  shows the answer. So no title or name passes through a push service, even encrypted; what is shown is true when it is
  shown; it is in the member's language; and a signed-out device can learn nothing. If the question fails, the
  notification says only "Nalanda" (a browser withdraws a subscription that shows nothing).
- **Per device, off until turned on**, on Account. The row (`push_devices`) lives as long as its session (#98): signing
  out, a timeout or a password change elsewhere ends it, a new password on the same device carries it over
  (after the sign-in, never in its batch: a database without this table must still let people in, as #121 has it), and another
  member signing in there never inherits it.
- **The browser names the address, so it is checked:** https, and only Google's, Mozilla's, Apple's and Microsoft's
  push services (`pushEndpoint()`), or the cron would post to any address a member typed.
- **A secret of its own, `PUSH_PRIVATE_KEY`** (`npm run push:keygen`), as connections have theirs. WebCrypto signs it
  (ES256); no package.
- **Never backed up**, as sessions aren't, and a copy with `FEDERATION_OFFLINE` (#92) wakes nobody.

**Cost:** at most three D1 calls and 40 requests out a run (the free plan allows 50); devices past that go first in the
next hour, and a failed one is tried again until eight in the evening.

**What it rules out:** any other scheduled work without a decision of its own; pushes about comments, requests or
connections; a payload.

**Amended 2026-12-22:** without a key, Account says to an admin that reminders need one and links the runbook; a member still
sees nothing, having nothing to do about it.

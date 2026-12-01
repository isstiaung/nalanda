# §16 #122 — Approving a device shows the device asking — what it is, roughly where, when — and takes a tick, "This is my device, and I started this just now", before the number

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #122`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A security review of "Sign in with your phone" (#99): anyone can open a request and is handed an approve address on
the household's own domain and two digits. A signed-in member talked into opening the address and typing the digits
— "the library needs you to confirm your account" — gives whoever asked a session, with no password. #99 knew: its
defences were a warning on the page, one wrong answer ending the request, and five minutes. The page named the
device by its browser and system, in one sentence.

Two remedies were put to the owner: ask for the password on the approve page, or show the member the device that is
asking and make them say it is theirs. **The owner chose the second.** A password typed on a phone is what this way
of signing in exists to avoid, and someone talked into typing two digits can be talked into typing a password; what
they were missing was anything on the page that looked *wrong*.

**What was decided:**
- **The request records what the approver needs to recognise the device, when the new device opens it:**
  - its **browser and system**, as `deviceName()` already names a session's device (#98) — never the User-Agent;
  - **roughly where it is**: the city, region and country of Cloudflare's own lookup on that request (`request.cf`),
    read by `placeOf()` (`src/lib/place.ts`) — city-level at best;
  - **when it asked** (`created_at`, which the row had).

  Two new nullable columns on `device_pairings`, `place` ("Pune, Maharashtra", 80 characters at most) and `country`
  (two capital letters), migration 0068. Nothing else of `cf` is read: no coordinates, postcode, network name or
  time zone. `XX` and `T1` (Cloudflare's "unknown" and Tor) are no country. With no `cf` at all — the
  tests — both are null. (`wrangler dev` supplies one of its own, the developer's, so both sides of a local page
  show the same city.)
- **They are untrusted text.** A place is only strings, with control and direction-changing characters taken out,
  one line, cut to a length; the country is two letters or nothing. On the page each sits in a `<dd>` as escaped
  text, never in an attribute, a handler or a script.
- **They live as long as the pairing row and no longer:** five minutes, or until the request is answered or claimed.
  The session the new device gets keeps what a session always kept — the device's name — and no place. Nothing is
  logged. Backups leave the table out (#99).
- **The approve page shows them above everything else,** as a heading and a description list a screen reader meets
  before the form: *A device is asking to sign in as you* — Device: Chrome · Windows; Where: near Pune, Maharashtra,
  India; Asked: a minute ago; Would sign in as: ravi.
  - Under it, **this device**, for comparison: its own browser and system, and where *this* request came from — read
    for the page and kept nowhere.
  - **What differs is said in words**, not by colour: *A different country. That device appears to be in United
    States; this one is in India. Unless you know why, don't sign it in.* And *A different kind of device* when the
    systems differ — which is the ordinary case, a phone approving a laptop, and is worded so. Nothing is compared
    that isn't known on both sides.
  - An unknown place is **"location unknown"**, never a guess; a country with no city is "in Germany", not "near".
  - The page says that a location comes from the network address, is approximate, and **can be wrong or somewhere
    else entirely behind a VPN**.
  - The warning #99 wrote stays, now starting with what the old sentence said: approve only a device in front of you.
- **A tick is required: "This is my device, and I started this just now."** A real `required` checkbox, so a browser
  holds the form back itself, and **checked on the server**: a POST without `mine=1` is answered 422 with the page
  again and a `role="alert"` tied to the box. The number in it is not looked at — the answer is the same whether it
  was right — so **a refusal is not the one wrong answer, and approves nothing**: the request stays open, the new
  device goes on waiting. *Don't sign it in* needs neither tick nor number.
- **Everything #99 held is unchanged:** five minutes, once, hashes only, bound to the approver's key and generation,
  one wrong number (ticked) ends it, opening the page signs nobody in and changes nothing, only the new device's
  poll with its cookie claims, in one batch; a temporary-password session reaches neither the page nor the POST.

**What it does and doesn't do.** Someone talked into approving now reads "Chrome · Windows, near Ashburn, United
States" on a phone in Chennai, under the words "A different country", and has to tick a sentence that is false. It
does not stop an attacker in the same city on the same kind of device, or one behind a VPN exit near the member —
the page says location can be wrong for that reason too — nor a member who ticks anything. The device's name is
still a hint: a User-Agent says what it likes. It is a page that makes the lie visible, not a second factor.

**The other direction** — a code made on Account and typed at `/pair` (#99) — has a related shape (a member talked
into reading their code out) but not the same one, and **is left as it is**. There a signed-in member must choose
to make a credential and hand all eight characters to someone, as with a password; no address a stranger sends
does it for them. And there is no device to show when the code is made: describing it would need an approval step
on the signed-in device after the code is typed — a new flow, not this change.

**What it rules out:**
- **The password on the approve page** — the owner's choice above.
- **Coordinates, a map, the network's name, the address itself.** More than is needed to notice "that's not here",
  and more to keep.
- **Refusing a request from another country.** People travel, and use VPNs; the member decides, told what is known.
- **Remembering the tick** or pre-ticking it on the page that comes back after a refusal.
- **Counting a missing tick as the wrong answer.** A script-less browser, or a thumb that missed, would end a real
  request; and the refusal looks at no number, so it gives a guesser nothing.

**Touches:** §5 (`device_pairings`), §8, #98, #99 (amended), docs/privacy.md.

**Tests:** `test/pair-approval.spec.ts` — what is recorded (and what of `cf` never is); absent, empty, unknown and
Tor `cf`; gone with the row, nothing new on the session; `placeOf()` over hostile and oversized input; the page's
list before the form, this device beside it; a different country and a different system in words; "location
unknown" on either side, never compared; minutes since; hostile User-Agent and city escaped, capped, in no
attribute; the household's language; the tick required on the server, four ways of not giving it; a refusal
leaving the request waiting and saying nothing about the number; a ticked wrong number still ending it; declining
without a tick; a lapsed request; signed-out and temporary-password sessions. `test/device-pairing.spec.ts` passes
with the tick added to its approvals. `scripts/a11y.mjs` audits the refusal ("Pair → no tick (phone)").

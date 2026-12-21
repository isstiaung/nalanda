# §16 #131 — Passkeys, beside the password: checked with WebCrypto, ended by whatever ends a session

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #131`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Set aside in the auth relook (#99). **The owner has now asked** for them.

**What was decided:**
- **Beside the password, never instead of it.** The password, one-time links (#97), pairing (#99) and recovery (#100)
  are as they were; losing every passkey loses nothing.
- **No package.** The browser hands over a new key as SPKI (`getPublicKey()`), so nothing parses CBOR, and attestation
  is never asked for. `src/lib/webauthn.ts` checks type, challenge, origin, the address's hash, and that the owner was
  present **and** unlocked the device. ES256 and RS256.
- **Adding one takes the password**, under login's throttle (#121), as a recovery code does: whoever holds only a
  session can't leave themselves a way in.
- **Bound to the account's key and generation** (#56, #70). A new password, a reset, a recovery or *Sign out other
  devices* ends every passkey, this device's too. That is the simple rule for a lost phone, at the cost of adding them
  again.
- **The challenge is not stored.** It is random, signed with `SESSION_SECRET` for one purpose (signing in, or adding to
  one account), and good for five minutes in an `HttpOnly`, `SameSite=Strict` cookie. Using it moves the passkey's
  `used_at` up to the challenge's time, and only a later one passes, so an answer signs in once. The authenticator's
  own counter is ignored: synced passkeys always say 0.
- **Signing in isn't throttled.** There is nothing to guess, and without a genuine challenge no D1 call is made. So a
  passkey still works while someone is holding password sign-ins shut (#121).
- **Asked for by a button, with no username typed.** The page needs no passkey list, and says nothing of who has one.

**Backed up**: public halves only, and good only at the address they were made for. A library that moves to another
address starts them again.

**What it rules out:** a passkey that survives a new password; a second factor; asking what made the key.

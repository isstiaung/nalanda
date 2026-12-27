# §16 #136 — Cloudflare Access in front of a library is the host's choice, made in Cloudflare alone

**Decided:** 2026-12-28, by the owner. Cited as `ARCH.md §16 #136`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The owner wanted Cloudflare Access, Cloudflare's own sign-in page, in front of this repository's library. Nalanda is open
source and most households that run it will never use Access, so the question was how much of it belongs in the project.

**What was decided:**
- **A gate, not a replacement.** Access sits in front; Nalanda's own sign-in (§8) stays behind it, unchanged. Nothing new
  can open an account, and if a Cloudflare setting is wrong what remains is the protection a library has without Access.
- **No app code and no setting.** The Worker does not read Access's token, store an email for it, or behave differently
  behind it. A household that does not use Access sees no change of any kind.
- **A runbook carries it** ([runbooks/cloudflare-access.md](../../runbooks/cloudflare-access.md)): two Access applications,
  the open addresses first and the gate second, so a share link is never blocked while it is set up.
- **What stays open is a short, named list:** `/share/*`, `/covers/*`, `/fonts/*`, the four static files a share page
  loads, the manifest and icons (a browser fetches the manifest without the visitor's sign-in), and `robots.txt` (#135).
  `test/access-open-paths.spec.ts` holds the runbook's table to what share pages really load.
- **Three more are open only where they are used:** connections (`/federation/*`, signed and server to server, with
  `/.well-known/nalanda` and `/connect`), `/kosync/*` (#116) and `/api/v1/*` (#88). None can pass a browser sign-in, so each is either opened, and protected as
  it always was, or stops working.
- **The bare address is gated.** `/` cannot be both the public shelf of #21 and a signed-in home behind a gate without
  the Worker knowing about Access. The shelf stays at its share link.
- **The Worker's other addresses go, by a deploy setting.** `workers.dev` and the per-version preview addresses are ways
  round a gate on the domain. Switching them off in the dashboard does not last, since wrangler turns `workers.dev` back
  on at the next deploy unless its config says otherwise, and this repository's `wrangler.jsonc` cannot say so: a
  household with no domain has only that address. So `WORKERS_DEV=off`, in the environment or `.deploy.env` (#133), writes
  `workers_dev: false` and `preview_urls: false` into the copy of the config a deploy uses
  (`scripts/deploy-addresses.mjs`). Any other value stops the deploy, so a typo cannot leave them on; unset, a deploy
  changes nothing about either address.

- **The open list is held to the app's own routes, not to a reading of them.** An adversarial pass on the live gate, the day
  it went up, found two things the first list got wrong. Connections also use `/.well-known/nalanda` and `/connect`, which
  were gated: connected households could still read shelves, but none could send a recommendation or connect anew. And
  `/federation/export.json`, an admin's download, sat under the open `/federation/*`: outside Cloudflare's check, though
  never without an admin's own sign-in. The runbook now lists the first two and names the third for the gate application,
  where the more specific address wins. The test asks every route the app has, signed out: one that answers without
  sending to the sign-in page must be on the runbook's lists or be a sign-in door, and a signed-in one under an open
  address must be named for gating again. The same pass tried encoded and dotted paths, forged tokens and other hostnames
  against the gate and got nothing but Cloudflare's sign-in or a 404.

**What it costs, said plainly in the runbook:** a Cloudflare session that lapses on an open page makes the next press do
nothing until the page is reloaded, and a reminder (#130) behind a lapsed session shows only the name "Nalanda", not
what is due (`public/sw.js` shows the name when its question gets no answer). Handling that in the app
would mean code only Access households use; it was left out, and can be added if it proves a nuisance.

**Considered and set aside:**
- *Access replacing Nalanda's sign-in.* Fewer steps to get in, but the Worker would have to trust Cloudflare's token for
  identity, keep each member's email, and rework invites, pairing, recovery and passkeys.
- *The Worker checking Access's token as a second lock.* Useful only where Access is the one sign-in. With Nalanda's
  sign-in behind the gate, a bypassed gate is the library as it is without Access.
- *An open bare address that sends visitors to the shelf and members into the app.* It needs the home page to move for
  Access households alone, and rests on a single exact path being openable, which Cloudflare's documentation does not
  confirm.
- *Gating the `workers.dev` addresses with a third application.* It works with no code, but removing them leaves nothing
  to keep right.

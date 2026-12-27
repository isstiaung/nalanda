# Runbook: Putting your library behind Cloudflare Access (optional)

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) is a sign-in page Cloudflare
puts in front of a site: a visitor proves who they are to Cloudflare, by a code sent to their email for instance, before
a request reaches your library at all.

**Nothing here is needed to run Nalanda.** It is a choice for a household that wants a second door in front of its
library, and it is made entirely in your Cloudflare account, plus one line for your deploys. Nalanda has no setting for
it and does not know it is there (ARCH.md §16 #136).

## What it does, and what it does not

- **It adds a first sign-in** in front of Nalanda's own sign-in page, its invite, pairing and recovery links, and every
  signed-in page. A person passes Cloudflare's check, then signs in to Nalanda as before.
- **It does not replace Nalanda's sign-in.** Accounts, passwords, passkeys and sessions are untouched. If a Cloudflare
  setting is ever wrong, what is left is the protection a library has without Access.
- **It does not cover what must stay public.** Share pages, covers and the other addresses below are open to anyone, as
  they are today, and stay protected the way they always were: by long random tokens in their addresses.

## Before you start

- **Your library is on a domain of your own** ([deploy.md](deploy.md)). This runbook gates that domain.
- **Zero Trust is switched on** in your Cloudflare account, with a sign-in method. **One-time PIN** sends a code by
  email and needs nothing else set up; a new Zero Trust organisation adds it under **Integrations** →
  **Identity providers**.
- Zero Trust's plans and their limits are Cloudflare's to state. Check them before you start.

## What stays open

Everything on your domain is gated except these. Each is an address a signed-out visitor, another household's server or
a browser fetching a file without your sign-in has to reach.

| Address | Why it is open |
| --- | --- |
| `/share/*` | Share pages, their feeds, gift lists and the pages a link has by its own switch |
| `/covers/*` | Cover images, for share pages and for connected households |
| `/fonts/*` | The typeface share pages set their titles in, and its stylesheet |
| `/app.css` | The stylesheet a share page loads |
| `/covers.js` | The script a share page loads |
| `/logo.svg` | The logo a share page shows |
| `/vendor/fonts/*` | The typefaces the stylesheet names |
| `/manifest.webmanifest` | What a browser reads to install the app; browsers fetch it without your sign-in |
| `/icons/*` | The installed app's icons |
| `/robots.txt` | Tells crawlers to stay out; a sign-in page in its place tells them nothing |

None of these holds anything private. A pattern ending in `/*` does not cover the address without it: `/share/*`
leaves `/share` itself gated, which is right, since nothing lives there. A name without `/*` also covers whatever is
written under it (`/app.css/anything`); nothing lives there either, and Nalanda answers it as any unknown address.

`test/access-open-paths.spec.ts` holds this table to what every page of a share link really loads, so a file added to
share pages later fails a test until it is listed here. It also asks every address the app answers, signed out: one that
answers without sending to the sign-in page must be in these tables or be one of the sign-in doors themselves, and a
signed-in page under an open address must be in [Gate again](#gate-again).

## Open only if you use it

| Address | Open it when |
| --- | --- |
| `/federation/*` | You have [connections](connections.md) with other households: their servers call these, with signed requests |
| `/.well-known/nalanda` | Connections too: what another household's server reads to learn your library's name and public key, before it connects or sends a recommendation |
| `/connect` | Connections too: the page that explains an invitation link to someone who opens it in a browser |
| `/kosync/*` | Someone syncs reading progress from KOReader: it signs in with its own username and key |
| `/api/v1/*` | Someone uses an [API token](api.md): a script cannot pass a browser sign-in |

Left gated, each of these stops working for anything outside a signed-in browser, and nothing else changes. Opened,
each is protected exactly as it is without Access. Connections need all three of their rows: with `/federation/*` alone,
households already connected still read your shelves, but none can send a recommendation and no new one can connect.

## Gate again

One signed-in page sits under an address in the table above. If you open that address, name the page in the gate
application as well: where two applications match, the more specific address wins, so the page is gated and the rest
stays open.

| Address | Under | What it is |
| --- | --- | --- |
| `/federation/export.json` | `/federation/*` | An admin's download of the household's connections data |

Left out, the page is not public: it still asks for an admin's Nalanda sign-in. It is only not behind Cloudflare's.

**Your bare address is gated.** A visitor to it sees Cloudflare's sign-in, not the shelf `HOME_SHARE_TOKEN` names
(ARCH.md §16 #21). That shelf stays at its own share link.

## Set it up

Two Access applications, **in this order**. Created the other way round, every share link shows Cloudflare's sign-in
until the second one exists.

1. **The open addresses.** Zero Trust → **Access** → **Applications** → **Add an application** → **Self-hosted**.
   Name it `Nalanda (open paths)`. Add one public hostname per row of the table above: your domain, with the address
   as the path. Give it one policy: action **Bypass**, include **Everyone**. Save. Nothing changes yet.
2. **The gate.** A second self-hosted application, `Nalanda`: your domain with the path left empty, and a second
   address for each row of [Gate again](#gate-again) you need. One policy: action
   **Allow**, include **Emails**, with the address of each person in your household. Choose the sign-in method and a
   session duration: how long a device goes before it is asked again.
3. **Wait a minute** before judging it. The gate does not apply everywhere at once.

Where an open address and the gate both match, the more specific one wins.

The same through Cloudflare's API (`POST /accounts/<account id>/access/apps`), with rules made beforehand:

```json
{ "name": "Nalanda (open paths)", "type": "self_hosted",
  "destinations": [{ "type": "public", "uri": "<your domain>/share/*" }, { "type": "public", "uri": "<your domain>/covers/*" }],
  "policies": [{ "id": "<bypass rule id>", "precedence": 1 }] }
```

```json
{ "name": "Nalanda", "type": "self_hosted",
  "destinations": [{ "type": "public", "uri": "<your domain>" }, { "type": "public", "uri": "<your domain>/federation/export.json" }],
  "policies": [{ "id": "<allow rule id>", "precedence": 1 }],
  "session_duration": "336h", "allowed_idps": ["<sign-in method id>"], "auto_redirect_to_identity": true,
  "http_only_cookie_attribute": true }
```

The first body lists two of the table's rows; give it all of them.

## Close the other addresses

Your library also answers at two kinds of address Cloudflare gives every Worker: `<name>.<account>.workers.dev`, and one
per uploaded version. The gate on your domain does not cover them, so they are ways round it.

Switching them off in the dashboard does not last: the next deploy turns the `workers.dev` address back on. Tell your
deploys instead, with one line in your `.deploy.env` ([deploy.md](deploy.md#deploying-from-your-own-machine)), or the same
as a build variable where Cloudflare builds your fork with `npm run deploy`:

```
WORKERS_DEV=off
```

`npm run deploy` then publishes without either address, and says so. Leave the line out and a deploy changes nothing
about them.

- **Only with a domain of your own.** Without one, the `workers.dev` address is the only way to your library.
- **Connected households must know you by your domain.** One that reaches you at the `workers.dev` address stops
  hearing from you.

## What changes for your household

- **A code by email, once per device per session.** Then Nalanda's sign-in, as before.
- **Add a person to the allow list before you invite them.** An invite, pairing or recovery link opens only for someone
  Cloudflare lets through.
- **When the Cloudflare session lapses on an open page,** a button or a save does nothing. Reload the page, pass the
  check, and carry on; text typed into a form that was not saved is lost. A longer session makes this rarer.
- **The installed app** opens at Cloudflare's sign-in when the session has lapsed.
- **Reminders say what is due only while the device's Cloudflare session is live.** A reminder arrives empty and asks
  your library what is due. Once the session has lapsed, Cloudflare stops that question, and the reminder shows only
  the name "Nalanda", with nothing about what is due. Nothing warns you beforehand. Tap it, or open your library on
  that device, pass the check, and reminders are whole again until the session next runs out. So a device you open
  less often than your session lasts will get bare reminders; a longer session makes that rarer.

## Check it

From a browser's private window, or with `curl -I`:

```bash
curl -sI https://<your domain>/share/<a share token> | head -1   # 200
curl -sI https://<your domain>/login | grep -i '^location'        # …cloudflareaccess.com…
curl -sI https://<your domain>/ | grep -i '^location'             # …cloudflareaccess.com…
```

A share page should also look right, not unstyled: its stylesheet, fonts and covers are on the open list. After a
deploy with `WORKERS_DEV=off`, the `workers.dev` address should no longer answer.

## Undo

Delete the two applications. Remove the `WORKERS_DEV` line and deploy: the `workers.dev` address comes back. The
per-version addresses stay off until you switch **Preview URLs** on again in the Worker's settings.

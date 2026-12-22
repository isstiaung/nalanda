# Runbook: Deploy

Two ways to start: **from a fork**, all in the browser, below; or the **first deploy** by hand
after it, from a terminal. Either way, every later deploy is a push (or `npm run deploy`), and
updating is in [updating.md](updating.md).

## Run your own from a fork

All in the browser, with a free Cloudflare account and a GitHub account (ARCH.md §16 #101). Your
fork keeps this repository's history, so each new release reaches you with one click: **Sync fork**.

1. **Switch on R2**: open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview)
   in the Cloudflare dashboard and enable it ([how](https://developers.cloudflare.com/r2/get-started/)).
   It's free (10 GB of covers a month cost nothing), but Cloudflare asks for a card or PayPal account
   to switch it on, and a new account has it off.
2. **[Fork isstiaung/nalanda](https://github.com/isstiaung/nalanda/fork)**, and *untick* "Copy the
   `main` branch only". Then, in your fork on GitHub, **Settings** → **General** → **Default branch**:
   switch it to **`deploy-site`**
   ([how](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/changing-the-default-branch)).
   Your library runs `deploy-site`, the latest release; `main` is work in progress, and Cloudflare
   builds the default branch the moment you import. (A build of `main` stops before touching
   anything, and says so.)
3. **Import it**: open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → **Create application** → **Import a repository** →
   your fork ([Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)).
   - **Name: `nalanda`**, the name in `wrangler.jsonc`. With another name, builds fail or try to
     change your fork's config.
   - **Production branch:** `deploy-site`, your fork's default branch now, which the form picks
     for you ([build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/)).
   - **Build and deploy commands:** leave Cloudflare's defaults. Before each deploy, Nalanda's own
     build step finds or creates your database and runs its migrations. (`npm run deploy` works
     too.)
   - **Builds for non-production branches:** turn them off, if the form offers it. Only
     `deploy-site` is a library; a build of any other branch stops and says so.
   - **Where your database lives** (optional, but only settable now): add a
     [build variable](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)
     `D1_LOCATION` — `apac` for South Asia and the rest of Asia, `weur`/`eeur` for Europe,
     `wnam`/`enam` for North America, `oc` for Oceania
     ([data location](https://developers.cloudflare.com/d1/configuration/data-location/)). Without
     it, Cloudflare places the database near its build machine, and it stays there.

   The first deploy creates your database (`nalanda`) and your cover bucket (`nalanda-covers`), and
   gives you an address like `https://nalanda.<you>.workers.dev`. (On a public fork, each build's check on GitHub links to
   your Cloudflare dashboard, with your account id in the address: [more](#deploying-from-your-own-machine).) Its log says *This account has
   no D1 database "nalanda" yet: creating it*, then the migrations. You set no database id: every
   deploy finds your account's `nalanda` database by name. (Running a branch of your own instead of
   `deploy-site`? Name it in a build variable `NALANDA_BRANCH`.) If the first build says it couldn't
   list your D1 databases, give the build's API token D1 access
   ([troubleshooting](troubleshooting.md#deploys--database)).
4. **Set `SESSION_SECRET`**: [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → **nalanda** → **Settings** → **Variables and
   Secrets** → **Add**, type **Secret**, name `SESSION_SECRET`
   ([secrets](https://developers.cloudflare.com/workers/configuration/secrets/)). **Not** under
   **Settings** → **Build** → *Build variables*: those exist only while a build runs, and the library
   never sees them (it stays *Not ready yet*). Use any long random value (`openssl rand -hex 32` makes one,
   as does a password manager's generator). **Keep a copy**: Cloudflare never shows a secret's value
   again, and `/setup` asks for it. Until it's set, the library says *Not ready yet*. Still *Not
   ready yet* after saving it? **nalanda** → **Deployments** → deploy the latest version.
5. **Open `<your-address>/setup`** and paste the session secret. Then choose your username and
   password. The next page shows your **recovery code** once: copy or download it, and keep it apart
   from this device. Lost the secret before setup? Set a new value and use that.
6. **Optional tokens**, whenever you like, in the same place (**Variables and Secrets** → **Add**,
   type **Secret**). If one doesn't take, deploy the latest version, as in step 4.
   - `DISCOGS_TOKEN` (vinyl lookup) and `BGG_TOKEN` (board game search): see
     [API tokens](#api-tokens) for how to get each;
   - `GOOGLE_BOOKS_KEY`: optional, raises the book-lookup quota;
   - `HOME_SHARE_TOKEN`: a front door, below;
   - `FEDERATION_PRIVATE_KEY`: connections with other households, see
     [connections.md](connections.md);
   - `PUSH_PRIVATE_KEY`: reminders of due dates, [below](#reminders).

**Updating:** on GitHub, open your fork, switch to the `deploy-site` branch, and press **Sync fork**
→ **Update branch**
([how](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/syncing-a-fork)).
Cloudflare builds it and deploys, migrations first: a release's database changes apply the moment
you sync. They only ever add (ARCH.md §16 #102): no release removes or rewrites what you have. So read the release's notes first, and before every sync, keep a copy from the browser:
**Import / export** → **Export**, which downloads your whole catalogue as a CSV
([updating.md](updating.md)).

If an update ever goes wrong, Cloudflare keeps every D1 database restorable to any minute of the
last **7 days** on its own ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)). Restoring takes one command from a laptop:
`npx wrangler d1 time-travel restore nalanda --timestamp=<a time before the sync>`. It overwrites
the database in place, and prints a bookmark that undoes the restore.

**Backups** come from a laptop, the one thing here that needs a terminal: `git clone -b deploy-site
<your fork>` (and `git pull` before each later backup, so the backup script matches the release you
run), `npm install`, `npx wrangler login`, then `npm run backup`
([backup-and-restore.md](backup-and-restore.md)). The scripts find your `nalanda` database by name,
as the deploys do.

A fork doesn't run this repository's GitHub workflows: GitHub leaves Actions off in a fork, and the
CI, release and demo workflows run only in `isstiaung/nalanda` anyway.

## First deploy (once)

1. **Create the cloud resources** (free tier):
   ```sh
   npx wrangler d1 create nalanda
   npx wrangler r2 bucket create nalanda-covers
   ```
   Note the `database_id` the first command prints — you supply it at deploy time as
   `D1_DATABASE_ID` rather than committing it. `wrangler.jsonc` has no `database_id` on
   purpose: the repo names no Cloudflare resource. Local dev, local migrations and the tests
   key their database by the all-zero `preview_database_id`. Leave it alone — editing it
   re-keys local storage, so a dev database you've been filling will suddenly look empty. `npx wrangler d1 list` shows the real id again later. The bucket
   needs no config change.

2. **Set secrets** (each command prompts for the value):
   ```sh
   npx wrangler secret put SESSION_SECRET   # generate one: openssl rand -base64 32
   npx wrangler secret put DISCOGS_TOKEN    # see "API tokens" below — enables vinyl lookup
   npx wrangler secret put BGG_TOKEN        # see "API tokens" below — enables board game search
   npx wrangler secret put GOOGLE_BOOKS_KEY # optional, raises book-lookup quota
   npx wrangler secret put HOME_SHARE_TOKEN # optional front door: logged-out "/" 302s to
                                            # /share/<value>. Setting a secret applies
                                            # immediately (no git push). If you rotate that
                                            # share, re-put the secret with the new token —
                                            # until then "/" degrades to the login page.
   ```

3. **Deploy**:
   ```sh
   D1_DATABASE_ID=<id from step 1> npm run deploy
   ```
   This resolves the id into a gitignored copy of the config, applies remote D1
   migrations, then deploys the Worker and prints your
   `https://nalanda.<account>.workers.dev` URL. Deploying from a laptop without
   `D1_DATABASE_ID` stops with instructions rather than failing halfway.

   Deploy from this machine often? Keep the id in a `.deploy.env` file
   ([below](#deploying-from-your-own-machine)). If you deploy through Cloudflare's dashboard git integration instead, set `D1_DATABASE_ID` as a
   **build variable or build secret** on the Worker. A Workers Build without it takes the
   fork path (above): it uses the account's database named `nalanda`, or creates one.

   > **The trap:** it must live under the Worker's **Build** settings, *not* under runtime
   > secrets and *not* via `wrangler secret put`. Runtime secrets are bound into the Worker
   > at request time; the build container never sees them, so the build takes the fork
   > path — the account's `nalanda` database, by name — while the dashboard shows the
   > secret plainly set. The build log says which database it used. Also
   > confirm the **deploy command** is `npm run deploy`: with `D1_DATABASE_ID` set,
   > Cloudflare's default, a bare `wrangler deploy`, is stopped by the build hook, since it
   > would run no migrations.

   **Never a plain `wrangler deploy` from a laptop.** `wrangler.jsonc` names no database id, so
   wrangler would find your `nalanda` database by name and publish whatever you have checked out,
   without its migrations. The build hook (`scripts/workers-build.mjs`) refuses it and says to run
   `npm run deploy`.

4. **Create your account**: open `<your-url>/setup` immediately — it creates the admin
   account and disables itself once a user exists. It asks first for the `SESSION_SECRET` you
   set in step 2, to show it's you (ARCH.md §16 #101). If it says `SESSION_SECRET` isn't set,
   step 2 didn't take: set it and reload. Nothing is saved until then. The next page shows
   your **recovery code**, once: keep it apart from this device (written down, or in a password
   manager). It is how you get back in if you forget your password ([accounts](accounts-and-access.md#admin-lockout-you-forgot-the-admin-password)).

## Deploying from your own machine

How this repository's own library is deployed (ARCH.md §16 #133), and a good way to run any copy whose GitHub repository runs
these checks. Put one line in a file named `.deploy.env` in the project folder; git ignores it:

```sh
D1_DATABASE_ID=<your database id>
```

From then on `npm run deploy` needs nothing else, and is careful. It goes ahead only from the latest `main` on GitHub or a
release tag, with nothing uncommitted, once the `check` job has passed on that commit. Then it installs the locked packages
afresh, migrates and deploys. To ask without deploying:

```sh
npm run deploy -- --check
```

**Cloudflare's builds and your account id.** If a public GitHub repository is connected to Workers Builds, each build leaves a
check on the commit whose link has your Cloudflare account id in it. It isn't a password, but anyone can read it. To stop that,
deploy from your machine and disconnect the repository: the Worker → **Settings** → **Build** → **Disconnect**. Checks
already on old commits stay.

## Every subsequent deploy

If the deploy carries a migration, back up first. A migration changes production data as it's
applied, and a code rollback doesn't undo it (see [Rollback](#rollback)). To see whether it
carries one, compare what you're about to deploy with what's live: the commit you last
deployed, or, with the git integration, the tip of the branch Cloudflare builds from.

```sh
git diff --stat <deployed-commit-or-branch> HEAD -- migrations/
```

Any file listed there means a backup comes first:

```sh
npm run backup    # → backups/remote-<date>/, see backup-and-restore.md
npm test && npm run deploy
```

Migrations are append-only and applied automatically before the Worker code goes live.

**A data migration and the old Worker.** Migrations apply seconds before the new code takes
over, and in that window the old Worker still serves. Migration 0023 (reads, ARCH.md §16 #41)
is the case to watch. An edit of a book's status or dates saved by the old code in that window
doesn't make a read, and the book's next change of reading then goes by its reads. So deploy it
when nobody is editing, and don't roll the Worker back past it: older code writes status
directly.

**What 0023 does to your data.** It turns each book's status and dates into reads, and most books
come out exactly as they were. A few shapes change, all by the same rules imports use:

- A **not-started** book with a **start date** becomes **In progress**: a start date says a read
  began. One with a **completion date** becomes **Completed**.
- An **abandoned** book with a Goodreads **Read Count** becomes **Completed**, with that many
  finished reads beside the stopped one.
- A Goodreads **Read Count** becomes that many finished reads (at most 100) and leaves the book's
  details. A count that isn't a whole number (`2.0`, `3abc`, a negative) stays in details as it
  was, and still shows wherever details show.
- Pages recorded on a **not-started** book stay unattached until the book is started.

Take a backup first (above), so any of these can be undone by restoring it.

**What 0024–0025 do to your data (1.3.0).** Reads, pages, ratings and reviews become each member's
(ARCH.md §16 #43). Nothing said whose they were before, so every existing read, every recorded page,
and each book's rating and review — as one review — are credited to the **first admin** (the admin
with the lowest id). No book changes on shelves, share pages or connections: its status, dates,
read count, rating and review are now the household's summary, and with one person's history that
summary is what the book already said. The same two cautions as 0023 apply: an edit saved by the
old Worker in the seconds between migration and new code makes a read nobody's and a rating with
no review behind it (the rating then gives way to the reviews' average at the book's next review
change), so deploy when nobody is editing, and don't roll back past it. Moving history to the
right member afterwards is in [updating.md](updating.md).

## Taking your local data to production

Been cataloging against local dev? Your catalog is a real SQLite database under
`.wrangler/state/` and comes with you. (This procedure is rehearsed: rows and the search
index restore cleanly; covers are re-fetched.)

1. Do **First deploy** steps 1–2 (create resources, set secrets), then apply the schema:
   ```sh
   npm run db:migrate:remote
   ```
2. Export local data and load it into production (FK-safe order):
   ```sh
   npm run backup:local
   for t in users libraries shares items tags item_tags loans; do
     npm run wrangler:remote -- d1 execute nalanda --remote --file=backups/local-<date>/$t.sql
   done
   ```
3. `npm run deploy`, then log in at the production URL — same username and password.
4. **Covers**: the image files live in local R2 emulation and don't transfer. Clear the
   stale references and re-fetch once:
   ```sh
   npm run wrangler:remote -- d1 execute nalanda --remote --command "UPDATE items SET cover_key = NULL"
   ```
   then production `/import` → **Cover backfill** (a few minutes).
5. From here, treat production as the source of truth. Local dev keeps its own separate
   copy — reset it whenever with `rm -rf .wrangler/state && npm run db:migrate`.

## Go-live checklist

- [ ] `npx wrangler d1 create nalanda` → keep the `database_id` for `D1_DATABASE_ID`
- [ ] `npx wrangler r2 bucket create nalanda-covers`
- [ ] `npx wrangler secret put SESSION_SECRET` (`openssl rand -base64 32`)
- [ ] `npx wrangler secret put DISCOGS_TOKEN` (vinyl lookups)
- [ ] `npx wrangler secret put BGG_TOKEN` (board game search)
- [ ] optional: `npx wrangler secret put GOOGLE_BOOKS_KEY`
- [ ] optional: `npx wrangler secret put HOME_SHARE_TOKEN` (front door → share page)
- [ ] data: migrate the local catalog (section above) — or start fresh via `/setup`
- [ ] `npm test && D1_DATABASE_ID=<id> npm run deploy`
- [ ] smoke: log in, scan one barcode, open a share link in a private window
- [ ] if migrated: run **Cover backfill** on production
- [ ] first production backup: `npm run backup`
- [ ] add family members (Members page)
- [ ] later, optional: custom domain · Cloudflare Access in front

## Rollback

- **Code**: `npx wrangler rollback` reverts the Worker to the previous deployment. Not past
  migration 0023, though: code from before it writes reading state without reads (§16 #41).
  Nor past 0025 (1.3.0): code from before it writes reads with no reader and ratings with no
  review, which the household summary then overrides (§16 #43).
- **Schema/data**: code rollback does NOT undo migrations. If a migration caused the
  problem, restore the database instead — see
  [backup-and-restore.md](backup-and-restore.md).

## API tokens

- **Discogs** (vinyl barcode + name lookup): create a free account at discogs.com →
  Settings → Developers → *Generate new token* (a "personal access token"). Set it as the
  `DISCOGS_TOKEN` secret. Without it, vinyl lookups show a notice and manual entry still
  works.
- **Google Books** (optional): console.cloud.google.com → create a project → enable
  *Books API* → Credentials → API key. Books work keyless; the key only raises the quota.
- **BoardGameGeek** (board game search): BGG made its XML API registration-only in 2025, and
  answers every unregistered request with 401. Getting a token takes BGG's approval:
  1. Sign in at boardgamegeek.com, go to <https://boardgamegeek.com/applications>, and create
     an application. Choose **non-commercial** (Nalanda shows no ads and takes no payment),
     which BGG generally licenses at no cost.
  2. Wait for BGG's approval email. BGG says it can take a week or more.
  3. Back at <https://boardgamegeek.com/applications>, click **Tokens** by your application
     and create one.
  4. Set it, pasting the token when asked:
     ```sh
     npx wrangler secret put BGG_TOKEN
     ```
     For `npm run backfill:remote`, also put `BGG_TOKEN=<token>` in `.dev.vars` (gitignored).

  Without it, board game search shows a notice asking for the token, and manual entry still
  works. BGG's terms come with the token: a public-facing app shows the "Powered by BGG" logo,
  linked to BoardGameGeek. Nalanda already does, beside BGG's data (ARCH.md §16 #44), so
  there is nothing to add. BGG offers no technical support for its API; its rules are at
  <https://boardgamegeek.com/using_the_xml_api>, and **Usage** by your application on the
  applications page shows how much you've used.
- **Open Library**: no key, nothing to do.

For local development, put the same values in `.dev.vars` (never committed).

## Custom domain (whenever you want one)

Cloudflare dashboard → Workers & Pages → `nalanda` → Settings → Domains & Routes →
*Add* → Custom domain. TLS is automatic and free. No code or config change needed; the
share links and cookies key off the request host.

## Sanity checks after a deploy

```sh
npx wrangler tail            # live logs while you click around
```

Log in, scan one barcode, open a share link in a private window. Done.

## Reminders

Optional, and **off until you add a key** (ARCH.md §16 #130). With one, a device can be told, at nine in its own morning,
that something lent or borrowed is due.

**What the key is.** Google, Apple, Mozilla and Microsoft deliver notifications to browsers, and each request to them is
signed so they know it came from your library. The key does the signing. You make it yourself: there is no account to
open and nothing to pay.

1. **Make it.** From the project folder, `npm run push:keygen`. It prints a line starting `{"kty":"EC"` and saves it
   nowhere. Running a fork from the browser, with no copy on your computer? It needs only
   [Node](https://nodejs.org) and that one file: `git clone` your fork, then `node scripts/push-keygen.mjs`.
2. **Store it** as a secret named `PUSH_PRIVATE_KEY`: `npx wrangler secret put PUSH_PRIVATE_KEY` and paste the line; or in
   the Cloudflare dashboard, the Worker → **Settings** → **Variables and Secrets** → add it with type **Secret**.
3. **Turn it on, on each device**: **Account → Reminders → Remind me on this device**, then **Send one now** to see it
   arrive. An iPhone or iPad has to have Nalanda on its Home Screen first, and turns it on from there.

Until there is a key, Account tells admins, and only them, that reminders need one, with a link here. Still saying so
after you stored it? It isn't the whole line: `npx wrangler tail` says *PUSH_PRIVATE_KEY is not a P-256 private JWK*.

Keep the key private. If it is lost, make another: each device turns reminders on again, and nothing else is affected.
Delete the secret to turn reminders off for everyone.

The deploy adds one hourly [cron trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/); the
free plan has five an account. Without the key it does nothing.

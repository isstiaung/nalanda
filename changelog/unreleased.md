## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Added

- **Safer deploys from your own machine.** Keep your database id in a `.deploy.env` file, which git ignores, and `npm run
  deploy` publishes only the latest `main` or a release, with nothing uncommitted and its checks passed.
  `npm run deploy -- --check` tells you without deploying (ARCH.md §16 #133).

### Changed

- **Books now credit where their details come from.** A book's page, a shared book's page and a share's footer say "Book
  details: Open Library · Google Books", linked to the book on Google Books, and the Add page shows Google's "powered by
  Google" logo beside the results Google Books answered for. Google Books' terms ask for this credit (ARCH.md §16 #134).
- **Apple is no longer asked for book covers,** and an image from an Apple address is refused as a cover: Apple licenses its
  artwork only to promote its store. Covers you already have stay. `THIRD-PARTY.md` now sets out each source's terms,
  including the one the credit does not settle: Google's terms on keeping copies.
- This project's own library no longer deploys through Cloudflare's builds, whose public checks on GitHub link to the
  Cloudflare account by its id. Forks still do; [the runbook](../runbooks/deploy.md#deploying-from-your-own-machine) says what
  that shows and how to stop it.
- **Running your own from a fork is a step shorter: it runs `main`.** The `deploy-site` branch is gone, so there is no branch to
  choose. Every change on `main` has passed the tests before it lands (ARCH.md §16 #101).
- The licence's copyright line now reads "Sainath (@isstiaung) and contributors": contributors keep the copyright in their own
  work. `THIRD-PARTY.md` names the seven small packages the XML parser brings into the bundle, and a test holds the list to
  what ships.
- The checks on a pull request run the test suite in three parts side by side, so they finish sooner. Every test still runs.

### Upgrading

- **A fork that runs `deploy-site`** needs to move to `main`: on GitHub, switch your fork's default branch to `main` and press
  **Sync fork**; in Cloudflare, set the Worker's production branch to `main` (**Settings** → **Build** → **Branch control**).
  Your database stays as it is.
- Otherwise nothing to do. Without a `.deploy.env`, deploys work as they did.

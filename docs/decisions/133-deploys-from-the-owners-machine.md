# §16 #133 — This repository's own library deploys from its owner's machine, not from Cloudflare's builds

**Decided:** 2026-12-22, by the owner. Cited as `ARCH.md §16 #133`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Until 1.14.0 a push to `deploy-site` was built and deployed by Cloudflare's Workers Builds (#20). On a public
repository, each build leaves a check on the commit, and that check links to the Cloudflare dashboard with **the account's
id in the address**, for anyone to read. The id opens nothing by itself, but this repository names no Cloudflare resource
(#24), and the owner doesn't want theirs published. Another project of theirs had already moved off for the same reason.

**What was decided:**
- **`npm run deploy`, on the owner's machine, is the deploy.** Migrations first, then the code, as before. Workers Builds is
  disconnected from this repository.
- **The database id is in `.deploy.env`**, gitignored: one line, `D1_DATABASE_ID=<id>`.
- **Where that file is, the deploy refuses** unless all of these hold (`scripts/deploy-guard.mjs`):
  - nothing is uncommitted, files git doesn't know included, since anything in `public/` would be published;
  - the checkout is the latest `main` on GitHub, asked at that moment, or a release tag, so an earlier release can be put
    back;
  - the newest run of the `check` job on that very commit passed. `main` is checked again every week, so a commit can have
    several; one that was cancelled says nothing. While a merge's own checks are still running, the pull request's
    answer stands if the merge holds exactly the same files. No answer from GitHub is a no.
- **It then runs `npm ci`**, so what goes up is the locked packages, as a build service would have it.
- **`npm run deploy -- --check`** asks all of that and stops.
- **`deploy-site` is gone** (2026-12-24, the owner): nothing deploys from it any more, and forks run `main` (#101, amended).
  `main` has no bypass, for the owner either.

**What it rules out:**
- **Deploying from GitHub Actions**: it would put a Cloudflare token in a public repository's secrets, and CI has none.
- **Guarding every `npm run deploy`**: a household that deploys its own changed copy from a laptop, with the id in the
  environment, does as it always has.

**What it costs:** a deploy needs a machine that is logged in to Cloudflare, and there is no hosted build log.

**What it can't undo:** checks already on old commits stay, with their links. Only the app that made a check can change it.

**Forks** still deploy through Workers Builds (#101), and a public fork's builds publish its account's id the same way. The
runbook says so.

**Tests:** `test/deploy-config.spec.ts` holds the refusals: uncommitted and unknown files, a commit that is neither main nor a
release, and checks that failed, are running or aren't there.

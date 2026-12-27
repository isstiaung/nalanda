// Deploys: remote migrations, then `wrangler deploy` — against the right D1 database (ARCH.md §16 #24, #101).
//
// wrangler.jsonc carries no `database_id` (only the all-zero `preview_database_id` local dev keys by), so this
// repository names no specific Cloudflare resource. The id comes from, in order (scripts/database-id.mjs):
//   - D1_DATABASE_ID in the environment — how this repository's own deploys get it:
//       locally:                    D1_DATABASE_ID=<id> npm run deploy, or the same line in a gitignored .deploy.env
//       Cloudflare Workers Builds:  a build variable on the Worker
//   - a real `database_id` in wrangler.jsonc, if one was ever written in;
//   - otherwise, in Cloudflare's Workers Builds only, the database the config names (`nalanda`) in the account this
//     deploys to — a household's fork whose deploy command is `npm run deploy` (runbooks/deploy.md): found by that
//     name, or created near D1_LOCATION (scripts/fork-database.mjs), and only on the library's branch. A fork left with
//     Cloudflare's own `npx wrangler deploy` gets the same from the build hook, scripts/workers-build.mjs. The cover
//     bucket the config names is created by `wrangler deploy` itself when it's missing.
// Anywhere else — a laptop — with no id it stops, as it always has: it never guesses at which database a terminal means.
// Whichever id it is, it is said before anything runs.
//
// Wrangler doesn't interpolate environment variables inside its config file, so this writes a resolved copy and points
// wrangler at it. The copy lives in the project root, because wrangler resolves `main`, `assets` and `migrations_dir`
// relative to the config file's own directory; it is gitignored. Migrations name the database as the config does —
// `nalanda` — so wrangler finds that entry, and the id written into it. They run before the code, every time, the
// first deploy included: a new database is made and migrated before the Worker that needs it goes live.

// A machine with a .deploy.env is one the library is deployed from (§16 #133), as this repository's own is. Nothing else
// stands between it and the live library, so there the deploy first refuses anything but the latest main or a release, with
// nothing uncommitted and its checks passed on GitHub (scripts/deploy-guard.mjs), and installs exactly the locked packages.
// `npm run deploy -- --check` does the asking and stops: it installs, migrates and publishes nothing.

// WORKERS_DEV=off, there or in the environment, deploys without the Worker's workers.dev and preview addresses (§16 #136):
// for a library behind Cloudflare Access on its own domain, where they are ways round the gate. Unset, nothing changes.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chooseDatabaseId, configuredDatabase, withDatabaseId } from './database-id.mjs';
import { devAddresses, withoutDevAddresses } from './deploy-addresses.mjs';
import { checkResult, deployProblem, publishable, remoteRefs, repositoryOf, settledCheck } from './deploy-guard.mjs';
import { branchProblem, findOrCreate, Refusal } from './fork-database.mjs';

const SOURCE = 'wrangler.jsonc';
const RESOLVED = '.wrangler-deploy.jsonc';
const SETTINGS = '.deploy.env';
const checkOnly = process.argv.includes('--check');

const source = readFileSync(SOURCE, 'utf8');
const name = configuredDatabase(source).name || 'nalanda';

function stop(message) {
  console.error(message);
  process.exit(1);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

/** How a commit's checks went, as GitHub tells anyone. */
async function checkOf(repository, sha) {
  try {
    const res = await fetch(`https://api.github.com/repos/${repository}/commits/${sha}/check-runs?check_name=check&per_page=100`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nalanda-deploy' },
      signal: AbortSignal.timeout(20_000),
    });
    return res.ok ? checkResult(await res.json()) : 'missing';
  } catch {
    return 'missing'; // no answer: said as such, and nothing goes live
  }
}

/** The pull request's last commit, when HEAD merged it and holds exactly the same files; else ''. */
function mergedUnchanged() {
  const [, , merged, ...more] = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ');
  return merged && !more.length && git('rev-parse', `${merged}^{tree}`) === git('rev-parse', 'HEAD^{tree}') ? merged : '';
}

/** Stops unless this checkout is merged or released code whose checks passed. */
async function guard() {
  const head = git('rev-parse', 'HEAD').trim();
  const repository = repositoryOf(git('remote', 'get-url', 'origin'));
  if (!repository) stop('`origin` is not a GitHub repository, so there are no checks to go by.');
  const refs = remoteRefs(git('ls-remote', 'origin', 'refs/heads/main', 'refs/tags/v*'));
  const own = await checkOf(repository, head);
  const same = own === 'passed' ? '' : mergedUnchanged();
  const check = settledCheck(own, same ? await checkOf(repository, same) : undefined);
  const problem = deployProblem({ changes: git('status', '--porcelain'), head, refs, check });
  if (problem) stop(`Not deploying. ${problem}`);
  console.log(`${publishable(head, refs)} (${head.slice(0, 7)}): nothing uncommitted, checks passed.`);
}

const guarded = process.env.WORKERS_CI !== '1' && existsSync(SETTINGS);
if (guarded) {
  process.loadEnvFile(SETTINGS); // never over a value already in the environment
  await guard();
}

const chosen = chooseDatabaseId(process.env.D1_DATABASE_ID, source);
if (chosen.error && chosen.error !== 'no-id') stop(chosen.error);
let id = chosen.id;
if (id) {
  console.log(`${checkOnly ? 'Would deploy' : 'Deploying'} with D1 database ${id} (${chosen.from === 'env' ? 'from D1_DATABASE_ID' : 'from wrangler.jsonc'}).`);
} else if (process.env.WORKERS_CI !== '1') {
  stop(
    'D1_DATABASE_ID is not set, and wrangler.jsonc names no database id.\n\n' +
      'The D1 database id is deliberately not stored in this repository. Supply it at\n' +
      'deploy time — `wrangler d1 list` will show it:\n\n' +
      '  D1_DATABASE_ID=<id> npm run deploy\n\n' +
      'or keep that D1_DATABASE_ID=<id> line in a .deploy.env file here, which git ignores.\n\n' +
      'On Cloudflare Workers Builds, add it as a build variable instead — or, for a household\n' +
      "running a fork, leave it out: the build finds or creates the account's database itself.",
  );
} else {
  // a household's fork, in Workers Builds, whose deploy command was set to `npm run deploy` (Cloudflare's own
  // `npx wrangler deploy` gets the same from scripts/workers-build.mjs)
  try {
    const problem = branchProblem();
    if (problem) throw new Refusal(problem);
    id = findOrCreate(name);
  } catch (err) {
    stop(err instanceof Refusal ? err.message : String(err));
  }
}

const addresses = devAddresses(process.env.WORKERS_DEV);
if (addresses.error) stop(addresses.error);
if (addresses.off) {
  console.log(`${checkOnly ? 'Would deploy' : 'Deploying'} without the workers.dev and preview addresses (WORKERS_DEV=off): the library answers at its own domain only.`);
}

if (checkOnly) {
  console.log('Only checking: nothing was installed, migrated or deployed.');
  process.exit(0);
}

// A clean install, as a build service would do: what goes up is the locked versions and the files vendored from them
// (public/vendor), not whatever this machine last had.
if (guarded) execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { stdio: 'inherit' });

const withId = withDatabaseId(source, id);
if (withId === null) {
  console.error(`No database_id field found in ${SOURCE} — has the config changed shape?`);
  process.exit(1);
}
const resolved = addresses.off ? withoutDevAddresses(withId) : withId;
if (resolved === null) {
  console.error(`No top-level name found in ${SOURCE} to switch the addresses off after — has the config changed shape?`);
  process.exit(1);
}
writeFileSync(RESOLVED, resolved);

const run = (args) => execFileSync('wrangler', [...args, '--config', RESOLVED], { stdio: 'inherit' });

try {
  run(['d1', 'migrations', 'apply', name, '--remote']);
  run(['deploy']);
} finally {
  rmSync(RESOLVED, { force: true });
}

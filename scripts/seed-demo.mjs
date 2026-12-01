// Fills a throwaway instance with a small, plausible collection — for the README
// screenshots, and for anyone who wants to see the app with something on the shelves
// before cataloguing their own.
//
//   npm run dev:demo    # terminal 1 — wrangler dev on :8788, its own state directory
//   npm run seed:demo   # terminal 2
//
// It drives the app over HTTP through the same routes the browser uses — /setup,
// /api/import, /api/backfill-covers — so it exercises the real import path and can
// never write a shape the app itself wouldn't. Covers are fetched live from the
// metadata providers, so this needs network; without DISCOGS_TOKEN in .dev.vars the
// vinyl covers come back empty and everything else still works.
//
// Point it at your real instance and it will refuse: /setup only answers on an
// instance with no users.
//
// /setup asks for the instance's session secret (ARCH.md §16 #101). The scratch servers the accessibility audit and
// the demo build start pass theirs in SESSION_SECRET; against `npm run dev:demo` on this machine it is read from
// .dev.vars, as wrangler reads it — never sent anywhere but a local address.
import { existsSync, readFileSync } from 'node:fs';
// what it imports: the rows, in a module of their own so a test holds their headers to the import's (test/csv.spec.ts)
import { bookRows, gameRows, vinylRows } from './seed-rows.mjs';

const BASE = process.argv.find((a) => a.startsWith('--url='))?.slice(6) ?? 'http://localhost:8788';
// --no-covers skips the live cover fetch: the accessibility audit (scripts/a11y.mjs) seeds offline.
const COVERS = !process.argv.includes('--no-covers');
const USERNAME = 'librarian';
const PASSWORD = 'demo-password';

function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname);
  if (!local || !existsSync('.dev.vars')) return '';
  // read as dotenv reads it: an `export ` prefix allowed, the last line naming it wins, a quoted value as quoted, an
  // unquoted one up to a ` #` comment
  const lines = readFileSync('.dev.vars', 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^\s*(export\s+)?SESSION_SECRET\s*=/.test(l));
  const raw = (lines.at(-1) ?? '').replace(/^\s*(export\s+)?SESSION_SECRET\s*=\s*/, '');
  const quoted = /^(['"`])(.*)\1\s*(#.*)?$/.exec(raw);
  return quoted ? quoted[2] : raw.replace(/\s+#.*$/, '').trim();
}

let cookie = '';

async function call(path, { method = 'GET', form, json } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (json) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(new URL(path, BASE), { method, headers, body, redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie?.startsWith('nalanda_session=')) cookie = setCookie.split(';')[0];
  return res;
}

async function main() {
  const setup = await call('/setup', {
    method: 'POST',
    form: { secret: sessionSecret(), username: USERNAME, password: PASSWORD, confirm: PASSWORD },
  });
  if (setup.status === 404) {
    console.error(
      `Refusing to seed: ${BASE} already has accounts.\n` +
        'This script is for a fresh, throwaway instance — see the header comment.',
    );
    process.exit(1);
  }
  if (!cookie) {
    throw new Error(
      `Setup failed (${setup.status}) — is the dev server running at ${BASE}, and is SESSION_SECRET set (in the environment, or in .dev.vars for a local server)? /setup asks for it.`,
    );
  }
  console.log(`admin "${USERNAME}" created (password: ${PASSWORD})`);

  // The shelves /setup creates, read back off the import form rather than assumed.
  const html = await (await call('/import')).text();
  const options = [...html.matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)];
  const shelf = (name) => {
    const hit = options.find((m) => m[2].trim().toLowerCase() === name.toLowerCase());
    if (!hit) throw new Error(`No "${name}" shelf found on /import`);
    return Number(hit[1]);
  };

  for (const [name, rows, defaultType] of [
    ['Books', bookRows, 'book'],
    ['Board games', gameRows, 'boardgame'],
    ['Vinyl', vinylRows, 'vinyl'],
  ]) {
    const res = await call('/api/import', {
      method: 'POST',
      json: { libraryId: shelf(name), rows, defaultType },
    });
    const out = await res.json();
    if (!res.ok) throw new Error(`Import into ${name} failed: ${JSON.stringify(out)}`);
    console.log(`${name}: ${out.inserted} added, ${out.skipped} skipped`);
  }

  // Covers, in the same small batches the browser walks through.
  if (COVERS) {
    process.stdout.write('fetching covers');
    let after = 0;
    let found = 0;
    for (;;) {
      const res = await call('/api/backfill-covers', { method: 'POST', json: { after } });
      const out = await res.json();
      found += out.found;
      after = out.lastId;
      process.stdout.write('.');
      if (out.done) break;
    }
    console.log(`\n${found} covers stored`);
  }

  // One live loan and one published share, so those screens aren't empty.
  const shelves = await (await call('/libraries')).text();
  const wingspan = shelves.match(/href="\/items\/(\d+)"[^>]*>\s*Wingspan/)?.[1];
  const items = await (await call('/search?q=Wingspan')).text();
  const itemId = wingspan ?? items.match(/href="\/items\/(\d+)"/)?.[1];
  if (itemId) {
    const due = new Date(Date.now() + 12 * 86400_000).toISOString().slice(0, 10);
    await call(`/items/${itemId}/loan`, {
      method: 'POST',
      form: { borrower: 'Anjali', contact: 'next door', dueOn: due },
    });
    console.log(`lent item ${itemId} until ${due}`);
  }

  // Two links with different scopes: one slice of a shelf, one whole shelf — which is
  // also the difference between a shelf reading "1 view shared" and "Shared".
  for (const share of [
    { libraryId: String(shelf('Books')), name: 'Books I have finished', status: 'completed', sort: 'rating' },
    { libraryId: String(shelf('Vinyl')), name: 'The record shelf', sort: 'title' },
  ]) {
    await call('/shares', { method: 'POST', form: share });
    console.log(`published a share view: "${share.name}"`);
  }

  console.log(`\nDone. ${BASE} — log in as ${USERNAME} / ${PASSWORD}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

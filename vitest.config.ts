// vitest-pool-workers v0.20 replaced `defineWorkersConfig` + `test.poolOptions.workers`
// with a plain Vitest config and a `cloudflareTest()` Vite plugin carrying the same
// options. (The package ships a codemod for this, but it only handles the object form —
// ours builds migrations asynchronously first.)
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  // relative to project root, where vitest runs
  // SHIFT_DAYS=31 npm test — the suite as it will run that many days from now (`npm run test:ahead`): a test that
  // fails only because the calendar moved is found before its day. Both clocks move together, or they disagree and
  // everything fails for the wrong reason: JS's `Date` in test/clock-shift.ts, and SQLite's 'now' by rewriting
  // it in the migrations (defaults and triggers) and in every source, test and script module.
  const shift = Number(process.env.SHIFT_DAYS ?? '0') || 0;
  // 'now' only as SQLite's time value: the first argument of a date function, or strftime's second — never the word
  // in an array of page names or a ternary. No "+" on the modifier, and a backslash allowed before the bracket: a
  // test may hold such a statement as a regular expression.
  const NOW = /\b((?:date|datetime|time|julianday|unixepoch)\\?\(\s*|strftime\\?\(\s*'[^']*'\s*,\s*)'now'/g;
  const sqlShift = (text: string) => (shift ? text.replace(NOW, `$1'now', '${shift} days'`) : text);
  const migrations = (await readD1Migrations('./migrations')).map((m) => ({ ...m, queries: m.queries.map(sqlShift) }));
  const shiftSql = {
    name: 'nalanda-clock-shift',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!shift || id.includes('node_modules') || id.includes('?raw') || !/\/(src|test|scripts)\/.*\.(tsx?|mjs)$/.test(id) || !code.includes("'now'")) return null;
      return { code: sqlShift(code), map: null };
    },
  };
  return {
    // public/ is the Worker's static files, bound below as ASSETS for tests to fetch as served; Vite's own notion of a
    // publicDir would refuse to import a module from it, and test/quotes.spec.ts imports public/kindle.js, the browser's
    // Kindle parser, to run the very code the browser runs (ARCH.md §16 #77).
    publicDir: false as const,
    plugins: [
      shiftSql,
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          // Tests only: the Worker never reads its static files — Cloudflare serves them before it runs, which
          // SELF skips. Binding them lets a test fetch /sw.js or the manifest as a browser gets them, headers
          // and all, from the same asset server `wrangler dev` uses (test/pwa.spec.ts).
          assets: { directory: './public', binding: 'ASSETS' },
          bindings: {
            TEST_MIGRATIONS: migrations,
            SHIFT_DAYS: String(shift),
            SESSION_SECRET: 'test-secret-not-for-production',
            // Whatever a developer's .dev.vars holds, tests see what CI sees: none of the optional secrets.
            // A test that wants one passes it itself. (A FEDERATION_PRIVATE_KEY there turned connections
            // on for every test and failed the ones that expect an instance without them.)
            FEDERATION_PRIVATE_KEY: '',
            BGG_TOKEN: '',
            DISCOGS_TOKEN: '',
            GOOGLE_BOOKS_KEY: '',
            HOME_SHARE_TOKEN: '',
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/apply-migrations.ts', ...(shift ? ['./test/clock-shift.ts'] : [])],
      // agents' git worktrees live under .claude/ — their copies of the suite test their own code
      exclude: [...configDefaults.exclude, '.claude/**'],
    },
  };
});

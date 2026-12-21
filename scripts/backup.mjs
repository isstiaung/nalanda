// Data-only, per-table D1 backup. Whole-database export is impossible here:
// D1 refuses to export databases containing virtual tables (our FTS5 index).
// Schema is NOT backed up — it lives in migrations/. Restore = apply migrations,
// then execute each file in TABLE order (items inserts rebuild FTS via triggers).
// See runbooks/backup-and-restore.md.
//
//   node scripts/backup.mjs           # production (--remote)
//   node scripts/backup.mjs --local   # local dev database
//   … --tables-only                   # not the covers and fonts in the bucket
//
// After the tables, the covers and display fonts they name are fetched into backups/objects/, only those not there
// yet (scripts/backup-objects.mjs, ARCH.md §16 #127).
//
// Production is reached through a copy of the config holding the real database id (scripts/remote-config.mjs),
// deleted when the backup ends, however it ends.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { OBJECTS_DIR, backupObjects, reportObjects } from './backup-objects.mjs';
import { backupDir } from './backup-dir.mjs';
import { DATABASE, removeRemoteConfig, writeRemoteConfig } from './remote-config.mjs';

// FK-safe restore order. login_attempts and kosync_attempts (§16 #116) (transient) and d1_migrations
// (recreated by `wrangler d1 migrations apply`) are deliberately excluded.
// federation_seen and connection_push_counts are left out on purpose: replay and rate bookkeeping that's
// worthless within a day. So is import_in_progress, which only ever holds a row inside an import's batch. And so is
// sessions (ARCH.md §16 #98): a restore signs out every device signed in since, and each signs in again with its password.
// And device_pairings (§16 #99): a request to sign a device in lives five minutes. The federation private key isn't
// data at all — it's a secret.
export const TABLES = [
  'users',
  'acting', // the writing member's marker (ARCH.md §16 #84): empty between batches, listed so the backup names every table
  'api_tokens', // members' read-only API tokens, as hashes (ARCH.md §16 #88): after users
  'kosync_devices', // members' KOReader devices, their passwords as hashes (ARCH.md §16 #116): after users
  'account_links', // one-time invite and reset links, as hashes (ARCH.md §16 #97): after users. An invite's row is also
  // what says an account never joined, so a restore keeps it
  'passkeys', // members' passkeys, public halves only (ARCH.md §16 #131): after users. Good on a copy at the same address
  'recovery_codes', // admins' recovery codes, as hashes (ARCH.md §16 #100): after users. A restore keeps them, so an admin
  // locked out of a restored copy still has the way back in
  'libraries',
  'shares',
  'saved_views', // a shelf's named filter sets (ARCH.md §16 #81): after libraries and users, which it references
  'site_settings',
  'custom_fields', // the household's custom fields (ARCH.md §16 #95): their values ride on items, keyed by these ids
  'translations', // the household's own interface translations (ARCH.md §16 #93): no references
  'display_fonts', // the household's display fonts (ARCH.md §16 #96): no references; the files themselves are in R2, and in backups/objects/
  'series', // before items, which reference it (§16 #52)
  'items',
  'editions', // "also held as" lines (ARCH.md §16 #75): after items, which they reference
  'reads', // after items, before reading_progress, which references it
  'reading_progress', // after items, users and reads, which it references
  'kosync_documents', // the books members' KOReaders reported, and what each is linked to (§16 #116): after items and users
  'reviews', // after items and users, which it references
  'plays', // after items and users, which it references (§16 #54)
  'play_players', // after plays and users, which it references (§16 #108)
  'reading_goals', // after users, which it references; before member_activity, which references it (§16 #49)
  'wants', // after items and users, which it references (§16 #53)
  'purchase_links', // after items
  'tags',
  'item_tags',
  'loans',
  'borrows', // borrowed from people not on Nalanda (ARCH.md §16 #82): after items, which it references
  'item_history', // changes to items' own fields (ARCH.md §16 #84): after items and users
  'federation_settings',
  'connection_invites', // before connections, which reference it
  'connections',
  'connection_views',
  'activity_log',
  'member_activity', // after items, reads, reviews and reading_progress, which it references (§16 #45)
  'feed_subscriptions', // after connections
  'remote_activities', // after feed_subscriptions
  'comments',
  'outbox',
  'borrow_requests',
  'connection_loans', // after loans and borrow_requests
  'borrowed_items',
  'recommendations', // after connections, items and users, which it references (§16 #58)
  'notifications',
  'quotes', // quotes and highlights (ARCH.md §16 #77): after items and users, which they reference
  'trash', // deleted items waiting to be restored (ARCH.md §16 #74): no references, so last is fine
];

// D1's export API fails transiently now and then ("createMultipartUpload: internal error"), so each table
// gets a few tries, further apart each time.
const RETRY_PAUSES_MS = [5_000, 15_000];

const local = process.argv.includes('--local');

if (!local) {
  // wrangler asks before every remote export. Asked once here instead; its own prompts are skipped by
  // running it without stdin, which it treats as agreement.
  console.warn(`⚠️  Each of the ${TABLES.length} table exports makes the production database briefly unavailable to queries.`);
  if (process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    // Input closing at the prompt (Ctrl-D) rejects the question; that's a no, not a crash.
    const answer = await prompt.question('Ok to proceed? (y/N) ').then((a) => a.trim().toLowerCase(), () => '');
    prompt.close();
    if (answer !== 'y' && answer !== 'yes') {
      console.log('Nothing exported.');
      process.exit(0);
    }
  }
}

const config = local ? null : writeRemoteConfig('npm run backup');

// Ctrl-C reaches wrangler too, which stops. Noted here rather than ending this process on the spot, so the
// backup stops without retrying and the config copy is still deleted.
let interrupted = false;
process.on('SIGINT', () => {
  interrupted = true;
});

const dir = backupDir(local ? 'local' : 'remote', new Date().toISOString().slice(0, 10));
mkdirSync(dir, { recursive: true });

/** One table's export, retried after each pause in RETRY_PAUSES_MS: 'done', 'failed' or 'interrupted'. */
async function exportTable(table) {
  const args = [
    'wrangler', 'd1', 'export', DATABASE,
    local ? '--local' : '--remote',
    ...(config ? ['--config', config] : []),
    `--table=${table}`,
    '--no-schema',
    `--output=${dir}/${table}.sql`,
  ];
  const attempts = RETRY_PAUSES_MS.length + 1;
  for (let attempt = 1; ; attempt++) {
    try {
      execFileSync('npx', args, { stdio: ['ignore', 'inherit', 'inherit'] });
      return 'done';
    } catch (err) {
      if (interrupted || err.signal || err.status === 130) return 'interrupted';
      if (attempt === attempts) return 'failed';
      const pause = RETRY_PAUSES_MS[attempt - 1];
      console.warn(`\nExporting ${table} failed (attempt ${attempt} of ${attempts}); trying again in ${pause / 1000}s.`);
      await sleep(pause);
      if (interrupted) return 'interrupted';
    }
  }
}

let stopped = null;
let objects = null; // what fetching the bucket's files came to; an Error when it couldn't begin
try {
  for (const table of TABLES) {
    const outcome = await exportTable(table);
    if (outcome !== 'done') {
      stopped = { table, outcome };
      break;
    }
  }
  if (!stopped && !process.argv.includes('--tables-only')) {
    objects = await backupObjects({ local }, { config, stopped: () => interrupted }).catch((err) => err);
  }
} finally {
  if (config) removeRemoteConfig();
}

if (stopped?.outcome === 'interrupted') {
  console.error(
    `\nBackup interrupted at ${stopped.table}. The tables before it are in ${dir}/, which is incomplete:\n` +
      `delete it before running the backup again, or the new one lands beside it as ${dir}-2/.`,
  );
  process.exit(130);
}
if (stopped) {
  console.error(
    `\nBackup incomplete: ${stopped.table} failed on every attempt, so the tables after it weren't exported.\n` +
      `The ones before it are in ${dir}/, which is incomplete: delete it, then try again in a few minutes.`,
  );
  process.exit(1);
}

console.log(`\nTables written to ${dir}/`);
console.log(`Restore: apply migrations to the target db, then execute in order: ${TABLES.join(' → ')}`);
if (objects) {
  // the tables above are whole whatever happened here, and the next run fetches only what is still missing
  const again = `The tables are backed up; the covers and fonts are not all. Run it again to fetch the rest (this makes a new ${local ? 'local' : 'remote'} folder too).`;
  if (objects instanceof Error) {
    console.error(`\nCouldn't list the covers and fonts: ${objects.message}\n${again}`);
    process.exit(1);
  }
  console.log(`Covers and fonts: ${objects.fetched} new in ${OBJECTS_DIR}/ (npm run restore:objects puts them back)`);
  if (!reportObjects(objects) || objects.interrupted) {
    console.error(`\n${again}`);
    process.exit(objects.interrupted ? 130 : 1);
  }
}

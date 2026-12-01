// Migrations are additive only, from 0063 on (ARCH.md §16 #102): a household's fork applies a release's migrations the
// moment it presses Sync fork, unattended, usually with no backup taken — so a migration adds, and never removes or
// rewrites. Everything up to 0062 (released by 1.10.0) is as it was.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

/**
 * The migrations from before the rule, by name — the whole name, never its number alone: a new file numbered under
 * 0063 (`0062b_cleanup.sql`, `0010_late.sql`) is one no instance has applied, wrangler applies whatever its table
 * doesn't list, and a cutoff by number would wave it through unread. Frozen: nothing is ever added here.
 */
const LEGACY: ReadonlySet<string> = new Set([
  '0000_rapid_winter_soldier.sql',
  '0001_fts.sql',
  '0002_thick_doctor_doom.sql',
  '0003_share-views-backfill.sql',
  '0004_backfill-shelf-share-tokens.sql',
  '0005_connections-identity.sql',
  '0006_connections-feed.sql',
  '0007_connections-activity-triggers.sql',
  '0008_connections-comments.sql',
  '0009_connections-borrowing.sql',
  '0010_connections-return-notices.sql',
  '0011_share-tags.sql',
  '0012_reading-progress.sql',
  '0013_site-settings.sql',
  '0014_progress-activity.sql',
  '0015_progress-activity-trigger.sql',
  '0016_notifications.sql',
  '0017_notifications-drop-time-markers.sql',
  '0018_notifications-seen-ids.sql',
  '0019_remote-activities-autoincrement.sql',
  '0020_import-in-progress.sql',
  '0021_activity-dating.sql',
  '0022_reads.sql',
  '0023_reads-backfill.sql',
  '0024_per-member.sql',
  '0025_per-member-backfill.sql',
  '0026_member-names.sql',
  '0027_member-activity-triggers.sql',
  '0028_session-key.sql',
  '0029_session-key-backfill.sql',
  '0030_plays.sql',
  '0031_location.sql',
  '0032_location-fts.sql',
  '0033_series.sql',
  '0034_vinyl-condition.sql',
  '0035_reading-goals.sql',
  '0036_goal-activity.sql',
  '0037_want-to-read.sql',
  '0038_recommendations.sql',
  '0039_purchase-price.sql',
  '0040_query-indexes.sql',
  '0041_session-generation.sql',
  '0042_item-trash.sql',
  '0043_formats-and-editions.sql',
  '0044_language-and-original-title.sql',
  '0045_original-title-fts.sql',
  '0046_quotes.sql',
  '0047_saved-views.sql',
  '0048_borrows.sql',
  '0049_item-history.sql',
  '0050_item-history-triggers.sql',
  '0051_api-tokens.sql',
  '0052_import-date-added.sql',
  '0053_login-attempts-username.sql',
  '0054_fts-update-columns.sql',
  '0055_custom-fields.sql',
  '0056_item-history-custom.sql',
  '0057_interface-language.sql',
  '0058_display-fonts.sql',
  '0059_account-links.sql',
  '0060_sessions.sql',
  '0061_device-pairing.sql',
  '0062_recovery-codes.sql',
]);

/** Whether a migration is held to the rule: every file but the 63 from before it. */
export const isChecked = (name: string): boolean => !LEGACY.has(name);

/** Migrations let past the rule, each with the decision that allows it: none. */
const EXCEPTIONS: Record<string, string> = {};

/**
 * The full-text indexes: each holds only a copy of the items' text, dropped and rebuilt in one migration. By name — a
 * suffix would let an ordinary table called `…_fts` be dropped with what it holds.
 */
const FTS_TABLES: ReadonlySet<string> = new Set(['items_fts']);

/** A name as SQLite lets it be quoted — bare, or in backticks, double quotes, brackets or single quotes — after an optional schema. */
const NAME = String.raw`(?:\w+\s*\.\s*)?[\`"\['"]?(\w+)[\`"\]'"]?`;
const DROP_TABLE = new RegExp(String.raw`^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${NAME}`, 'i');
const ADD_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+ADD\b`, 'i');
const INSERT_INTO = new RegExp(String.raw`^INSERT\s+INTO\s+${NAME}\s*(\([^)]*\))?`, 'i');
const ANY_INSERT = new RegExp(String.raw`^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+${NAME}`, 'i');
const TRIGGER_ON = new RegExp(String.raw`^CREATE\s+TRIGGER\b[\s\S]*?\bON\s+${NAME}([\s\S]*)$`, 'i');

const bare = (statement: string) => statement.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();

/**
 * What a statement does that a migration may not — '' when it only adds. A list of what is allowed, never of what is
 * not: a statement no line here knows (`WITH … DELETE`, `PRAGMA`, `VACUUM`, `ATTACH`, an `ALTER TABLE … DROP` without
 * its `COLUMN`) is refused for being unknown, where a list of forbidden openings let each of those through. A
 * trigger's body is code for later, not a change now (`firedBy()` holds the one way it runs in its own migration).
 */
export function notAdditive(statement: string): string {
  const sql = bare(statement);
  if (/^CREATE\s+TRIGGER\b/i.test(sql)) return '';
  if (/\bRENAME\b/i.test(sql)) return 'renames';
  if (/^CREATE\s+(?:VIRTUAL\s+TABLE|TABLE|UNIQUE\s+INDEX|INDEX|VIEW)\b/i.test(sql)) return '';
  if (/^DROP\s+(?:INDEX|TRIGGER|VIEW)\b/i.test(sql)) return ''; // they hold no data of their own
  const drop = DROP_TABLE.exec(sql);
  if (drop) return FTS_TABLES.has(drop[1]!.toLowerCase()) ? '' : `drops the table ${drop[1]}`;
  if (/^ALTER\s+TABLE\b/i.test(sql)) {
    if (/\bDROP\b/i.test(sql)) return 'drops a column';
    return ADD_COLUMN.test(sql) ? '' : 'alters a table other than by adding a column';
  }
  if (/^DELETE\s+FROM\b/i.test(sql)) return 'deletes rows';
  if (/^UPDATE\b/i.test(sql)) return 'updates rows';
  if (/^(?:REPLACE\s+INTO|INSERT\s+OR\s+REPLACE)\b/i.test(sql)) return 'replaces rows';
  const insert = INSERT_INTO.exec(sql);
  if (insert) {
    if (/\bDO\s+UPDATE\b/i.test(sql)) return 'updates rows';
    // an FTS5 command is an insert into the column named for its table: 'rebuild' puts the copy back, 'delete-all' and
    // 'delete' take it away
    const firstColumn = /^\(\s*[`"['"]?(\w+)/.exec(insert[2] ?? '')?.[1]?.toLowerCase();
    if (firstColumn === insert[1]!.toLowerCase() && !/\bVALUES\s*\(\s*'rebuild'\s*\)\s*;?$/i.test(sql)) return 'runs a full-text command other than rebuild';
    return '';
  }
  return `is not a statement that only adds — ${sql.split(/\s+/).slice(0, 2).join(' ')}`;
}

/**
 * The one way a trigger's body runs in the migration that makes it: an insert, later in the same file, into the table
 * the trigger watches. A trigger that deletes, updates or replaces, fired that way, is a `DELETE` in three statements.
 * What such a migration does, or '' when it doesn't.
 */
export function firedBy(queries: readonly string[]): string {
  const armed = new Set<string>();
  for (const query of queries) {
    const sql = bare(query);
    const trigger = TRIGGER_ON.exec(sql);
    if (trigger) {
      if (/\b(?:DELETE|UPDATE|REPLACE|DROP)\b/i.test(trigger[2]!)) armed.add(trigger[1]!.toLowerCase());
      continue;
    }
    const insert = ANY_INSERT.exec(sql);
    if (insert && armed.has(insert[1]!.toLowerCase())) return `inserts into ${insert[1]}, firing a trigger this migration made that removes or rewrites`;
  }
  return '';
}

describe('migrations from 0063 on', () => {
  it('only add: no table or column dropped, nothing renamed, no row updated, deleted or replaced', () => {
    const found: string[] = [];
    for (const migration of env.TEST_MIGRATIONS) {
      if (!isChecked(migration.name) || EXCEPTIONS[migration.name]) continue;
      for (const query of migration.queries) {
        const why = notAdditive(query);
        if (why) found.push(`${migration.name}: ${why} — ${query.slice(0, 80)}`);
      }
      const fired = firedBy(migration.queries);
      if (fired) found.push(`${migration.name}: ${fired}`);
    }
    expect(found).toEqual([]);
  });

  it('are every file but the 63 from before the rule, whatever number a new file takes', () => {
    expect(LEGACY.size).toBe(63);
    const names = env.TEST_MIGRATIONS.map((m) => m.name);
    expect(names.filter((name) => !isChecked(name)).length).toBe(63);
    expect(isChecked('0063_play-players.sql')).toBe(true);
    expect(isChecked('0062_recovery-codes.sql')).toBe(false);
    // a new file can't hide under an old number: only the frozen names are let past
    for (const sneaked of ['0062b_cleanup.sql', '0010_late.sql', '0000_first.sql', '0062_recovery-codes-2.sql']) {
      expect(isChecked(sneaked), sneaked).toBe(true);
    }
  });
});

describe('the rule', () => {
  it('lets through what only adds', () => {
    for (const ok of [
      'CREATE TABLE `shelf_notes` (`id` integer PRIMARY KEY)',
      'ALTER TABLE `items` ADD `subtitle` text',
      "ALTER TABLE `items` ADD `kept` integer DEFAULT 0 NOT NULL",
      'ALTER TABLE items ADD COLUMN subtitle text',
      'CREATE INDEX `idx_items_subtitle` ON `items` (`subtitle`)',
      'CREATE UNIQUE INDEX `idx_shelf_notes` ON `shelf_notes` (`id`)',
      'CREATE VIRTUAL TABLE items_fts USING fts5(title)',
      'DROP INDEX IF EXISTS `idx_items_subtitle`',
      'DROP TRIGGER IF EXISTS `items_fts_au`',
      'DROP TABLE IF EXISTS `items_fts`',
      "INSERT INTO items_fts(items_fts) VALUES('rebuild')",
      'INSERT INTO `shelf_notes` (`id`) SELECT id FROM libraries',
      'INSERT INTO `site_settings` (`id`) VALUES (1) ON CONFLICT DO NOTHING',
      'CREATE TRIGGER t AFTER UPDATE ON items BEGIN UPDATE items SET updated_at = 1 WHERE id = new.id; END',
    ]) {
      expect(notAdditive(ok), ok).toBe('');
    }
  });

  it('stops what removes or rewrites — a drizzle table rebuild included', () => {
    for (const [bad, why] of [
      ['DROP TABLE `items`', 'drops the table items'],
      ['DROP TABLE IF EXISTS `loans`', 'drops the table loans'],
      ['ALTER TABLE `items` DROP COLUMN `notes`', 'drops a column'],
      ['ALTER TABLE `__new_items` RENAME TO `items`', 'renames'],
      ['ALTER TABLE `items` RENAME COLUMN `notes` TO `memo`', 'renames'],
      ['DELETE FROM `login_attempts`', 'deletes rows'],
      ["UPDATE `items` SET `status` = 'completed'", 'updates rows'],
      ["-- a comment first\nUPDATE items SET status = 'x'", 'updates rows'],
      ['INSERT OR REPLACE INTO `site_settings` (`id`) VALUES (1)', 'replaces rows'],
      ['REPLACE INTO `site_settings` (`id`) VALUES (1)', 'replaces rows'],
    ] as const) {
      expect(notAdditive(bad), bad).toBe(why);
    }
  });

  // Each of these passed while the rule listed what was forbidden by how a statement opens — and the upsert, the
  // WITH … DELETE, the bracketed DROP TABLE, the DROP without COLUMN and 'delete-all' each ran against a test database
  // and did what they say. The rule now lists what is allowed.
  it('stops the forms a list of forbidden openings let through', () => {
    for (const [bad, why] of [
      ["INSERT INTO users (id, username) SELECT id, username FROM users WHERE true ON CONFLICT (id) DO UPDATE SET role = 'admin'", 'updates rows'],
      ['WITH gone AS (SELECT id FROM users) DELETE FROM users WHERE id IN (SELECT id FROM gone)', 'is not a statement that only adds — WITH gone'],
      ['WITH x AS (SELECT 1) UPDATE items SET notes = NULL', 'is not a statement that only adds — WITH x'],
      ['WITH a AS (SELECT 1) REPLACE INTO users (id) VALUES (1)', 'is not a statement that only adds — WITH a'],
      ['DROP TABLE [trash]', 'drops the table trash'],
      ["DROP TABLE 'items'", 'drops the table items'],
      ['DROP TABLE main.items', 'drops the table items'],
      ['ALTER TABLE quotes DROP `page`', 'drops a column'],
      ['DROP TABLE users_fts', 'drops the table users_fts'],
      ["INSERT INTO items_fts(items_fts) VALUES('delete-all')", 'runs a full-text command other than rebuild'],
      ["INSERT INTO items_fts(items_fts, rowid, title) VALUES('delete', 1, 'x')", 'runs a full-text command other than rebuild'],
      ['PRAGMA foreign_keys = OFF', 'is not a statement that only adds — PRAGMA foreign_keys'],
      ['PRAGMA writable_schema = 1', 'is not a statement that only adds — PRAGMA writable_schema'],
      ['VACUUM', 'is not a statement that only adds — VACUUM'],
      ["ATTACH DATABASE 'x' AS y", 'is not a statement that only adds — ATTACH DATABASE'],
      ['INSERT OR IGNORE INTO t (id) VALUES (1)', 'is not a statement that only adds — INSERT OR'],
    ] as const) {
      expect(notAdditive(bad), bad).toBe(why);
    }
  });

  it('stops a trigger made to be fired by its own migration', () => {
    expect(
      firedBy([
        'CREATE TABLE shelf_new (id integer PRIMARY KEY)',
        'CREATE TRIGGER wipe AFTER INSERT ON shelf_new BEGIN DELETE FROM tags; END',
        'INSERT INTO shelf_new (id) VALUES (1)',
      ]),
    ).toBe('inserts into shelf_new, firing a trigger this migration made that removes or rewrites');
    // the full-text index's own triggers watch items and the rebuild inserts into the index: nothing is fired
    expect(
      firedBy([
        "CREATE TRIGGER items_fts_ad AFTER DELETE ON items BEGIN INSERT INTO items_fts(items_fts, rowid, title) VALUES('delete', old.id, old.title); END",
        'CREATE TRIGGER items_touch AFTER UPDATE ON items BEGIN UPDATE items SET updated_at = 1 WHERE id = new.id; END',
        "INSERT INTO items_fts(items_fts) VALUES('rebuild')",
      ]),
    ).toBe('');
    // and a trigger that only adds may be fired
    expect(firedBy(['CREATE TRIGGER log AFTER INSERT ON a BEGIN INSERT INTO b (id) VALUES (new.id); END', 'INSERT INTO a (id) VALUES (1)'])).toBe('');
  });
});

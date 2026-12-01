// Site settings, the interface language and the household's display fonts — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { asc, eq, sql, type SQL } from 'drizzle-orm';
import { DEFAULT_LANGUAGE, isLanguageCode } from '../../lib/language';
import { displayFaceOf, type DisplayFace } from '../../lib/fonts';
import { locales, parseTranslation, type Locale, type Overrides } from '../../i18n';
import * as s from '../schema';
import type { CustomField, FontFormat, Share } from '../schema';
import { db } from './core';
import { MEMBER_ACTIVITY_COLUMNS, type PendingLink } from './accounts';

// ---------- the interface language (ARCH.md §16 #93) ----------

/** The shipped locales as a SQL list, so the resolution below says what resolveLocale() says. */
export const shippedLocales = () => sql.join(locales.map((l) => sql`${l}`), sql`, `);

/**
 * A household translation's strings, parsed and kept only where they would be kept on import — a row written by an
 * older version, or by hand, is read by today's rule. Null when there is nothing to override with.
 */
export function overridesOf(row: { locale: string; strings: string } | undefined): Overrides | null {
  if (!row) return null;
  try {
    const parsed = parseTranslation(JSON.parse(row.strings));
    return parsed && parsed.kept > 0 ? parsed.strings : null;
  } catch {
    return null;
  }
}

// ---------- signing in a device from another (ARCH.md §16 #99) ----------

/** The display font row for a locale resolved in SQL (§16 #96): the one statement every page's batch adds for it. */
export const displayFontFor = (dbi: ReturnType<typeof db>, locale: SQL) =>
  dbi
    .select({ locale: s.displayFonts.locale, key: s.displayFonts.key, format: s.displayFonts.format })
    .from(s.displayFonts)
    .where(eq(s.displayFonts.locale, locale));

/**
 * What a page with no session renders in (§16 #93) — the login page, setup, a share page: the household's default
 * language and its own translation for the locale that gives, one call.
 */
export async function householdLocale(d1: D1Database): Promise<{ language: string; translation: Overrides | null; font: DisplayFace | null }> {
  const dbi = db(d1);
  const resolved = sql`coalesce((SELECT CASE WHEN language IN (${shippedLocales()}) THEN language ELSE ${'en'} END FROM site_settings WHERE id = 1), ${'en'})`;
  const [settings, rows, fonts] = await dbi.batch([
    dbi.select({ language: s.siteSettings.language }).from(s.siteSettings).where(eq(s.siteSettings.id, 1)),
    dbi.select({ locale: s.translations.locale, strings: s.translations.strings }).from(s.translations).where(eq(s.translations.locale, resolved)),
    displayFontFor(dbi, resolved), // and the household's display font for it (§16 #96)
  ]);
  const language = settings[0]?.language;
  return { language: isLanguageCode(language) ? language : DEFAULT_LANGUAGE, translation: overridesOf(rows[0]), font: displayFaceOf(fonts[0]) };
}

/**
 * A share link's row and what its public pages render in (§16 #93), in the one call the share routes already made
 * for the row: the household's language and its translation for the locale that gives — never a member's choice.
 */
export async function shareWithLocale(
  d1: D1Database,
  token: string,
): Promise<{ share: Share | null; language: string; translation: Overrides | null; font: DisplayFace | null; settings: SiteSettings }> {
  const dbi = db(d1);
  const resolved = sql`coalesce((SELECT CASE WHEN language IN (${shippedLocales()}) THEN language ELSE ${'en'} END FROM site_settings WHERE id = 1), ${'en'})`;
  const [shares, settings, rows, fonts] = await dbi.batch([
    dbi.select().from(s.shares).where(eq(s.shares.token, token || '\u0000')), // '' names no link; the bind keeps the batch's shape
    // the whole row, in the statement that read its language: the switches a share page asks about (§16 #113) cost no call more
    dbi.select().from(s.siteSettings).where(eq(s.siteSettings.id, 1)),
    dbi.select({ locale: s.translations.locale, strings: s.translations.strings }).from(s.translations).where(eq(s.translations.locale, resolved)),
    displayFontFor(dbi, resolved), // and the household's display font for it (§16 #96)
  ]);
  const language = settings[0]?.language;
  return {
    share: token ? (shares[0] ?? null) : null,
    language: isLanguageCode(language) ? language : DEFAULT_LANGUAGE,
    translation: overridesOf(rows[0]),
    font: displayFaceOf(fonts[0]),
    settings: settingsOf(settings[0]),
  };
}

/** A household display font as Members lists it (§16 #96): whose language, the file's name, its size and when. */
export type DisplayFontRow = { locale: string; name: string; bytes: number; uploadedAt: string };

/**
 * Everything the Members page shows beside its members, in one call: the settings, the household's custom fields
 * (§16 #95), its own interface translations (§16 #93) and its display fonts (§16 #96) — the page makes the calls it
 * made before any of them existed.
 */
export async function membersSettings(d1: D1Database): Promise<{
  settings: SiteSettings;
  customFields: CustomField[];
  translations: Array<{ locale: string; count: number; updatedAt: string }>;
  fonts: DisplayFontRow[];
  links: PendingLink[];
}> {
  const dbi = db(d1);
  const [rows, fields, trs, fonts, links] = await dbi.batch([
    dbi.select().from(s.siteSettings).where(eq(s.siteSettings.id, 1)),
    dbi.select().from(s.customFields).orderBy(asc(s.customFields.position), asc(s.customFields.id)),
    dbi.select().from(s.translations).orderBy(asc(s.translations.locale)),
    dbi
      .select({ locale: s.displayFonts.locale, name: s.displayFonts.name, bytes: s.displayFonts.bytes, uploadedAt: s.displayFonts.uploadedAt })
      .from(s.displayFonts)
      .orderBy(asc(s.displayFonts.locale)),
    // each member's link (§16 #97), so the list can say who is invited, whose reset is out — and whose has lapsed:
    // an invite past its week still marks an account that never joined, and holds no password of its own
    dbi
      .select({
        userId: s.accountLinks.userId,
        purpose: s.accountLinks.purpose,
        expiresAt: s.accountLinks.expiresAt,
        expired: sql<number>`${s.accountLinks.expiresAt} <= datetime('now')`,
      })
      .from(s.accountLinks),
  ]);
  return {
    settings: settingsOf(rows[0]),
    customFields: fields,
    translations: trs.map((r) => ({ locale: r.locale, count: Object.keys(overridesOf(r) ?? {}).length, updatedAt: r.updatedAt })),
    fonts,
    links: links.map((l) => ({ ...l, expired: !!l.expired })),
  };
}

/** The interface language a member chose on Account (§16 #93): a shipped locale, or null to follow the household's. */
export async function setUserLocale(d1: D1Database, id: number, locale: Locale | null): Promise<void> {
  await d1.prepare('UPDATE users SET locale = ?2 WHERE id = ?1').bind(id, locale).run();
}

/** The household's own translation for a locale, as the strings download merges it; null when there is none. */
export async function getTranslation(d1: D1Database, locale: Locale): Promise<Overrides | null> {
  const [row] = await db(d1).select({ locale: s.translations.locale, strings: s.translations.strings }).from(s.translations).where(eq(s.translations.locale, locale));
  return overridesOf(row);
}

/** Stores a household translation (§16 #93) — already parsed and reduced to known keys — replacing any for that locale. */
export async function setTranslation(d1: D1Database, locale: Locale, strings: Overrides): Promise<void> {
  await db(d1)
    .insert(s.translations)
    .values({ locale, strings: JSON.stringify(strings) })
    .onConflictDoUpdate({ target: s.translations.locale, set: { strings: JSON.stringify(strings), updatedAt: sql`(datetime('now'))` } });
}

export async function deleteTranslation(d1: D1Database, locale: Locale): Promise<void> {
  await db(d1).delete(s.translations).where(eq(s.translations.locale, locale));
}

// ---------- the household's display fonts (ARCH.md §16 #96) ----------

/**
 * Names a stored font as the household's display face for a locale — its object already in R2 — replacing any it
 * had. The key it replaces is read in the same batch, one transaction, so the route deletes exactly the object no row
 * names any more; null when the locale had none.
 */
export async function setDisplayFont(
  d1: D1Database,
  values: { locale: Locale; key: string; format: FontFormat; name: string; bytes: number },
): Promise<{ before: string | null }> {
  const dbi = db(d1);
  const { key, format, name, bytes } = values;
  const [was] = await dbi.batch([
    dbi.select({ key: s.displayFonts.key }).from(s.displayFonts).where(eq(s.displayFonts.locale, values.locale)),
    dbi
      .insert(s.displayFonts)
      .values(values)
      .onConflictDoUpdate({ target: s.displayFonts.locale, set: { key, format, name, bytes, uploadedAt: sql`(datetime('now'))` } }),
  ]);
  return { before: was[0]?.key ?? null };
}

/** Removes a locale's display font; the key its object was under, for the route to delete next, or null. */
export async function deleteDisplayFont(d1: D1Database, locale: Locale): Promise<string | null> {
  const [row] = await db(d1).delete(s.displayFonts).where(eq(s.displayFonts.locale, locale)).returning({ key: s.displayFonts.key });
  return row?.key ?? null;
}

// ---------- site settings ----------

export type SiteSettings = {
  progressOnShares: boolean;
  progressToConnections: boolean;
  namesOnShares: boolean; // §16 #45 — members' display names, ratings and reviews on share pages
  namesToConnections: boolean; // §16 #45 — per-person feed entries and reviews, with display names, to connections
  goalsToConnections: boolean; // §16 #49 — members' reading goals as per-person entries; only while namesToConnections
  reviewsOnShares: boolean; // §16 #113 — a share link's Ratings and reviews page and feeds; off for every instance until an admin says
  nowOnShares: boolean; // §16 #114 — a share link's Reading now page; off for every instance until an admin says
  yearOnShares: boolean; // §16 #115 — a share link's Year in review pages; off likewise
  goalsOnShares: boolean; // §16 #115 — members' reading goals on them, by display name; only while yearOnShares and namesOnShares
  currency: string | null; // §16 #61 — the household's ISO 4217 code, what purchase prices are entered in; null until an admin sets it
  language: string; // §16 #76 — the household's default language, ISO 639-1: what an added item takes unless told otherwise
};

/**
 * What a new instance starts with (§16 #49): names on share pages and to connections, and goals to connections, on;
 * progress on share pages off, and progress to connections on. An instance that had members before reading goals never uses
 * these: migration 0036 pinned its row to what it had — every switch as it was, goals off — so upgrading changes
 * nothing it shows anyone.
 */
export const SITE_DEFAULTS: SiteSettings = {
  progressOnShares: false,
  progressToConnections: true,
  namesOnShares: true,
  namesToConnections: true,
  goalsToConnections: true,
  reviewsOnShares: false,
  nowOnShares: false,
  yearOnShares: false,
  goalsOnShares: false,
  currency: null,
  language: DEFAULT_LANGUAGE,
};

/** One row, id 1. Absent means defaults — only ever on a new instance — so it needs no setup step. */
export async function getSiteSettings(d1: D1Database): Promise<SiteSettings> {
  const [row] = await db(d1).select().from(s.siteSettings).where(eq(s.siteSettings.id, 1));
  return settingsOf(row);
}

/**
 * The settings a row holds — the one place that reads the row, so every reader (getSiteSettings, the add path's
 * getLibraryAndSettings) says the same thing, and a setting added later is mapped once or not at all.
 */
export function settingsOf(row: typeof s.siteSettings.$inferSelect | undefined): SiteSettings {
  return row
    ? {
        progressOnShares: row.progressOnShares,
        progressToConnections: row.progressToConnections,
        namesOnShares: row.namesOnShares,
        namesToConnections: row.namesToConnections,
        goalsToConnections: row.goalsToConnections,
        reviewsOnShares: row.reviewsOnShares,
        nowOnShares: row.nowOnShares,
        yearOnShares: row.yearOnShares,
        goalsOnShares: row.goalsOnShares,
        currency: row.currency,
        language: isLanguageCode(row.language) ? row.language : DEFAULT_LANGUAGE,
      }
    : { ...SITE_DEFAULTS };
}

/**
 * Switches goals to connections on or off (§16 #49), and — only when that changes it — gives every goal entry a new
 * id, in the same batch. Off, the removal check withdraws them at each connection's next check; on again, the new ids
 * sit past every connection's cursor, so they are pulled again rather than waiting behind it forever.
 */
export async function setGoalsToConnections(d1: D1Database, on: boolean): Promise<void> {
  const d = SITE_DEFAULTS;
  await d1.batch([
    d1
      .prepare(
        `INSERT OR REPLACE INTO member_activity (${MEMBER_ACTIVITY_COLUMNS})
         SELECT ${MEMBER_ACTIVITY_COLUMNS} FROM member_activity
         WHERE goal_id IS NOT NULL AND coalesce((SELECT goals_to_connections FROM site_settings WHERE id = 1), ?2) IS NOT ?1 ORDER BY id`,
      )
      .bind(on ? 1 : 0, d.goalsToConnections ? 1 : 0),
    d1
      .prepare(
        `INSERT INTO site_settings (id, progress_on_shares, progress_to_connections, names_on_shares, names_to_connections, goals_to_connections)
         VALUES (1, ?2, ?3, ?4, ?5, ?1)
         ON CONFLICT (id) DO UPDATE SET goals_to_connections = ?1, updated_at = datetime('now')`,
      )
      .bind(on ? 1 : 0, d.progressOnShares ? 1 : 0, d.progressToConnections ? 1 : 0, d.namesOnShares ? 1 : 0, d.namesToConnections ? 1 : 0),
  ]);
}

export async function updateSiteSettings(d1: D1Database, patch: Partial<SiteSettings>): Promise<void> {
  await db(d1)
    .insert(s.siteSettings)
    .values({ id: 1, ...SITE_DEFAULTS, ...patch })
    .onConflictDoUpdate({ target: s.siteSettings.id, set: { ...patch, updatedAt: sql`(datetime('now'))` } });
}

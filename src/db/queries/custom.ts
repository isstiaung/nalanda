// The household's custom fields — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { CUSTOM_FIELD_LIMIT } from '../../lib/custom';
import type { CustomField, CustomKind } from '../schema';
import { asWriter, type Writer } from './items';

// ---------- the household's custom fields (ARCH.md §16 #95) ----------

export const CUSTOM_FIELD_COLUMNS = 'id, name, kind, position, on_shares AS onShares, created_at AS createdAt';

/** A custom_fields row as D1 hands it back: `onShares` an integer. */
type CustomFieldRow = Omit<CustomField, 'onShares'> & { onShares: number };

/** Every field, in the order the forms and pages show them, as a statement for a page's batch. */
export const customFieldsStatement = (d1: D1Database) => d1.prepare(`SELECT ${CUSTOM_FIELD_COLUMNS} FROM custom_fields ORDER BY position, id`);

export const customFieldsOf = (res: D1Result | undefined): CustomField[] =>
  ((res?.results ?? []) as CustomFieldRow[]).map((r) => ({ ...r, onShares: !!r.onShares }));

export async function listCustomFields(d1: D1Database): Promise<CustomField[]> {
  return customFieldsOf(await customFieldsStatement(d1).all());
}

/**
 * Adds a field, after the others. The cap (CUSTOM_FIELD_LIMIT) and the name's uniqueness, case aside, are checked in
 * the statement itself, so two admins adding at once can't make an eleventh or two of one name; refused, it says
 * which — and the unique index on lower(name) stands behind it.
 */
export async function createCustomField(
  d1: D1Database,
  draft: { name: string; kind: CustomKind; onShares: boolean },
): Promise<'created' | 'full' | 'taken'> {
  const res = await d1
    .prepare(
      `INSERT INTO custom_fields (name, kind, on_shares, position)
       SELECT ?1, ?2, ?3, coalesce((SELECT max(position) FROM custom_fields), 0) + 1
       WHERE (SELECT count(*) FROM custom_fields) < ${CUSTOM_FIELD_LIMIT}
         AND NOT EXISTS (SELECT 1 FROM custom_fields WHERE lower(name) = lower(?1))`,
    )
    .bind(draft.name, draft.kind, draft.onShares ? 1 : 0)
    .run();
  if (res.meta.changes > 0) return 'created';
  const n = await d1.prepare('SELECT count(*) AS n FROM custom_fields').first<{ n: number }>();
  return (n?.n ?? 0) >= CUSTOM_FIELD_LIMIT ? 'full' : 'taken';
}

/** Renames a field and sets its share switch — the name still unique, case aside, checked in the statement. Its kind never changes: the values already hold it. */
export async function updateCustomField(d1: D1Database, id: number, draft: { name: string; onShares: boolean }): Promise<'updated' | 'taken' | 'gone'> {
  const res = await d1
    .prepare(
      `UPDATE custom_fields SET name = ?2, on_shares = ?3
       WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM custom_fields WHERE lower(name) = lower(?2) AND id <> ?1)`,
    )
    .bind(id, draft.name, draft.onShares ? 1 : 0)
    .run();
  if (res.meta.changes > 0) return 'updated';
  const row = await d1.prepare('SELECT 1 FROM custom_fields WHERE id = ?1').bind(id).first();
  return row ? 'taken' : 'gone';
}

/**
 * Deletes a field and strips its key from every item's `custom` in the same batch (§16 #95): the values go with the
 * field, as the confirm says, and nothing is left for a later field to inherit (ids aren't reused either). `who` is
 * named in each item's history, since every item that held a value changes. False when there was no such field.
 */
export async function deleteCustomField(d1: D1Database, id: number, who?: Writer): Promise<boolean> {
  const path = `$."${id}"`;
  const results = await d1.batch(
    asWriter(d1, who, [
      d1.prepare(`UPDATE items SET custom = json_remove(custom, ?1) WHERE json_valid(custom) AND json_type(custom, ?1) IS NOT NULL`).bind(path),
      d1.prepare('DELETE FROM custom_fields WHERE id = ?1').bind(id),
    ]),
  );
  return (results[who ? 2 : 1]?.meta.changes ?? 0) > 0;
}

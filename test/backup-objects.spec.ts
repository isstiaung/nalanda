// The bucket's half of a backup (ARCH.md §16 #127): which files are fetched, and the type each is restored with.
import { env } from 'cloudflare:test';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { KEYS_SQL, OBJECT_KEY, contentTypeOf } from '../scripts/object-keys.mjs';
import * as schema from '../src/db/schema';
import { sniffImageType } from '../src/lib/covers';
import { FONT_TYPES, sniffFontType } from '../src/lib/fonts';

const bytes = (...parts: Array<string | number[]>) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe('the files a backup fetches', () => {
  it('are the covers of items and of the trash, and the display fonts — each once', async () => {
    const [shared, own, trashed, font] = [1, 2, 3, 4].map((n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`);
    const lib = await env.DB.prepare("INSERT INTO libraries (name) VALUES ('Backup') RETURNING id").first<{ id: number }>();
    const add = (title: string, key: string | null) =>
      env.DB.prepare("INSERT INTO items (library_id, media_type, title, cover_key) VALUES (?1, 'book', ?2, ?3)").bind(lib!.id, title, key);
    await env.DB.batch([
      add('One', shared!),
      add('Two', shared!),
      add('Three', own!),
      add('No cover', null),
      env.DB.prepare("INSERT INTO trash (item_id, media_type, title, cover_key, payload) VALUES (9, 'book', 'Gone', ?1, '{}')").bind(trashed),
      env.DB.prepare("INSERT INTO display_fonts (locale, key, format, name, bytes) VALUES ('ta', ?1, 'woff2', 'a.woff2', 2000)").bind(font),
    ]);
    const { results } = await env.DB.prepare(KEYS_SQL).all<{ key: string }>();
    expect(results.map((r) => r.key).sort()).toEqual([shared, own, trashed, font]);
    expect(results.every((r) => OBJECT_KEY.test(r.key))).toBe(true);
  });

  it('come from every table with a cover key of ours: a new one has to be placed', () => {
    const tables = (Object.values(schema) as unknown[]).filter((t): t is SQLiteTable => is(t, SQLiteTable));
    const withCover = tables.filter((t) => Object.values(getTableColumns(t)).some((c) => c.name === 'cover_key')).map((t) => getTableName(t));
    // the last three name files in a connected household's bucket
    expect(withCover.sort()).toEqual(['borrow_requests', 'borrowed_items', 'items', 'recommendations', 'trash']);
  });

  it('are never named by anything but a UUID', () => {
    for (const key of ['../../etc/passwd', 'a.part', '', 'AAAAAAAA-0000-4000-8000-000000000000/x']) expect(OBJECT_KEY.test(key)).toBe(false);
  });
});

describe('the type a file is restored with', () => {
  const samples = [
    bytes([0xff, 0xd8, 0xff, 0xe0]),
    bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a]),
    bytes('GIF89a'),
    bytes('RIFF', [0, 0, 0, 0], 'WEBP'),
    bytes([0, 0, 0, 0x20], 'ftypavif'),
    bytes('wOF2'),
    bytes('wOFF'),
    bytes([0, 1, 0, 0]),
    bytes('OTTO'),
    bytes('<svg xmlns="http://www.w3.org/2000/svg">'),
    bytes('RIFF', [0, 0, 0, 0], 'WAVE'),
    bytes([]),
  ];
  it('is the one the app itself reads from the same bytes', () => {
    for (const sample of samples) {
      const font = sniffFontType(sample);
      expect(contentTypeOf(sample)).toBe(sniffImageType(sample) ?? (font ? FONT_TYPES[font] : null));
    }
  });
});

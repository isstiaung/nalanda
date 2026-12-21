// What a backup of the bucket needs to know (scripts/backup-objects.mjs), apart from any I/O so a test holds it to the
// app's own rules (test/backup-objects.spec.ts): which stored files the database names, and each file's type.

/** Every key the database points at in this instance's own bucket: items' covers, the covers of items in the trash
 *  (kept until purged, ARCH.md §16 #74) and the household's display fonts (#96). The cover keys on borrowed items,
 *  borrow requests and recommendations name files in a connected household's bucket, never this one's. */
export const KEYS_SQL = `SELECT cover_key AS key FROM items WHERE cover_key IS NOT NULL
UNION SELECT cover_key FROM trash WHERE cover_key IS NOT NULL
UNION SELECT key FROM display_fonts`;

/** Keys are UUIDs the app minted. Anything else is never used as a file name. */
export const OBJECT_KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The content type to restore a file with, read from its bytes as the app reads an upload's (`sniffImageType()`,
 * `sniffFontType()`), or null for a file that is neither a raster image nor a font: such a file is never put back.
 */
export function contentTypeOf(bytes) {
  const at = (i) => bytes[i] ?? -1;
  const ascii = (start, text) => [...text].every((ch, i) => at(start + i) === ch.charCodeAt(0));
  const starts = (...values) => values.every((v, i) => at(i) === v);
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis'))) return 'image/avif';
  if (ascii(0, 'wOF2')) return 'font/woff2';
  if (ascii(0, 'wOFF')) return 'font/woff';
  if (starts(0x00, 0x01, 0x00, 0x00) || ascii(0, 'true')) return 'font/ttf';
  if (ascii(0, 'OTTO')) return 'font/otf';
  return null;
}

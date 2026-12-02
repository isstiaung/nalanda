// Calibre (ARCH.md §16 #124), read here in the browser as every import file is, never on the server. Calibre's
// catalogue is a CSV, which public/import.js already parses; `calibredb list --for-machine` writes JSON — an array of
// books — and this turns it into the same rows of text cells, so the server maps one shape. An ES module, so
// test/calibre-import.spec.ts runs the same code.

/** One JSON value as the CSV would have written the cell. */
function cell(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(cell).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    // identifiers: {"isbn": "9780…", "amazon": "B00…"} → "isbn:9780…,amazon:B00…"
    return Object.entries(value)
      .map(([k, v]) => `${k}:${cell(v)}`)
      .join(',');
  }
  return String(value);
}

/**
 * `calibredb list --for-machine`'s output as rows — an array of objects, each key a column — or null when the text
 * isn't that (a CSV, or any other JSON). A custom column's "*name" is written "#name", as the catalogue names it.
 */
export function calibreJsonRows(text) {
  const trimmed = text.replace(/^﻿/, '').trimStart();
  if (!trimmed.startsWith('[')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const books = parsed.filter((b) => b && typeof b === 'object' && !Array.isArray(b));
  if (!books.length) return null;
  // every row with every column, as a CSV's rows have: the server reads the format from the first row's keys
  const columns = [];
  for (const b of books) for (const k of Object.keys(b)) if (!columns.includes(k)) columns.push(k);
  const name = (k) => (k.startsWith('*') ? `#${k.slice(1)}` : k);
  // a list of people is joined as Calibre joins them, " & " — never ", ", which reads as one "Last, First". Whether
  // calibredb writes authors as a list at all is unverified against a real export; a string passes as it is.
  const people = (k) => /^(authors?|author_sort)$/i.test(k);
  return books.map((b) => {
    const row = {};
    for (const k of columns) {
      const v = b[k];
      row[name(k)] = people(k) && Array.isArray(v) ? v.map(cell).filter(Boolean).join(' & ') : cell(v);
    }
    return row;
  });
}

/**
 * The largest number in the rows' `rating` column, or null without one: Calibre writes ratings out of ten or out of
 * five depending on the version and the tool, and only the whole file can say which (calibreRatingOutOfTen).
 */
export function ratingMax(rows) {
  const key = Object.keys(rows[0] ?? {}).find((k) => k.trim().toLowerCase() === 'rating');
  if (!key) return null;
  let max = null;
  for (const row of rows) {
    const n = Number.parseFloat(row[key]);
    if (Number.isFinite(n) && (max === null || n > max)) max = n;
  }
  return max;
}

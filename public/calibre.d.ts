// Types for public/calibre.js, so test/calibre-import.spec.ts can import the browser's own code (ARCH.md §16 #124).
export function calibreJsonRows(text: string): Array<Record<string, string>> | null;
export function ratingMax(rows: Array<Record<string, string>>): number | null;

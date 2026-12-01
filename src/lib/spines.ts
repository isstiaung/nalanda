// The spine view's arithmetic (ARCH.md §16 #109): what a spine looks like, worked out from what the item already
// holds — its type, its page count, its id. No new data, no D1 call, no image work: the browser samples the cover
// for its colour (public/spines.js), and until it has, or without script or a cover, the spine wears one of the
// SPINE_TONES below, chosen by the id. Each step here is a class in public/app.css (`.spine-w3`, `.spine-h2`,
// `.spine-tone4`), never an inline style.
import type { Item, MediaType } from '../db/schema';

/** How many widths, heights and tones the stylesheet draws; test/spines.spec.ts holds app.css to them. */
export const SPINE_WIDTHS = 7;
export const SPINE_HEIGHTS = 5;
export const SPINE_TONES = 6;

/** A book with no page count is a book of ordinary thickness. */
const UNKNOWN_WIDTH = 3;

/** Pages at which a book takes the next width: a pamphlet up to a doorstop. Anything past the last is the widest. */
const PAGE_STEPS = [120, 200, 300, 400, 550, 750] as const;

export type SpineShape = {
  /** `book` stands upright with its title down the spine; `vinyl` is a tall thin sleeve; `boardgame` a wide box, its title across. */
  kind: MediaType;
  width: number; // 1…SPINE_WIDTHS — books only; a sleeve and a box have their own one width
  height: number; // 1…SPINE_HEIGHTS
  tone: number; // 1…SPINE_TONES
};

/** A small, well-mixed number from an id: neighbours on a shelf — ids in a row — shouldn't step up like a staircase. */
function mix(id: number): number {
  let h = (id | 0) ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** A book's width from its pages; `length` means pages only for a book (a record's is minutes, a game's a play time). */
export function spineWidth(mediaType: MediaType, length: number | null): number {
  if (mediaType !== 'book' || !length || length <= 0) return UNKNOWN_WIDTH;
  const step = PAGE_STEPS.findIndex((max) => length < max);
  return step === -1 ? SPINE_WIDTHS : step + 1;
}

/** The same item is the same spine on every load, on every device. */
export function spineShape(item: Pick<Item, 'id' | 'mediaType' | 'length'>): SpineShape {
  const h = mix(item.id);
  return {
    kind: item.mediaType,
    width: spineWidth(item.mediaType, item.length),
    height: (h % SPINE_HEIGHTS) + 1,
    tone: ((h >>> 8) % SPINE_TONES) + 1,
  };
}

/** A cover's key as the browser may use it to name a cached colour: the UUID covers are stored under, nothing else. */
export const spineCoverKey = (coverKey: string | null): string | undefined =>
  coverKey && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(coverKey) ? coverKey : undefined;

// The spine view (ARCH.md §16 #109): a shelf's page of items as a row of spines. The markup is an ordinary list of
// links — each spine one <a> to its item, the title its text, the creators and every signal a listing shows (reading
// status, lent, not owned, wanted, borrowed) in its name as words — and public/app.css turns it into a shelf.
// The shape is src/lib/spines.ts's, as classes; the colour is a tone until public/spines.js has sampled the cover.
import type { FC } from 'hono/jsx';
import type { Item } from '../db/schema';
import { isPlayable } from '../lib/plays';
import { spineCoverKey, spineShape } from '../lib/spines';
import type { StringKey } from '../i18n';
import { statusLabel, useI18n } from './i18n';

/** A signal's mark on the spine — a shape, never a colour alone — and the words it stands for. */
type Mark = { glyph: string; key: StringKey };

const MARKS = {
  in_progress: { glyph: '◐', key: 'status.in_progress' },
  completed: { glyph: '●', key: 'status.completed' },
  abandoned: { glyph: '×', key: 'status.abandoned' },
  rereading: { glyph: '↻', key: 'pill.rereading' },
  lent: { glyph: '↗', key: 'pill.lent' },
  notOwned: { glyph: '○', key: 'pill.not_owned' },
  wanted: { glyph: '♡', key: 'pill.wanted' },
  borrowed: { glyph: '↙', key: 'pill.borrowed' },
} as const satisfies Record<string, Mark>;

/** In the order the legend lists them. */
const MARK_ORDER = ['in_progress', 'rereading', 'completed', 'abandoned', 'lent', 'notOwned', 'wanted', 'borrowed'] as const;
type MarkId = (typeof MARK_ORDER)[number];

/** What an item's spine is marked with: what the table's pills say of it, less "Not started", which is no mark. */
function marksOf(item: Item, flags: { onLoan?: boolean; wanted?: boolean; borrowed?: boolean }): MarkId[] {
  const marks: MarkId[] = [];
  // a game or record has no reading status (it takes plays)
  if (!isPlayable(item.mediaType)) {
    if (item.rereading) marks.push('rereading');
    else if (item.status !== 'not_started') marks.push(item.status);
  }
  if (flags.onLoan) marks.push('lent');
  if (item.copies === 0) {
    marks.push('notOwned');
    if (flags.wanted) marks.push('wanted');
    if (flags.borrowed) marks.push('borrowed');
  }
  return marks;
}

export const SpineShelf: FC<{ items: Item[]; onLoanIds?: Set<number>; wantedIds?: Set<number>; borrowedIds?: Set<number> }> = ({
  items,
  onLoanIds,
  wantedIds,
  borrowedIds,
}) => {
  const i18n = useI18n();
  const { t } = i18n;
  const seen = new Set<MarkId>();
  const spines = items.map((item) => {
    const shape = spineShape(item);
    const marks = marksOf(item, { onLoan: onLoanIds?.has(item.id), wanted: wantedIds?.has(item.id), borrowed: borrowedIds?.has(item.id) });
    for (const m of marks) seen.add(m);
    // the words a reader hears after the title: who made it, then its state — "Not started" too, as the table says it
    const said = [
      item.creators,
      !isPlayable(item.mediaType) && !item.rereading && item.status === 'not_started' ? statusLabel(i18n, item.status) : null,
      ...marks.map((m) => t(MARKS[m].key)),
    ].filter((s): s is string => !!s);
    const cls = [
      'spine',
      `spine-${shape.kind}`,
      `spine-w${shape.width}`,
      `spine-h${shape.height}`,
      `spine-tone${shape.tone}`,
      item.copies === 0 ? 'spine-ghost' : null,
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <li class="spine-slot">
        <a href={`/items/${item.id}`} class={cls} data-cover={spineCoverKey(item.coverKey)}>
          {/* a long title is cut at the spine's foot: the whole of it, and who made it, on hover */}
          <span class="spine-title" title={[item.title, item.creators].filter(Boolean).join(' · ')}>
            {item.title}
          </span>
          {said.length ? <span class="sr-only">{said.map((s) => ` · ${s}`).join('')}</span> : null}
          {marks.length ? (
            <span class="spine-marks" aria-hidden="true">
              {marks.map((m) => (
                <span>{MARKS[m].glyph}</span>
              ))}
            </span>
          ) : null}
        </a>
      </li>
    );
  });
  const legend = MARK_ORDER.filter((m) => seen.has(m));
  return (
    <>
      <ul class="spine-shelf">{spines}</ul>
      {legend.length ? (
        <ul class="spine-legend" aria-label={t('spines.legend')}>
          {legend.map((m) => (
            <li>
              <span aria-hidden="true">{MARKS[m].glyph}</span> {t(MARKS[m].key)}
            </li>
          ))}
        </ul>
      ) : null}
      {/* the covers' own colours, sampled in the browser; the page is whole without it */}
      <script src="/spines.js" defer></script>
    </>
  );
};

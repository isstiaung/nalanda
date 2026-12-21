// Bulk edit's pieces (ARCH.md §16 #47): a checkbox per item, "select all on this page", the action bar, the notice a
// finished action leaves, and a delete's confirmation. The checkboxes sit in the table and the grid, outside the bar's
// form, and join it through their form attribute — so the table is never inside a form (its Holding toggles post on
// their own), and without JavaScript the boxes and the bar still submit as a plain form.
import type { Child, FC } from 'hono/jsx';
import { BULK_MAX, type BulkAction, TRASH_DAYS } from '../db/queries';
import type { StringKey } from '../i18n';
import { accNo, BULK_FORM } from './components';
import { Fill, useI18n } from './i18n';
import { MAX_TAG, MAX_TAGS_PER_ITEM } from '../lib/limits';

/** How many titles a delete's confirmation lists before "and M more". */
export const CONFIRM_TITLES = 10;

const ACTION_LABEL: Record<BulkAction, StringKey> = {
  'tag-add': 'bulk.tag_add',
  'tag-remove': 'bulk.tag_remove',
  move: 'bulk.move',
  owned: 'bulk.owned',
  'not-owned': 'bulk.not_owned',
  delete: 'bulk.delete',
};

/**
 * The action bar. CSS shows it once a box is checked (`:has`), with or without JavaScript, and shows the tag field or
 * the shelf menu only for the actions that use them; a browser without `:has` shows all of it. Delete is offered to
 * admins only — the route refuses it to anyone else as well.
 */
export const BulkBar: FC<{
  back: string;
  admin: boolean;
  libraries: Array<{ id: number; name: string }>;
  currentLibrary?: number;
}> = ({ back, admin, libraries, currentLibrary }) => {
  const targets = libraries.filter((l) => l.id !== currentLibrary);
  // no other shelf, nowhere to move to
  const actions = (['tag-add', 'tag-remove', 'move', 'owned', 'not-owned', 'delete'] as const).filter(
    (a) => (a !== 'move' || targets.length > 0) && (a !== 'delete' || admin),
  );
  const { t } = useI18n();
  return (
    // the count's two sentences ride as data-*: app.js fills in the number and never builds a sentence of its own
    <form
      id={BULK_FORM}
      method="post"
      action="/bulk"
      class="bulk-bar"
      data-max={String(BULK_MAX)}
      data-msg-selected={t('bulk.selected')}
      data-msg-too-many={t('bulk.too_many')}
      aria-label={t('bulk.label')}
    >
      <input type="hidden" name="back" value={back} />
      <div class="bulk-status">
        <span class="bulk-count mono" data-bulk-count aria-live="polite">
          {t('bulk.with_selected')}
        </span>
        <small class="muted">{t('bulk.max', { max: BULK_MAX })}</small>
        <button type="button" class="btn-quiet bulk-clear" data-bulk-clear hidden>
          {t('bulk.clear')}
        </button>
      </div>
      <div class="bulk-controls">
        <select name="action" aria-label={t('bulk.action')} required>
          <option value="">{t('bulk.choose')}</option>
          {actions.map((a) => (
            <option value={a}>{t(ACTION_LABEL[a])}</option>
          ))}
        </select>
        <input class="bulk-tag" name="tag" placeholder={t('bulk.tag')} aria-label={t('bulk.tag')} autocomplete="off" maxlength={MAX_TAG} />
        {targets.length ? (
          <select class="bulk-shelf" name="libraryId" aria-label={t('bulk.shelf')}>
            {targets.map((l) => (
              <option value={String(l.id)}>{l.name}</option>
            ))}
          </select>
        ) : null}
        <button type="submit">{t('shelf.apply')}</button>
      </div>
    </form>
  );
};

const count = (q: Record<string, string | undefined>, k: string) => {
  const n = Number.parseInt(q[k] ?? '', 10);
  return Number.isFinite(n) && n > 0 && n <= BULK_MAX ? n : 0;
};

/**
 * What the last bulk action did, from the query its redirect carries: which action and how many, never free text, so
 * a link can't put words on the page. A move names its shelf from the page's own list.
 */
export const BulkNotice: FC<{ query: Record<string, string | undefined>; libraries: Array<{ id: number; name: string }> }> = ({
  query,
  libraries,
}) => {
  const done = query['bulk'];
  const n = count(query, 'n');
  const same = count(query, 'same');
  const skipped = count(query, 'skipped');
  const i18n = useI18n();
  const { t } = i18n;
  let text: Child;
  let extra = '';
  switch (done) {
    case 'tag-add':
      text = i18n.n('bulk.done_tagged', n);
      if (same) extra = t('bulk.same_tagged', { count: same });
      break;
    case 'tag-remove':
      text = i18n.n('bulk.done_untagged', n);
      if (same) extra = t('bulk.same_untagged', { count: same });
      break;
    case 'move': {
      const to = libraries.find((l) => String(l.id) === query['to']);
      text = to ? (
        <Fill text={i18n.n('bulk.done_moved_to', n)} with={{ shelf: <a href={`/libraries/${to.id}`}>{to.name}</a> }} />
      ) : (
        i18n.n('bulk.done_moved', n)
      );
      if (same) extra = i18n.n('bulk.same_moved', same);
      break;
    }
    case 'owned':
    case 'not-owned':
      text = i18n.n(done === 'owned' ? 'bulk.done_owned' : 'bulk.done_not_owned', n);
      if (same) extra = i18n.n('bulk.same_marked', same);
      break;
    case 'delete':
      text = i18n.n('bulk.done_deleted', n);
      break;
    default:
      return null;
  }
  return (
    <output class="notice">
      {text}
      {extra ? ` ${extra}` : ''}
      {skipped && done === 'tag-add' ? (
        <>
          {' '}
          <strong>{i18n.n('bulk.skipped_tags', skipped, { max: MAX_TAGS_PER_ITEM })}</strong> {t('bulk.skipped_tags_fix')}
        </>
      ) : skipped && (done === 'owned' || done === 'not-owned') ? (
        <>
          {' '}
          <strong>{i18n.n('bulk.skipped_copies', skipped)}</strong> {t('bulk.skipped_copies_fix')}
        </>
      ) : null}
    </output>
  );
};

/** A delete's confirmation: how many, and which — the first few titles and "and M more". Nothing is deleted until its button. */
export const DeleteConfirmation: FC<{ items: Array<{ id: number; title: string }>; back: string }> = ({ items, back }) => {
  const shown = items.slice(0, CONFIRM_TITLES);
  const more = items.length - shown.length;
  const { t, n } = useI18n();
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{n('bulk.delete_ask', items.length)}</h1>
          <span class="sub">{t('bulk.delete_sub', { days: TRASH_DAYS })}</span>
        </div>
      </div>
      <div class="panel bulk-confirm">
        <p>
          {n('bulk.delete_note', items.length, { days: TRASH_DAYS })}
        </p>
        <ol class="bulk-titles">
          {shown.map((i) => (
            <li>
              <span class="acc-no">{accNo(i.id)}</span> <span class="t">{i.title}</span>
            </li>
          ))}
        </ol>
        {more ? <p class="muted">{t('bulk.delete_more', { count: more })}</p> : null}
        <form method="post" action="/bulk" class="inline-form">
          <input type="hidden" name="action" value="delete" />
          <input type="hidden" name="confirm" value="1" />
          <input type="hidden" name="back" value={back} />
          {items.map((i) => (
            <input type="hidden" name="id" value={String(i.id)} />
          ))}
          <button type="submit" class="btn-danger">
            {n('bulk.delete_do', items.length)}
          </button>
          <a href={back} class="btn">
            {t('plays.cancel')}
          </a>
        </form>
      </div>
    </>
  );
};

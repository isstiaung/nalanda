// The command palette (ARCH.md §16 #111): one key to jump anywhere in the signed-in app. The layout renders the
// dialog closed on every signed-in page, already holding the app's pages; public/palette.js opens it (Ctrl+K, ⌘K, "/"
// outside a field, or the button in the sidebar and the phone's bar) and GET /palette answers what is typed with the
// list below. Without script nothing here is ever shown: the button is a plain link to /search.
//
// The pattern is WAI-ARIA's combobox with a listbox popup: focus never leaves the field, the arrow keys move
// `aria-activedescendant` over the options, Enter follows the one it names. Each option is a real link — so a tap, a
// click and a switch all work with no script of their own — given the option role and kept out of the tab order.
// Everything shown from data (a title, a shelf's name, a tag) is a JSX child or an attribute: escaped text, never markup.
import type { FC } from 'hono/jsx';
import type { PaletteMatches } from '../db/queries';
import { MediaGlyph } from './components';
import { mediaLabel, useI18n } from './i18n';

/** One of the app's own pages, as the sidebar links it: `section` is the folding section it sits in, none for a pinned one. */
export type PalettePage = { href: string; label: string; section?: string };

/** The longest query the palette asks about; the field's maxlength. */
export const PALETTE_MAX_QUERY = 100;
/** Under this many characters only the app's pages are matched: one letter would rank most of the catalogue. */
export const PALETTE_MIN_QUERY = 2;

/**
 * What was typed as the palette reads it: trimmed and cut — the same on the page (palette.js compares it) and here.
 * Cut by characters, never through one: half an emoji is a lone surrogate, which encodeURIComponent refuses (the
 * search link below, and the route's redirect), and one that arrives alone is dropped for the same reason. The
 * field's maxlength counts UTF-16 units, so what it lets through is at most this many characters and is never cut.
 */
export const paletteQuery = (raw: string | undefined): string =>
  [...(raw ?? '').replace(/\p{Surrogate}/gu, '').trim()].slice(0, PALETTE_MAX_QUERY).join('');

/** The pages whose name holds what was typed, in the sidebar's order — all of them for nothing typed. */
export function matchPages(pages: PalettePage[], q: string, locale: string): PalettePage[] {
  const needle = q.replace(/\s+/g, ' ').toLocaleLowerCase(locale);
  if (!needle) return pages;
  return pages.filter((p) => p.label.toLocaleLowerCase(locale).includes(needle));
}

/** The magnifier both openers carry: one stroked path in the text's colour, hidden from assistive tech. */
const Glass: FC = () => (
  <svg class="icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
    <path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.2 15.2 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

/**
 * What opens the palette. As served it is a link to the search page, and stays one where script doesn't run;
 * palette.js makes it a button (links navigate, buttons act — ARCH.md §18). `bar`: the phone bar's icon-only one.
 */
export const PaletteOpener: FC<{ bar?: boolean; current?: boolean }> = ({ bar, current }) => {
  const { t } = useI18n();
  return bar ? (
    <a href="/search" class="mobile-action" aria-label={t('palette.open')} aria-current={current ? 'page' : undefined} data-palette-open="">
      <Glass />
    </a>
  ) : (
    <a href="/search" class="palette-open" data-palette-open="">
      <Glass />
      <span>{t('palette.open')}</span>
      {/* the shortcut, for the eye: palette.js writes ⌘K on a Mac, and the button it makes carries aria-keyshortcuts */}
      <kbd class="palette-kbd" aria-hidden="true">
        Ctrl K
      </kbd>
    </a>
  );
};

type Option = { href: string; title: string; sub?: string | null; meta?: string | null; icon?: string };

/**
 * The results: a listbox of groups, each option a link. `matches` is what D1 found — absent for nothing typed, or too
 * little, when only the pages show. The list says how many options it holds (`data-status`, read out by palette.js in
 * the dialog's live region) and what query it answers (`data-q`, so Enter on a list that is a keystroke behind goes to
 * the search page for what is in the field, never to a stale first option).
 */
export const PaletteResults: FC<{ q: string; pages: PalettePage[]; matches?: PaletteMatches | null }> = ({ q, pages, matches }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const groups: Array<{ id: string; label: string; options: Option[] }> = [
    { id: 'pages', label: t('palette.pages'), options: matchPages(pages, q, i18n.locale).map((p) => ({ href: p.href, title: p.label, meta: p.section })) },
  ];
  if (matches) {
    groups.push(
      {
        id: 'items',
        label: t('palette.items'),
        options: matches.items.map((i) => ({
          href: `/items/${i.id}`,
          title: i.title,
          sub: i.creators,
          meta: [mediaLabel(i18n, i.mediaType), i.shelf].filter(Boolean).join(' · '),
          icon: i.mediaType,
        })),
      },
      { id: 'shelves', label: t('nav.shelves'), options: matches.shelves.map((s) => ({ href: `/libraries/${s.id}`, title: s.name })) },
      { id: 'tags', label: t('nav.tags'), options: matches.tags.map((name) => ({ href: `/tags/${encodeURIComponent(name)}`, title: name })) },
      { id: 'creators', label: t('nav.creators'), options: matches.creators.map((name) => ({ href: `/creators/${encodeURIComponent(name)}`, title: name })) },
      { id: 'series', label: t('nav.series'), options: matches.series.map((s) => ({ href: `/series/${s.id}`, title: s.name })) },
    );
  }
  const shown = groups.filter((g) => g.options.length);
  // with something typed, the last option is always the search page for it: the palette shows a few of each kind
  const total = shown.reduce((n, g) => n + g.options.length, 0) + (q ? 1 : 0);
  let n = 0;
  // The roles below are the combobox pattern's own: no <select>, <option> or <optgroup> can hold a link, two lines of
  // text and an icon, or be the popup of a text field — hence prefer-tag-over-role is set aside for these three.
  const OptionLink: FC<{ option: Option }> = ({ option }) => (
    // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- an option that is a link: see above
    <a role="option" id={`palette-o-${n++}`} aria-selected="false" tabindex={-1} href={option.href} class="palette-option">
      {option.icon ? (
        <span class="palette-icon" aria-hidden="true">
          <MediaGlyph type={option.icon} />
        </span>
      ) : null}
      <span class="palette-main">
        <span class="palette-title">{option.title}</span>
        {/* the spaces are the option's name: "Title Creators Book · Shelf", not run together */}
        {option.sub ? (
          <>
            {' '}
            <span class="palette-sub">{option.sub}</span>
          </>
        ) : null}
      </span>
      {option.meta ? (
        <>
          {' '}
          <span class="palette-meta">{option.meta}</span>
        </>
      ) : null}
    </a>
  );
  return (
    // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- the combobox's popup: see above
    <div role="listbox" id="palette-list" class="palette-list" aria-label={t('palette.results')} data-q={q} data-status={i18n.n('palette.count', total)}>
      {shown.map((g) => (
        // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- a group of options inside a listbox: see above
        <div role="group" class="palette-group" aria-labelledby={`palette-g-${g.id}`}>
          <div class="eyebrow palette-heading" id={`palette-g-${g.id}`}>
            {g.label}
          </div>
          {g.options.map((o) => (
            <OptionLink option={o} />
          ))}
        </div>
      ))}
      {q ? <OptionLink option={{ href: `/search?q=${encodeURIComponent(q)}`, title: t('palette.search_all', { q }) }} /> : null}
    </div>
  );
};

/**
 * The dialog, closed: a native <dialog>, which palette.js opens with showModal() — so the page behind is inert and
 * focus stays inside with no script of ours. The form is the htmx sender (hx-* only on forms, buttons and links): each
 * pause in typing asks GET /palette, a newer request replacing one still out, and app.js marks it aria-busy meanwhile.
 * Submitted with nothing chosen it is an ordinary search: its action is /search.
 */
export const PaletteDialog: FC<{ pages: PalettePage[] }> = ({ pages }) => {
  const { t } = useI18n();
  return (
    <dialog id="palette" class="palette" aria-label={t('palette.open')} data-state="closed" data-failed={t('palette.failed')}>
      <form
        method="get"
        action="/search"
        role="search"
        class="palette-form"
        hx-get="/palette"
        hx-trigger="input delay:200ms"
        hx-target="#palette-results"
        hx-swap="innerHTML"
        hx-sync="this:replace"
      >
        <label for="palette-input" class="sr-only">
          {t('palette.label')}
        </label>
        <input
          id="palette-input"
          class="palette-input"
          type="text"
          name="q"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-describedby="palette-hint"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          enterkeyhint="go"
          maxlength={PALETTE_MAX_QUERY}
          placeholder={t('palette.placeholder')}
        />
        <button type="button" class="btn-quiet palette-close" data-palette-close="">
          {t('palette.close')}
        </button>
      </form>
      <div id="palette-results" class="palette-results">
        <PaletteResults q="" pages={pages} />
      </div>
      <div class="palette-foot">
        {/* how many there are, or that the request failed: said politely, and in sight */}
        <output id="palette-status" class="palette-status" aria-live="polite"></output>
        <p id="palette-hint" class="palette-hint">
          {t('palette.hint')}
        </p>
        {/* a single-character shortcut can be turned off (WCAG 2.1.4): kept on this device by palette.js */}
        <label class="palette-slash">
          <input type="checkbox" id="palette-slash" checked />
          {t('palette.slash')}
        </label>
      </div>
    </dialog>
  );
};

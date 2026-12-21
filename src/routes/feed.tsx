// The Feed page (docs/proposals/connections.md §8): what connected households have been reading, from
// the views this household follows. Stored entries render straight away; subscriptions past their
// pull interval refresh after the response, so the page never waits on another instance.
//
// Everything shown here came from another instance. It is re-validated as it is read back, rendered
// only as escaped text, and covers load only from the connection's own /covers/<uuid>. A page holds a
// bounded number of bytes of it, so what a connection sends can't push rendering past the CPU budget.
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  commentsOnTheirItems,
  countSubscriptions,
  feedHead,
  feedPage,
  getFederationSettings,
  recentCommentsOnOurReviews,
  seeFeed,
  unreadCounts,
  type FeedCursor,
  type StoredEntry,
} from '../db/federation';
import { isGoalKind, type ActivityKind, type Comment, type GoalKind } from '../db/schema';
import type { AppEnv } from '../env';
import type { Translator } from '../i18n';
import { refreshInBackground } from '../federation/background';
import { FEED_PAGE_BYTES, FEED_PAGE_ENTRIES, RECENT_COMMENT_DAYS } from '../federation/config';
import { coverUrl, parseFeedGoal, parseFeedItem, type FeedGoal, type FeedItem } from '../federation/items';
import { goalPercent } from '../lib/goals';
import { loadIdentity } from '../federation/keys';
import { CoverFallback, ProgressFill, stars } from '../views/components';
import { cspAllowImages } from '../lib/csp';
import { Fill, mediaCount, useI18n } from '../views/i18n';
import { page, ShownPost, shownAnswer } from '../views/layout';
import { CommentForm, CommentView } from './comments';
import { ledgerDate } from '../lib/dates';

const feed = new Hono<AppEnv>();

/** Cards from one household this close together read as one burst — an import, say. */
const BURST_GAP_MINUTES = 60;
const BURST_MIN_CARDS = 6;

type Card = {
  type: 'item';
  connectionId: number;
  householdName: string;
  baseUrl: string;
  itemId: number; // their items id
  itemStamp: string; // and which of their books it means
  // §16 #45: which of them, by display name, when their household shares names — a card per person then
  by: string | null;
  item: FeedItem;
  kinds: Set<ActivityKind>;
  published: string;
  review: string | null;
  reviewTruncated: boolean;
  rating: number | null;
  // every progress update for the book in this page of the feed, newest first
  progress: { page: number; percent: number | null; published: string }[];
  // §16 #41: when its finish was, and how many finished reads each side says there are — null from an older sender
  finishedAt: string | null;
  finishedReadCount: number | null;
  progressReadCount: number | null; // on the newest progress entry
};

/**
 * A member's reading goal from a connected household (§16 #49): set, halfway, reached. No book, so no cover and no
 * thread — a slim card with the name, what happened and the count it carried.
 */
type GoalCard = {
  type: 'goal';
  connectionId: number;
  householdName: string;
  kind: GoalKind;
  goal: FeedGoal;
  published: string;
};

type AnyCard = Card | GoalCard;

/**
 * One card per book per household, newest first: "finished and reviewed" rather than two cards. Each
 * entry carries only its own kind's field, so the review comes from the `reviewed` entry and the rating
 * from the `rated` one. Progress entries stay separate entries, but gather in their book's card as a
 * timeline rather than each taking a card of its own.
 */
function toCards(entries: StoredEntry[]): AnyCard[] {
  const cards = new Map<string, AnyCard>();
  for (const e of entries) {
    if (isGoalKind(e.kind)) {
      // a goal entry reaches us through every view of theirs we follow that can hold books: one card, whichever
      const key = `goal:${e.connectionId}:${e.remoteId}`;
      if (cards.has(key)) continue;
      let goal: FeedGoal | null;
      try {
        goal = parseFeedGoal(JSON.parse(e.item));
      } catch {
        goal = null;
      }
      if (goal) cards.set(key, { type: 'goal', connectionId: e.connectionId, householdName: e.householdName, kind: e.kind, goal, published: e.publishedAt });
      continue;
    }
    const kind = e.kind as ActivityKind;
    let item: FeedItem | null;
    try {
      item = parseFeedItem(JSON.parse(e.item));
    } catch {
      item = null;
    }
    if (!item) continue;
    // one card per book per household — and per person, when the household names who did what (§16 #45)
    const key = `${e.connectionId}:${e.itemRemoteId}:${e.itemStamp}:${item.by ?? ''}`;
    let card = cards.get(key) as Card | undefined;
    if (!card) {
      card = {
        type: 'item',
        connectionId: e.connectionId,
        householdName: e.householdName,
        baseUrl: e.baseUrl,
        itemId: e.itemRemoteId,
        itemStamp: e.itemStamp,
        by: item.by ?? null,
        item,
        kinds: new Set(),
        published: e.publishedAt,
        review: null,
        reviewTruncated: false,
        rating: null,
        progress: [],
        finishedAt: null,
        finishedReadCount: null,
        progressReadCount: null,
      };
      cards.set(key, card);
    }
    card.kinds.add(kind);
    if (e.kind === 'reviewed' && card.review === null) {
      card.review = item.review;
      card.reviewTruncated = item.reviewTruncated;
    }
    if (e.kind === 'rated' && card.rating === null) card.rating = item.rating;
    if (e.kind === 'finished' && card.finishedAt === null) {
      card.finishedAt = e.publishedAt;
      card.finishedReadCount = item.readCount;
    }
    if (e.kind === 'progress' && item.progress) {
      if (!card.progress.length) card.progressReadCount = item.readCount;
      card.progress.push({ ...item.progress, published: e.publishedAt });
    }
  }
  return [...cards.values()];
}

const minutes = (sqlDatetime: string) => Date.parse(`${sqlDatetime.replace(' ', 'T')}Z`) / 60_000;

/** Consecutive cards from the same household, each within BURST_GAP_MINUTES of the one before. */
function runs(cards: AnyCard[]): AnyCard[][] {
  const out: AnyCard[][] = [];
  for (const card of cards) {
    const run = out[out.length - 1];
    const prev = run?.[run.length - 1];
    if (
      run &&
      prev &&
      prev.connectionId === card.connectionId &&
      minutes(prev.published) - minutes(card.published) <= BURST_GAP_MINUTES
    ) {
      run.push(card);
    } else {
      out.push([card]);
    }
  }
  return out;
}

/**
 * A book finished before and being read again (§16 #41): its newest page belongs to a read with a finished one
 * before it, and no finish has come since. Its earlier finish stays shared all the while — the book is still
 * Completed there — so without this the finish would hide the re-read.
 */
function rereading(card: Card): boolean {
  const newest = card.progress[0];
  return !!newest && (card.progressReadCount ?? 0) >= 1 && (card.finishedAt === null || newest.published > card.finishedAt);
}

/**
 * What the card's entries say happened, as the end of a sentence's key: every combination is a sentence of its own in
 * the strings table (`feed.did_finished_rated`, `feed.by_finished_rated`), so each language orders and joins it itself.
 */
function happened(card: Card) {
  const again = rereading(card);
  const { kinds } = card;
  // once a book is finished its progress is the story of how, not what's happening now — unless it's a re-read,
  // when the earlier finish is the old news. And a start says less than the pages or the finish that followed it.
  const first =
    kinds.has('finished') && !again
      ? (card.finishedReadCount ?? 0) >= 2
        ? 'finished_again'
        : 'finished'
      : kinds.has('progress')
        ? again
          ? 'rereading'
          : 'reading'
        : kinds.has('started')
          ? 'started'
          : null;
  const then = kinds.has('rated') ? (kinds.has('reviewed') ? 'rated_reviewed' : 'rated') : kinds.has('reviewed') ? 'reviewed' : null;
  if (first && then) return `${first}_${then}` as const;
  return first ?? then;
}

/**
 * A feed sentence with its two slots — `{by}`, a member of the other household, and `{title}` — each in its own
 * element, and the words around them muted, wherever the language puts them. Both are another household's words:
 * escaped text, like everything else here.
 */
const FeedLine: FC<{ text: string; by?: string | null; title?: string }> = ({ text, by, title }) => {
  const parts = text.split(/\{(by|title)\}/); // text, slot, text, slot, …, text
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          // the space after a name sits inside its span
          return part === 'by' ? <span class="feed-by">{`${by ?? ''}${/^\s/.test(parts[i + 1]!) ? ' ' : ''}`}</span> : <strong>{title}</strong>;
        }
        const words = part.trim();
        const before = i > 0 && parts[i - 1] === 'by' ? '' : /^\s*/.exec(part)![0];
        if (!words) return before;
        return (
          <>
            {before}
            <span class="muted">{words}</span>
            {/\s*$/.exec(part)![0]}
          </>
        );
      })}
    </>
  );
};

const PROGRESS_SHOWN = 5;

// `thread`: the item's comment thread, or null on a card that doesn't carry it — with names shared, several people's
// cards can review one book, and its one thread goes under the first of them only (§16 #45)
const FeedCard: FC<{ card: Card; showHousehold: boolean; thread: Comment[] | null }> = ({ card, showHousehold, thread }) => {
  const { t } = useI18n();
  const { item } = card;
  const cover = coverUrl(card.baseUrl, item.coverKey);
  const again = rereading(card);
  const did = happened(card);
  // a re-read's timeline is its own pages, not the earlier read's
  const timeline = again && card.finishedAt ? card.progress.filter((p) => p.published > card.finishedAt!) : card.progress;
  return (
    <article class="feed-card">
      <div class="feed-cover">
        {cover ? (
          <img
            class="cover-img"
            src={cover}
            alt={t('cover.alt', { title: item.title })}
            loading="lazy"
            referrerpolicy="no-referrer"
            data-fallback={item.mediaType}
          />
        ) : (
          <CoverFallback type={item.mediaType} title={item.title} />
        )}
      </div>
      <div class="feed-body">
        <p class="eyebrow">
          {showHousehold ? `${card.householdName} · ` : ''}
          <span class="feed-date">{ledgerDate(card.published)}</span>
        </p>
        <p class="feed-line">
          {did ? <FeedLine text={t(card.by ? `feed.by_${did}` : `feed.did_${did}`)} by={card.by} title={item.title} /> : <strong>{item.title}</strong>}
          {item.creators ? <small> · {item.creators}</small> : null}
          {/* their household wants it (§16 #53): a boolean from them, rendered as our own fixed text */}
          {item.wanted && !item.inCollection ? (
            <>
              {' '}
              <span class="pill wanted">{t('pill.wanted')}</span>
            </>
          ) : null}
        </p>
        {card.rating ? <span class="rating">{stars(card.rating)}</span> : null}
        {timeline.length ? (
          <>
            {/* the bar says how far through a book they are — a finished book isn't partway through anything,
                but one being read again is */}
            {timeline[0]!.percent !== null && (!card.kinds.has('finished') || again) ? (
              <div class="progress-track" aria-hidden="true">
                <ProgressFill percent={timeline[0]!.percent} />
              </div>
            ) : null}
            <ol class="progress-log feed-progress">
              {timeline.slice(0, PROGRESS_SHOWN).map((p) => (
                <li>
                  <span class="mono">{p.percent !== null ? `${p.percent}%` : '—'}</span>
                  <span class="mono">{t('share.page', { page: p.page })}</span>
                  {/* one entry, on the day the card already names above: its date once is enough */}
                  {timeline.length === 1 && p.published.slice(0, 10) === card.published.slice(0, 10) ? null : (
                    <span class="mono muted">{ledgerDate(p.published)}</span>
                  )}
                </li>
              ))}
              {timeline.length > PROGRESS_SHOWN ? (
                <li class="muted">{t('feed.earlier', { count: timeline.length - PROGRESS_SHOWN })}</li>
              ) : null}
            </ol>
          </>
        ) : null}
        {card.review ? (
          <p class="prewrap feed-review">
            {card.review}
            {card.reviewTruncated ? '…' : ''}
          </p>
        ) : null}
        {card.review && thread ? (
          <details class="thread" id={`thread-${card.connectionId}-${card.itemId}`} open={thread.length > 0}>
            <summary>{thread.length ? t('feed.comments', { count: thread.length }) : t('feed.comment')}</summary>
            {thread.map((comment) => (
              <CommentView
                comment={comment}
                household={card.householdName}
                canDelete={comment.fromUs}
                back={`/feed#thread-${card.connectionId}-${card.itemId}`}
              />
            ))}
            <CommentForm
              action="/feed/comments"
              fields={{ connectionId: String(card.connectionId), itemId: String(card.itemId), stamp: card.itemStamp }}
              label={t('feed.send')}
            />
            <small class="muted">{t('feed.seen_only', { household: card.householdName })}</small>
          </details>
        ) : null}
      </div>
    </article>
  );
};

/** A goal entry's sentence, its `{by}` left for FeedLine to fill. */
function goalSentence({ t, n }: Translator, kind: GoalKind, goal: FeedGoal): string {
  switch (kind) {
    case 'goal_set':
      return n('feed.goal_set', goal.target, { year: goal.year });
    case 'goal_halfway':
      return t('feed.goal_halfway', { year: goal.year });
    case 'goal_reached':
      return t('feed.goal_reached', { year: goal.year });
  }
}

// Everything here came from another instance: the name and the numbers render as escaped text, and the bar's width
// is a whole number worked out here from two checked integers — never a string of theirs.
const GoalFeedCard: FC<{ card: GoalCard; showHousehold: boolean }> = ({ card, showHousehold }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const { goal } = card;
  return (
    <article class="feed-card feed-goal">
      <div class="feed-body">
        <p class="eyebrow">
          {showHousehold ? `${card.householdName} · ` : ''}
          <span class="feed-date">{ledgerDate(card.published)}</span>
        </p>
        <p class="feed-line">
          <FeedLine text={goalSentence(i18n, card.kind, goal)} by={goal.by} />
        </p>
        <p class="goal-line">
          <span class="goal-count">{t('goal.of', { count: goal.count, target: goal.target })}</span>{' '}
          <span class="muted mono">{n('feed.goal_books', goal.target, { year: goal.year })}</span>
        </p>
        {/* the figures above say the same */}
        <div class="progress-track" aria-hidden="true">
          <ProgressFill percent={goalPercent(goal.count, goal.target)} />
        </div>
      </div>
    </article>
  );
};

const BEFORE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})~(\d{1,15})$/;

function parseBefore(raw: string | undefined): FeedCursor | null {
  const m = raw ? BEFORE.exec(raw) : null;
  return m ? { publishedAt: m[1]!, id: Number(m[2]) } : null;
}

feed.get('/feed', async (c) => {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return c.notFound();
  const user = c.get('user');
  const i18n = c.get('i18n');
  const { t, n } = i18n;
  const settings = await getFederationSettings(c.env.DB);
  const before = parseBefore(c.req.query('before'));
  const firstPage = before === null;

  // This GET writes nothing (§16 #120): it reads where the feed stands — the newest entry stored, and how many were
  // removed since anyone was told — and the page carries that back in a form public/shown.js posts once the page has
  // been looked at (POST /feed/seen). That POST marks the feed seen up to here, clears the removed count it showed,
  // and only then starts the pull: entries the pull brings in land above the mark and stay unread until shown.
  const [{ entries, next }, subscriptions, head] = settings
    ? await Promise.all([
        feedPage(c.env.DB, { before, maxEntries: FEED_PAGE_ENTRIES, maxBytes: FEED_PAGE_BYTES }),
        countSubscriptions(c.env.DB),
        firstPage ? feedHead(c.env.DB) : Promise.resolve({ head: 0, removed: 0 }),
      ])
    : [{ entries: [], next: null }, 0, { head: 0, removed: 0 }];
  const removed = head.removed;
  const cards = toCards(entries);
  const [threadRows, recent] = await Promise.all([
    commentsOnTheirItems(
      c.env.DB,
      cards
        .filter((card): card is Card => card.type === 'item' && card.review !== null)
        .map((card): [number, number, string] => [card.connectionId, card.itemId, card.itemStamp]),
    ),
    settings && firstPage ? recentCommentsOnOurReviews(c.env.DB, RECENT_COMMENT_DAYS, 10) : Promise.resolve([]),
  ]);
  const threads = new Map<string, Comment[]>();
  for (const row of threadRows) {
    const key = `${row.connectionId}:${row.theirItemId}:${row.theirItemStamp}`;
    threads.set(key, [...(threads.get(key) ?? []), row]);
  }
  // one thread per book: under the first card that reviews it, never repeated under another person's card (§16 #45)
  const threadShown = new Set<string>();
  const threadOf = (card: Card): Comment[] | null => {
    const key = `${card.connectionId}:${card.itemId}:${card.itemStamp}`;
    if (card.review) {
      if (threadShown.has(key)) return null;
      threadShown.add(key);
    }
    return threads.get(key) ?? [];
  };
  const groups = runs(cards);
  // each card's cover is on its household's own instance: this page's policy names those origins, and no other (§16 #118)
  cspAllowImages(c, cards.flatMap((card) => ('baseUrl' in card ? [card.baseUrl] : [])));

  return page(
    c,
    t('nav.feed'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.feed')}</h1>
          <span class="sub">{t('feed.sub')}</span>
        </div>
      </div>
      {removed > 0 ? (
        <article class="notice">{n('feed.removed', removed)}</article>
      ) : null}
      {recent.length ? (
        <section>
          <p class="eyebrow">{t('feed.comments_on_yours')}</p>
          <ul class="recent-comments">
            {recent.map((r) => (
              <li>
                <Fill
                  text={t('feed.comment_on')}
                  with={{
                    author: <strong>{r.authorName}</strong>,
                    household: <span class="muted">({r.householdName})</span>,
                    title: <a href={`/items/${r.itemId}#comments`}>{r.itemTitle}</a>,
                  }}
                />{' '}
                <small class="muted mono">{ledgerDate(r.createdAt)}</small>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {!settings ? (
        <p class="muted">
          {t('feed.not_set_up')}
          {user.role === 'admin' ? (
            <>
              {' '}
              <Fill text={t('feed.not_set_up_admin')} with={{ connections: <a href="/connections">{t('nav.connections')}</a> }} />
            </>
          ) : null}
        </p>
      ) : subscriptions === 0 ? (
        <p class="muted">
          {user.role === 'admin' ? (
            <Fill
              text={t('feed.follow_none_admin')}
              with={{ connections: <a href="/connections">{t('nav.connections')}</a>, feed: <strong>{t('nav.feed')}</strong> }}
            />
          ) : (
            t('feed.follow_none')
          )}
        </p>
      ) : groups.length === 0 ? (
        <p class="muted">
          {t(firstPage ? 'feed.empty' : 'feed.empty_older')}
        </p>
      ) : (
        <div class="feed">
          {groups.map((run) =>
            run.length >= BURST_MIN_CARDS ? (
              <details class="feed-burst">
                <summary>
                  <strong>{run[0]!.householdName}</strong>{' '}
                  <span class="mono">
                    ·{' '}
                    {run.every((card) => card.type === 'item' && card.item.mediaType === 'book')
                      ? mediaCount(i18n, 'book', run.length)
                      : n(run.some((card) => card.type === 'goal') ? 'share.reviews_count' : 'share.items', run.length)}{' '}
                    · {ledgerDate(run[0]!.published)}
                  </span>
                </summary>
                <div class="feed">
                  {run.map((card) =>
                    card.type === 'goal' ? (
                      <GoalFeedCard card={card} showHousehold={false} />
                    ) : (
                      <FeedCard card={card} showHousehold={false} thread={threadOf(card)} />
                    ),
                  )}
                </div>
              </details>
            ) : (
              run.map((card) =>
                card.type === 'goal' ? (
                  <GoalFeedCard card={card} showHousehold={true} />
                ) : (
                  <FeedCard card={card} showHousehold={true} thread={threadOf(card)} />
                ),
              )
            ),
          )}
        </div>
      )}
      {next ? (
        <nav class="pagination">
          <span />
          <span />
          <a href={`/feed?before=${encodeURIComponent(`${next.publishedAt}~${next.id}`)}`}>{t('feed.older')}</a>
        </nav>
      ) : null}
      {settings && firstPage ? (
        <ShownPost
          action="/feed/seen"
          fields={{ upTo: head.head, removed }}
          button={t('feed.mark_read')}
          note={t('feed.no_script')}
        />
      ) : null}
    </>,
  );
});

const whole = (raw: unknown): number | null => (typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * The Feed page, once shown, says so (§16 #120): seen up to the entry it was rendered with, the removed count it
 * showed cleared — one D1 batch, which also answers the unread counts for the badges — and then, after the response,
 * the pull of connections' outboxes and of the feeds that are due, which opening the page used to start. Comments
 * addressed to us arrive through those outboxes whether or not we follow anything.
 */
feed.post('/feed/seen', async (c) => {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return c.notFound();
  const body = await c.req.parseBody();
  const upTo = whole(body['upTo']);
  if (upTo === null) return c.text('upTo must be a feed entry’s id', 400);
  const [settings, seen] = await Promise.all([getFederationSettings(c.env.DB), seeFeed(c.env.DB, c.get('user').id, upTo, whole(body['removed']) ?? 0)]);
  if (settings) refreshInBackground(c, identity, settings, seen.subscriptions > 0);
  return shownAnswer(c, seen.unread, '/feed');
});

/** The pages that ask for connections' news as they are shown, and so where a button pressed without JavaScript goes back to. */
const PULL_FROM = ['/loans', '/borrowed', '/recommendations'] as const;

/**
 * Connections' outboxes pulled, and our undelivered pushes retried, after the response and within its query budget
 * (§16 #120): what opening Loans, Borrowed or Recommended used to start, asked for by those pages once they are
 * shown. It writes nothing itself — the pull does, as it always did — and answers the unread counts as they stand.
 */
feed.post('/feed/pull', async (c) => {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return c.notFound();
  const body = await c.req.parseBody();
  const back = PULL_FROM.find((path) => path === body['back']) ?? '/';
  const [settings, unread] = await Promise.all([getFederationSettings(c.env.DB), unreadCounts(c.env.DB, c.get('user').id)]);
  if (settings) refreshInBackground(c, identity, settings, false);
  return shownAnswer(c, unread, back);
});

export default feed;

// Reading goals (ARCH.md §16 #49): each member's "N books in a year". Members set and change their own; an admin can
// set anyone's, checked here (403 with a reason) and again in the statement that writes (the Actor guards in
// src/db/queries.ts). What counts is worked out when a page asks — see goalCountSql.
import { Hono, type Context } from 'hono';
import type { FC } from 'hono/jsx';
import { deleteGoal, getGoal, getSiteSettings, getUserById, goalsOf, listPeople, setGoal, type GoalProgress } from '../db/queries';
import type { AppEnv } from '../env';
import { MAX_GOAL_TARGET, parseGoalTarget, settableYears } from '../lib/goals';
import { GoalMeter } from '../views/components';
import { useI18n } from '../views/i18n';
import { page, todayOf } from '../views/layout';

const goals = new Hono<AppEnv>();

const notYours = (c: Context<AppEnv>) => c.text(c.get('i18n').t('goals.not_yours'), 403);

type PageProps = {
  whose: { id: number; username: string };
  self: boolean;
  /** who is signed in: the member picker marks them "(you)", as the want list's does */
  me: number;
  admin: boolean;
  people: Array<{ id: number; username: string }>;
  list: GoalProgress[];
  today: string;
  // connected households hear about this member's goals: connections are set up, names and goals both go to them, and
  // the member has a display name — without one their goals never go out (§16 #49)
  shared: boolean;
  error?: string;
  year?: number;
  target?: string;
};

const GoalsPage: FC<PageProps> = ({ whose, self, me, admin, people, list, today, shared, error, year, target }) => {
  const { t } = useI18n();
  const years = settableYears(today);
  const chosenYear = year ?? years[0]!;
  const current = list.find((g) => g.year === chosenYear);
  const query = self ? '' : `?member=${whose.id}`;
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.goals')}</h1>
          <span class="sub">{t('goals.sub')}</span>
        </div>
      </div>
      {admin && people.length > 1 ? (
        <form method="get" action="/goals" class="inline-form goal-member">
          <label>
            {t('goals.member')}{' '}
            <select name="member">
              {people.map((p) => (
                <option value={String(p.id)} selected={p.id === whose.id}>
                  {p.id === me ? t('picker.you', { name: p.username }) : p.username}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" class="btn">
            {t('picker.show')}
          </button>
        </form>
      ) : null}
      <article class="panel form-card" id="goal-form">
        <p class="eyebrow">{self ? t('goals.your_goal') : t('goals.their_goal', { name: whose.username })}</p>
        {error ? <p class="error" role="alert">{error}</p> : null}
        <form method="post" action={`/goals${query}`} class="goal-form">
          <input type="hidden" name="userId" value={String(whose.id)} />
          <label>
            {t('column.year')}
            <select name="year">
              {years.map((y) => (
                <option value={String(y)} selected={y === chosenYear}>
                  {y}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('goals.books')}
            <input
              type="number"
              name="target"
              min="1"
              max={String(MAX_GOAL_TARGET)}
              inputmode="numeric"
              required
              value={target ?? (current ? String(current.target) : '')}
            />
          </label>
          <button type="submit">{t('goals.save')}</button>
        </form>
        <p class="muted form-note">
          {self ? t('goals.note_yours') : t('goals.note_theirs')}
          {shared ? ` ${t('goals.note_shared')}` : ''}
        </p>
      </article>
      <section>
        <p class="eyebrow">{self ? t('goals.your_goals') : t('goals.their_goals', { name: whose.username })}</p>
        {list.length ? (
          <ul class="goal-list">
            {list.map((g) => (
              <li>
                <div class="goal-year mono">{g.year}</div>
                <GoalMeter count={g.count} target={g.target} year={g.year} today={today} />
                <form method="post" action={`/goals/${g.id}/delete${query}`} class="inline" data-confirm={t('goals.delete_confirm', { year: g.year })}>
                  <button type="submit" class="btn">
                    {t('item.delete')}
                  </button>
                </form>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">{t('goals.none')}</p>
        )}
      </section>
    </>
  );
};

/** The member a page or a post is about: yourself, or — for an admin — anyone. Null for a member asking about another. */
function whoseGoals(c: Context<AppEnv>, raw: string | undefined): number | null {
  const user = c.get('user');
  if (raw === undefined || raw === '') return user.id;
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (id === user.id) return user.id;
  return user.role === 'admin' && Number.isSafeInteger(id) ? id : null;
}

async function render(c: Context<AppEnv>, memberId: number, extra: Pick<PageProps, 'error' | 'year' | 'target'> = {}, status: 200 | 400 = 200) {
  const user = c.get('user');
  const admin = user.role === 'admin';
  const [people, list, site, row] = await Promise.all([
    listPeople(c.env.DB),
    goalsOf(c.env.DB, memberId),
    getSiteSettings(c.env.DB),
    getUserById(c.env.DB, memberId),
  ]);
  const whose = people.find((p) => p.id === memberId);
  if (!whose) return c.notFound();
  const shared = !!c.env.FEDERATION_PRIVATE_KEY && site.namesToConnections && site.goalsToConnections && !!row?.displayName;
  c.status(status);
  return page(
    c,
    c.get('i18n').t('nav.goals'),
    <GoalsPage
      whose={whose}
      self={memberId === user.id}
      me={user.id}
      admin={admin}
      people={people}
      list={list}
      today={todayOf(c)}
      shared={shared}
      {...extra}
    />,
  );
}

goals.get('/goals', async (c) => {
  const memberId = whoseGoals(c, c.req.query('member'));
  if (memberId === null) return c.text(c.get('i18n').t('goals.see_own'), 403);
  return render(c, memberId);
});

goals.post('/goals', async (c) => {
  const { t } = c.get('i18n');
  const body = await c.req.parseBody();
  const memberId = whoseGoals(c, typeof body['userId'] === 'string' ? body['userId'] : undefined);
  if (memberId === null) return c.text(t('goals.set_own'), 403);
  const year = Number(body['year']);
  const rawTarget = typeof body['target'] === 'string' ? body['target'] : '';
  const target = parseGoalTarget(rawTarget);
  if (!settableYears(todayOf(c)).includes(year)) {
    return render(c, memberId, { error: t('goals.error_year'), target: rawTarget }, 400);
  }
  if (target === null) {
    return render(c, memberId, { error: t('goals.error_target', { max: MAX_GOAL_TARGET }), year, target: rawTarget }, 400);
  }
  const user = c.get('user');
  if (!(await setGoal(c.env.DB, memberId, year, target, { id: user.id, admin: user.role === 'admin' }))) return c.notFound();
  return c.redirect(memberId === user.id ? '/goals' : `/goals?member=${memberId}`);
});

goals.post('/goals/:id/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const goal = Number.isSafeInteger(id) ? await getGoal(c.env.DB, id) : null;
  if (!goal) return c.notFound();
  const user = c.get('user');
  const admin = user.role === 'admin';
  if (goal.userId !== user.id && !admin) return notYours(c);
  await deleteGoal(c.env.DB, id, { id: user.id, admin });
  return c.redirect(goal.userId === user.id ? '/goals' : `/goals?member=${goal.userId}`);
});

export default goals;

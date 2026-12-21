// What the Overview leads with (ARCH.md §16 #132): the member's own open reads, then the shelves; a suggestion, tonight's
// pickers and a goal not yet set come after.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { addProgress, createLibrary, OVERVIEW_READING_LIMIT, setGoal, startRead } from '../src/db/queries';
import { todayIn } from '../src/lib/dates';
import { actor, as, book, html, member, openReadOf, rows } from './member-helpers';

const inOrder = (page: string, ...parts: string[]) => {
  const at = parts.map((p) => page.indexOf(p));
  expect(at.every((n) => n >= 0), `${parts.join(' | ')}: ${at.join(', ')}`).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};

describe('the Overview', () => {
  it('leads with the member’s own open books, a page recorded from there landing back there', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Shelf');
    const mine = await book(asha, { libraryId: shelf.id, title: 'Mine', length: 400 });
    const his = await book(asha, { libraryId: shelf.id, title: 'His' });
    await book(asha, { libraryId: shelf.id, title: 'Unread' });
    await startRead(env.DB, mine.id, '2026-08-01', asha.id);
    await addProgress(env.DB, mine.id, 100, asha.id);
    await startRead(env.DB, his.id, '2026-09-01', ravi.id);

    const page = await html(asha, '/');
    inOrder(page, 'id="reading-now-head"', '>Mine</a>', '>Shelves</p>', 'id="read-next-head"', 'No reading goal for');
    const reading = page.slice(page.indexOf('id="reading-now-head"'), page.indexOf('>Shelves</p>'));
    expect(reading).not.toContain('His');
    expect(reading).toContain('<input type="hidden" name="back" value="home"/>');

    const saved = await as(asha, `/items/${mine.id}/progress`, { body: { page: '150', back: 'home' } });
    expect(saved.headers.get('location')).toBe('/');
    expect(await rows('SELECT page FROM reading_progress WHERE read_id = ?1 ORDER BY id DESC LIMIT 1', await openReadOf(mine.id, asha))).toEqual([{ page: 150 }]);
    // a refusal is said where refusals are said
    const refused = await as(asha, `/items/${mine.id}/progress`, { body: { page: '0', back: 'home' } });
    expect(refused.headers.get('location')).toBe(`/now?refused=${mine.id}&why=page`);
  });

  it('with nothing open suggests a book before the shelves, and shows a goal once there is one', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Shelf');
    await book(asha, { libraryId: shelf.id, title: 'Unread' });
    const page = await html(asha, '/');
    expect(page).not.toContain('reading-now-head');
    inOrder(page, 'id="read-next-head"', '>Shelves</p>', 'No reading goal for');
    await setGoal(env.DB, asha.id, Number(todayIn('UTC').slice(0, 4)), 12, actor(asha));
    const set = await html(asha, '/');
    expect(set).not.toContain('No reading goal for');
    inOrder(set, 'class="goal"', 'id="read-next-head"', '>Shelves</p>');
    expect(set.match(/id="goal"/g)).toHaveLength(1);
  });

  it('lists only the last few open books', async () => {
    const asha = await member('asha', 'admin');
    for (let i = 0; i <= OVERVIEW_READING_LIMIT; i++) {
      const b = await book(asha, { title: `Open ${i}` });
      await startRead(env.DB, b.id, `2026-08-0${i + 1}`, asha.id);
    }
    const page = await html(asha, '/');
    const reading = page.slice(page.indexOf('id="reading-now-head"'), page.indexOf('>Shelves</p>'));
    expect(reading.match(/class="now-card"/g)).toHaveLength(OVERVIEW_READING_LIMIT);
    expect(reading).not.toContain('Open 0<');
  });
});

// ARCH.md §16 #119: a CSV column nobody recognises becomes a private custom field of its name — never `details`,
// which share pages publish whole. Held here: what each mapper calls unknown, the fields an import makes (one
// statement, in the items' batch), the household's limit, a member's import, names and values that can't be a
// field's, the round trips, and that a share page shows nothing of it until an admin switches the field on.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createCustomField, createLibrary, createShare, listCustomFields } from '../src/db/queries';
import { budgeted, type Budget } from '../src/federation/budget';
import app from '../src/index';
import { CUSTOM_FIELD_LIMIT, planUnknownColumns } from '../src/lib/custom';
import { EXPORT_COLUMNS, mapGoodreadsRow, mapLibibRow, mapLibraryThingRow, mapStoryGraphRow, PRIVATE_COLUMNS } from '../src/lib/csv';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import { as, member, rows, type Member } from './member-helpers';

const OPTS = { defaultType: 'book', musicAsVinyl: true } as const;

/** RFC 4180, as public/import.js parses it in the browser. */
function parseCsv(text: string): Record<string, string>[] {
  const out: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.length > 1 || row[0] !== '') out.push(row);
      row = [];
    } else cell += ch;
  }
  const [header, ...lines] = out;
  return lines.map((cells) => Object.fromEntries(header!.map((h, i) => [h, cells[i] ?? ''])));
}

const importRows = async (who: Member, libraryId: number, list: Array<Record<string, string>>, dryRun = false) => {
  const res = await as(who, '/api/import', { json: { libraryId, rows: list, dryRun } });
  expect(res.status).toBe(200);
  return (await res.json()) as { inserted?: number; merged?: number; unknown: ReturnType<typeof planUnknownColumns>['report'] };
};

const customOf = async (title: string) => {
  const [item] = await rows<{ custom: string; details: string }>('SELECT custom, details FROM items WHERE title = ?1 ORDER BY id DESC LIMIT 1', title);
  const fields = await listCustomFields(env.DB);
  const byId = new Map(fields.map((f) => [String(f.id), f.name]));
  return {
    custom: Object.fromEntries(Object.entries(JSON.parse(item!.custom) as Record<string, unknown>).map(([id, v]) => [byId.get(id) ?? `#${id}`, v])),
    details: JSON.parse(item!.details) as Record<string, unknown>,
  };
};

describe('what a mapper calls unknown', () => {
  it('libib: its own catalogue columns stay in details; a column nobody knows is unknown, by the name the file wrote', () => {
    const m = mapLibibRow({ Title: 'Kind of Blue', Ensemble: 'Miles Davis Sextet', ESRB: 'E', 'Signed By': 'Asha', 'Shelf mark ': 'B-12', Empty: '' }, OPTS)!;
    expect(JSON.parse(m.item.details as string)).toEqual({ ensemble: 'Miles Davis Sextet', esrb: 'E' });
    expect(m.unknown).toEqual([
      { name: 'Signed By', value: 'Asha' },
      { name: 'Shelf mark ', value: 'B-12' },
    ]);
    expect(mapLibibRow({ Title: 'Plain' }, OPTS)!).not.toHaveProperty('unknown');
  });

  it('keeps a column whose header isn’t in Latin letters, or is no letters at all — each its own, none lost', () => {
    const row = { Title: 'Война и мир', 'Подарок от': 'Ravi', 'பரிசு': 'Asha', '#': '12', '№': '7', '   ': 'nothing' };
    const expected = [
      { name: 'Подарок от', value: 'Ravi' },
      { name: 'பரிசு', value: 'Asha' },
      { name: '#', value: '12' },
      { name: '№', value: '7' },
    ];
    expect(mapLibibRow(row, OPTS)!.unknown).toEqual(expected);
    expect(mapGoodreadsRow({ ...row, 'Exclusive Shelf': 'read' })!.unknown).toEqual(expected);
    expect(mapStoryGraphRow({ ...row, 'Read Status': 'read', 'Dates Read': '' })!.unknown).toEqual(expected);
    expect(mapLibraryThingRow({ ...row, 'Primary Author': 'Tolstoy, Leo', 'Entry Date': '' })!.unknown).toEqual(expected);
  });

  it('Goodreads, StoryGraph and LibraryThing likewise: their own facts in details, anything else unknown', () => {
    const gr = mapGoodreadsRow({ Title: 'Kindred', 'Exclusive Shelf': 'read', Binding: 'Paperback', 'Average Rating': '4.3', 'Gift From': 'Ravi' })!;
    expect(JSON.parse(gr.item.details as string)).toEqual({ binding: 'Paperback', average_rating: '4.3' });
    expect(gr.unknown).toEqual([{ name: 'Gift From', value: 'Ravi' }]);
    const sg = mapStoryGraphRow({ Title: 'Kindred', 'Read Status': 'read', 'Dates Read': '', Contributors: 'Someone', 'Gift From': 'Ravi' })!;
    expect(JSON.parse(sg.item.details as string)).toEqual({ contributors: 'Someone' });
    expect(sg.unknown).toEqual([{ name: 'Gift From', value: 'Ravi' }]);
    const lt = mapLibraryThingRow({ Title: 'Kindred', 'Primary Author': 'Butler, Octavia', 'Book Id': '7', Subjects: 'Sf', 'Dewey Decimal': '813', 'Gift From': 'Ravi' })!;
    expect(JSON.parse(lt.item.details as string)).toEqual({ subjects: 'Sf', dewey_decimal: '813', librarything_book_id: '7' });
    expect(lt.unknown).toEqual([{ name: 'Gift From', value: 'Ravi' }]);
  });

  it('a private column is neither details nor a field, and a column named as one of Nalanda’s own is left out and said', () => {
    for (const mapper of [
      (extra: Record<string, string>) => mapLibibRow({ Title: 'T', ...extra }, OPTS)!,
      (extra: Record<string, string>) => mapGoodreadsRow({ Title: 'T', 'Exclusive Shelf': 'read', ...extra })!,
      (extra: Record<string, string>) => mapStoryGraphRow({ Title: 'T', 'Read Status': 'read', 'Dates Read': '', ...extra })!,
      (extra: Record<string, string>) => mapLibraryThingRow({ Title: 'T', 'Primary Author': 'A', 'Entry Date': '', ...extra })!,
    ]) {
      const private_ = Object.fromEntries([...PRIVATE_COLUMNS].map((c) => [c, 'SECRET']));
      // every column of Nalanda's own, bar the ones another format keeps deliberately: a Goodreads ISBN cell that isn't
      // one stays in details as text, and LibraryThing's Length is the book's physical size
      const own = Object.fromEntries(EXPORT_COLUMNS.filter((c) => !['title', 'isbn13', 'length'].includes(c)).map((c) => [c, 'SECRET']));
      const m = mapper({ ...private_, ...own });
      expect(m.unknown ?? []).toEqual([]);
      expect(JSON.stringify(JSON.parse(m.item.details as string))).not.toContain('SECRET');
      // `details` and `custom` are among the ones no other format reads: named in `reserved` or private, never kept
      expect([...(m.reserved ?? []), ...PRIVATE_COLUMNS]).toContain('details');
    }
  });

  it('reads libib’s ISBN column however it is spelled: the export’s `ean_isbn13`, the screens’ "EAN/ISBN13"', () => {
    for (const header of ['ean_isbn13', 'EAN_ISBN13', 'EAN/ISBN13', 'EAN ISBN13']) {
      const m = mapLibibRow({ title: 'Piranesi', [header]: '9781635575637', 'UPC/ISBN10': '1635575638' }, OPTS)!;
      expect(m.item.isbn13, header).toBe('9781635575637');
      expect(m.item.isbn10Upc).toBe('1635575638');
      expect(m.unknown, header).toBeUndefined();
      expect(m.item.details).toBe('{}');
    }
  });
});

describe('the plan', () => {
  const field = (id: number, name: string, kind: 'text' | 'bool' | 'date' = 'text') => ({ id, name, kind, position: id, onShares: false, createdAt: '' });

  it('matches a field here by name, case and spacing aside, checks the value by its kind, and makes text fields for the rest', () => {
    const plan = planUnknownColumns(
      [
        { unknown: [{ name: 'signed', value: 'true' }, { name: ' Bought   on', value: 'yesterday' }, { name: 'Shelf mark', value: 'B-12' }], custom: '{"9":"kept"}' },
        { unknown: [{ name: 'SHELF MARK', value: 'C-1' }, { name: 'Bought on', value: '2020-02-29' }] },
        {},
      ],
      [field(1, 'Signed', 'bool'), field(2, 'Bought on', 'date')],
      true,
    );
    expect(plan.create).toEqual(['Shelf mark']);
    expect(plan.rows).toEqual([
      { custom: '{"1":true,"9":"kept"}', fresh: { 'Shelf mark': 'B-12' } },
      { custom: '{"2":"2020-02-29"}', fresh: { 'Shelf mark': 'C-1' } },
      { custom: '{}', fresh: {} },
    ]);
    expect(plan.report).toMatchObject({ created: ['Shelf mark'], filled: ['Signed', 'Bought on'], values: 4, unfit: 1 });
  });

  it('makes no field for a column with no value that fits, a name no field can have, or past the household’s limit — and says which', () => {
    const long = 'x'.repeat(501);
    const plan = planUnknownColumns(
      [
        {
          unknown: [
            { name: 'Too long a value', value: long },
            { name: 'n'.repeat(41), value: 'v' },
            ...Array.from({ length: CUSTOM_FIELD_LIMIT }, (_, i) => ({ name: `Column ${i + 1}`, value: 'v' })),
          ],
          reserved: ['Details'],
        },
      ],
      [field(1, 'Signed', 'bool')],
      true,
    );
    expect(plan.create).toEqual(Array.from({ length: CUSTOM_FIELD_LIMIT - 1 }, (_, i) => `Column ${i + 1}`));
    expect(plan.report.full).toEqual([`Column ${CUSTOM_FIELD_LIMIT}`]);
    expect(plan.report.unusable).toEqual(['n'.repeat(41)]);
    expect(plan.report.reserved).toEqual(['Details']);
    expect(plan.report.unfit).toBe(1);
    expect(plan.report.created).not.toContain('Too long a value');
  });

  it('a member’s import fills the fields already here and makes none', () => {
    const plan = planUnknownColumns([{ unknown: [{ name: 'Signed', value: '1' }, { name: 'Shelf mark', value: 'B-12' }] }], [field(1, 'Signed', 'bool')], false);
    expect(plan.create).toEqual([]);
    expect(plan.rows).toEqual([{ custom: '{"1":true}', fresh: {} }]);
    expect(plan.report).toMatchObject({ filled: ['Signed'], member: ['Shelf mark'], created: [], values: 1 });
  });
});

describe('an import', () => {
  it('an admin’s: unknown columns become private text fields in the items’ own batch, and nothing reaches details or a share page', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Ours', libraryId: shelf.id });
    const file: Array<Record<string, string>> = [
      { Title: 'Piranesi', Creators: 'Susanna Clarke', 'Signed By': 'SENTINEL-SIGNER', 'Insurance Ref': 'SENTINEL-POLICY', Ensemble: 'A fact' },
      { Title: 'Kindred', Creators: 'Octavia Butler', 'Signed By': '', 'Insurance Ref': 'SENTINEL-POLICY-2', 'Never Filled': '' },
    ];
    const preview = await importRows(asha, shelf.id, file, true);
    expect(preview.unknown).toMatchObject({ created: ['Signed By', 'Insurance Ref'], filled: [], full: [], values: 3, unfit: 0 });
    expect(await listCustomFields(env.DB)).toEqual([]); // a preview writes nothing

    const done = await importRows(asha, shelf.id, file);
    expect(done).toMatchObject({ inserted: 2, unknown: { created: ['Signed By', 'Insurance Ref'], values: 3 } });
    const fields = await listCustomFields(env.DB);
    expect(fields.map((f) => [f.name, f.kind, f.onShares, f.position])).toEqual([
      ['Signed By', 'text', false, 1],
      ['Insurance Ref', 'text', false, 2],
    ]);
    expect(await customOf('Piranesi')).toEqual({ custom: { 'Signed By': 'SENTINEL-SIGNER', 'Insurance Ref': 'SENTINEL-POLICY' }, details: { ensemble: 'A fact' } });
    expect(await customOf('Kindred')).toEqual({ custom: { 'Insurance Ref': 'SENTINEL-POLICY-2' }, details: {} });

    // the item's own page shows it; the share page and its item pages show nothing of it — not the value, not the name
    const { id } = (await rows<{ id: number }>("SELECT id FROM items WHERE title = 'Piranesi'"))[0]!;
    expect(await (await as(asha, `/items/${id}`)).text()).toContain('SENTINEL-SIGNER');
    clearSharePageCache();
    for (const path of [`/share/${share.token}`, `/share/${share.token}/items/${id}`, `/share/${share.token}/feed.atom`]) {
      const body = await (await as(null, path)).text();
      expect(body, path).toContain('Piranesi');
      expect(body, path).not.toMatch(/SENTINEL|Signed By|Insurance Ref/);
    }

    // a second batch finds the fields there: nothing made twice, the values on the same fields
    const again = await importRows(asha, shelf.id, [{ Title: 'Dawn', 'signed by': 'Ravi' }]);
    expect(again.unknown).toMatchObject({ created: [], filled: ['Signed By'], values: 1 });
    expect(await listCustomFields(env.DB)).toHaveLength(2);
    expect((await customOf('Dawn')).custom).toEqual({ 'Signed By': 'Ravi' });
  });

  it('stops at the household’s limit: the columns that fit are made, the rest skipped by name — never into details', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    for (let i = 1; i <= CUSTOM_FIELD_LIMIT - 2; i++) expect(await createCustomField(env.DB, { name: `Field ${i}`, kind: 'text', onShares: false })).toBe('created');
    const done = await importRows(asha, shelf.id, [{ Title: 'Piranesi', One: '1', Two: '2', Three: 'SENTINEL-3', Four: 'SENTINEL-4' }]);
    expect(done.unknown).toMatchObject({ created: ['One', 'Two'], full: ['Three', 'Four'], values: 2 });
    expect(await listCustomFields(env.DB)).toHaveLength(CUSTOM_FIELD_LIMIT);
    expect(await customOf('Piranesi')).toEqual({ custom: { One: '1', Two: '2' }, details: {} });
    expect(await rows("SELECT id FROM items WHERE details LIKE '%SENTINEL%' OR custom LIKE '%SENTINEL%'")).toEqual([]);
  });

  it('the statement that makes the fields holds the limit itself, whatever it was asked for', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    // a plan made against a stale list of fields: the household filled up in between
    const stale = await listCustomFields(env.DB);
    for (let i = 1; i <= CUSTOM_FIELD_LIMIT - 1; i++) await createCustomField(env.DB, { name: `Field ${i}`, kind: 'text', onShares: false });
    const { importItems, withUnknownColumns } = await import('../src/db/queries');
    const planned = withUnknownColumns(
      env.DB,
      [{ item: { libraryId: shelf.id, title: 'Late', addedBy: asha.id, details: '{}' }, tags: [], unknown: [{ name: 'One', value: '1' }, { name: 'Two', value: '2' }, { name: 'field 1', value: 'dup' }] }],
      stale,
      true,
    );
    await importItems(env.DB, planned.rows, [], planned.lead);
    const fields = await listCustomFields(env.DB);
    expect(fields).toHaveLength(CUSTOM_FIELD_LIMIT);
    expect(fields.at(-1)!.name).toBe('One');
    // "Two" found no room and brings nothing; "field 1" was made by someone else meanwhile and its value lands on theirs
    expect((await customOf('Late')).custom).toEqual({ One: '1', 'Field 1': 'dup' });
  });

  it('a member’s import: values onto the fields already here, no field made, and the report says which columns were left', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    expect(await createCustomField(env.DB, { name: 'Signed By', kind: 'text', onShares: false })).toBe('created');
    const done = await importRows(ravi, shelf.id, [{ Title: 'Piranesi', 'signed by': 'Asha', 'Insurance Ref': 'SENTINEL-POLICY' }]);
    expect(done.unknown).toMatchObject({ created: [], filled: ['Signed By'], member: ['Insurance Ref'], values: 1 });
    expect((await listCustomFields(env.DB)).map((f) => f.name)).toEqual(['Signed By']);
    expect(await customOf('Piranesi')).toEqual({ custom: { 'Signed By': 'Asha' }, details: {} });
    expect(await rows("SELECT id FROM items WHERE details LIKE '%SENTINEL%' OR custom LIKE '%SENTINEL%'")).toEqual([]);
    void asha;
  });

  it('a reading-site file: a new book takes its unknown columns, a row merged onto a book here brings none, and no field is made for it alone', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await importRows(asha, shelf.id, [{ Title: 'Kindred', Creators: 'Octavia Butler' }]);
    const gr = (extra: Record<string, string>) => ({ Title: 'Kindred', Author: 'Octavia Butler', 'Exclusive Shelf': 'read', Binding: 'Paperback', ...extra });
    const merged = await importRows(asha, shelf.id, [gr({ 'Gift From': 'Ravi' })]);
    expect(merged).toMatchObject({ merged: 1, inserted: 0, unknown: { created: [], values: 0 } });
    expect(await listCustomFields(env.DB)).toEqual([]);
    const added = await importRows(asha, shelf.id, [{ ...gr({ 'Gift From': 'Ravi' }), Title: 'Dawn' }]);
    expect(added).toMatchObject({ merged: 0, inserted: 1, unknown: { created: ['Gift From'], values: 1 } });
    expect(await customOf('Dawn')).toEqual({ custom: { 'Gift From': 'Ravi' }, details: { binding: 'Paperback' } });
  });

  it('costs the same D1 calls with twelve unknown columns as with one', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const calls = async (list: Array<Record<string, string>>) => {
      const budget: Budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request('http://nalanda.test/api/import', {
          method: 'POST',
          headers: { origin: 'http://nalanda.test', cookie: asha.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ libraryId: shelf.id, rows: list }),
        }),
        { ...env, DB: budgeted(env.DB, budget) },
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      return 1000 - budget.left;
    };
    const none = await calls([{ Title: 'A' }, { Title: 'B' }]);
    const one = await calls([{ Title: 'C', 'Col 1': 'v' }, { Title: 'D', 'Col 1': 'w' }]);
    const many = await calls(Array.from({ length: 50 }, (_, r) => ({ Title: `E${r}`, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Wide ${i}`, `v${r}`])) })));
    expect(one).toBe(none + 1); // the household's fields, read once
    expect(many).toBe(one);
  });
});

describe('round trips', () => {
  it('a generic CSV → import → export → import is stable: the same fields, the same values, nothing in details', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const second = await createLibrary(env.DB, 'Copy');
    await importRows(asha, shelf.id, [
      { Title: 'Piranesi', Author: 'Susanna Clarke', ISBN: '978-1635575637', Translator: 'Nobody', 'Signed By': 'Asha, at the launch', Row: '12' },
      { Title: 'Kindred', Author: 'Octavia Butler', ISBN: '0807083690', Row: '13' },
    ]);
    const first = parseCsv(await (await as(asha, `/export.csv?library=${shelf.id}`)).text());
    // a spreadsheet's Author and ISBN are the item's own, not fields
    expect(first.map((l) => [l['title'], l['creators'], l['isbn13'], l['isbn10_upc'], l['custom'], l['details']])).toEqual([
      ['Piranesi', 'Susanna Clarke', '9781635575637', '', '{"Translator":"Nobody","Signed By":"Asha, at the launch","Row":"12"}', ''],
      ['Kindred', 'Octavia Butler', '', '0807083690', '{"Row":"13"}', ''],
    ]);
    const back = await importRows(asha, second.id, first);
    expect(back).toMatchObject({ inserted: 2, unknown: { created: [], filled: [], values: 0 } }); // its own file has no unknown column
    const again = parseCsv(await (await as(asha, `/export.csv?library=${second.id}`)).text());
    // (a libib row has no language; a Nalanda row with none takes the household's, as before)
    const comparable = (l: Record<string, string>) => ({ ...l, library: '', added_at: '', language: '' });
    expect(again.map(comparable)).toEqual(first.map(comparable));
    expect(await listCustomFields(env.DB)).toHaveLength(3);
    // and once more round: from here on the file is exactly itself
    const third = await createLibrary(env.DB, 'Copy 2');
    await importRows(asha, third.id, again);
    const last = parseCsv(await (await as(asha, `/export.csv?library=${third.id}`)).text());
    expect(last.map((l) => ({ ...l, library: '', added_at: '' }))).toEqual(again.map((l) => ({ ...l, library: '', added_at: '' })));
  });

  it('this version’s own export → import is unchanged by any of it: no field made, the custom cell by name as before', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const second = await createLibrary(env.DB, 'Copy');
    expect(await createCustomField(env.DB, { name: 'Signed', kind: 'bool', onShares: true })).toBe('created');
    const [signed] = await listCustomFields(env.DB);
    await env.DB.prepare("INSERT INTO items (library_id, media_type, title, status, copies, details, custom, added_by, language) VALUES (?1, 'vinyl', 'Blue', 'not_started', 1, ?2, ?3, ?4, 'en')")
      .bind(shelf.id, JSON.stringify({ discogs_id: 123, format: 'LP' }), JSON.stringify({ [signed!.id]: true }), asha.id)
      .run();
    const first = parseCsv(await (await as(asha, `/export.csv?library=${shelf.id}`)).text());
    const back = await importRows(asha, second.id, first);
    expect(back.unknown).toEqual({ created: [], filled: [], full: [], member: [], unusable: [], reserved: [], values: 0, unfit: 0 });
    const again = parseCsv(await (await as(asha, `/export.csv?library=${second.id}`)).text());
    const comparable = (l: Record<string, string>) => ({ ...l, library: '', added_at: '' });
    expect(again.map(comparable)).toEqual(first.map(comparable));
    expect(again[0]!['custom']).toBe('{"Signed":true}');
    expect(JSON.parse(again[0]!['details']!)).toEqual({ discogs_id: 123, format: 'LP' });
    expect(await listCustomFields(env.DB)).toHaveLength(1);
  });
});

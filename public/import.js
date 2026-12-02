// libib CSV import: parse the file HERE in the browser (RFC 4180, handles quoted
// newlines), then POST small JSON batches — the Worker never parses CSV (10 ms CPU cap).

// Neither form here is ever submitted: the buttons below do the work, a batch at a time. Enter in a field would
// otherwise post the page to itself — refused here, by the script that owns the forms, where each used to carry an
// inline onsubmit (no page has an inline handler: the Content-Security-Policy, ARCH.md §16 #118).
for (const id of ['import-form', 'kindle-form']) {
  document.getElementById(id)?.addEventListener('submit', (e) => e.preventDefault());
}

// Cover backfill: same client-drives-the-loop pattern; each request handles a small
// batch so the Worker stays inside its subrequest budget.
(() => {
  const backfillBtn = document.getElementById('backfill-run');
  const backfillStatus = document.getElementById('backfill-status');
  if (!backfillBtn || !backfillStatus) return;
  // "1 row", "2 rows": a count and its noun, singular for one
  const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

  backfillBtn.addEventListener('click', async () => {
    backfillBtn.disabled = true;
    let after = 0;
    let tried = 0;
    let found = 0;
    let byTitle = 0;
    let enriched = 0;
    backfillStatus.textContent = 'Fetching covers and details…';
    for (;;) {
      let res;
      try {
        res = await fetch('/api/backfill-covers', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ after }),
        });
      } catch {
        res = null;
      }
      if (!res || !res.ok) {
        backfillStatus.textContent += `\nStopped: request failed${res ? ` (${res.status})` : ''}. Click again to continue from where it left off.`;
        backfillBtn.disabled = false;
        return;
      }
      const d = await res.json();
      tried += d.tried;
      found += d.found;
      byTitle += d.byTitle ?? 0;
      enriched += d.enriched ?? 0;
      after = d.lastId;
      backfillStatus.textContent = `Scanned ${plural(tried, 'item')} — ${plural(found, 'cover')} added, ${enriched} ${enriched === 1 ? 'detail' : 'details'} filled…`;
      if (d.done) break;
      await new Promise((r) => setTimeout(r, 300)); // politeness gap between batches
    }
    backfillStatus.textContent =
      `Done: ${plural(found, 'cover')} added` +
      (byTitle ? ` (${byTitle} matched by title/author — worth a quick skim)` : '') +
      `, ${enriched} ${enriched === 1 ? 'description or detail' : 'descriptions or details'} filled, ${tried - found} still without a cover. ` +
      'Safe to re-run any time.';
    backfillBtn.disabled = false;
  });
})();

(() => {
  const fileInput = document.getElementById('import-file');
  const previewBtn = document.getElementById('import-preview');
  const runBtn = document.getElementById('import-run');
  const status = document.getElementById('import-status');
  if (!fileInput || !previewBtn || !runBtn) return;
  // "1 row", "2 rows": a count and its noun, singular for one
  const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

  const BATCH = 200;
  // …and at this much text (UTF-16 units; a batch's JSON is at most a few times that in bytes, under the 8 MB the
  // server reads of one — ARCH.md §16 #123); a row with more still goes, alone.
  const CHARS_PER_BATCH = 1_500_000;
  // A Nalanda export's loans cost the server about what a row does each, so a batch also stops at this many
  // (ARCH.md §16 #57); a row with more still goes, alone.
  const LOANS_PER_BATCH = 1000;
  let rows = null;
  let format = null; // what the server read the file as: from the preview, or from each batch that landed
  let ratingMax = null; // the file's largest rating: says whether a Calibre file rates out of ten or of five (ARCH.md §16 #124)

  /** [start, end) of each batch: at most BATCH rows, and at most LOANS_PER_BATCH loans unless one row has more. */
  function batches(all) {
    const out = [];
    let start = 0;
    let loans = 0;
    let chars = 0;
    const size = (row) => Object.values(row).reduce((n, cell) => n + String(cell).length + 8, 0);
    // the column as the server reads it, whatever its case
    const key = Object.keys(all[0] || {}).find((k) => k.trim().toLowerCase() === 'loans');
    for (let i = 0; i < all.length; i++) {
      const n = key && all[i][key] ? all[i][key].split(';').length : 0;
      const s = size(all[i]);
      if (i > start && (i - start === BATCH || loans + n > LOANS_PER_BATCH || chars + s > CHARS_PER_BATCH)) {
        out.push([start, i]);
        start = i;
        loans = 0;
        chars = 0;
      }
      loans += n;
      chars += s;
    }
    if (start < all.length) out.push([start, all.length]);
    return out;
  }

  // picking a different file invalidates previously parsed rows
  fileInput.addEventListener('change', () => { rows = null; format = null; ratingMax = null; });
  const dateBox = () => document.getElementById('import-dates');

  const say = (msg) => { status.textContent = msg; };
  const append = (msg) => { status.textContent += `\n${msg}`; };

  // What the columns nobody recognises become (ARCH.md §16 #119): private custom fields of their names — never the
  // item's details, which share pages show — and every column left out, by name, with why. `u` is the server's report
  // for a preview's sample, or the batches' reports joined (joinUnknown); `will` words it for a preview.
  const KEYS = ['created', 'filled', 'full', 'member', 'unusable', 'reserved'];
  function joinUnknown(into, u) {
    if (!u) return into;
    for (const k of KEYS) for (const name of u[k] ?? []) if (!into[k].includes(name)) into[k].push(name);
    // a field one batch made is one the next finds already here
    into.filled = into.filled.filter((name) => !into.created.includes(name));
    into.values += u.values ?? 0;
    into.unfit += u.unfit ?? 0;
    return into;
  }
  // Rows left out for a value longer than its field takes (ARCH.md §16 #123): skipped whole, never cut to fit, and
  // said by what was too long — "3 rows left out: a title longer than 500 characters". `list` is the server's
  // [{ reason, rows }] for a preview's sample, or the batches' joined (joinTooLong).
  function joinTooLong(into, list) {
    for (const t of list ?? []) into.set(t.reason, (into.get(t.reason) ?? 0) + t.rows);
    return into;
  }
  // a merge adds the file's tags only while a book holds fewer than the 50 its form takes (ARCH.md §16 #123)
  const tagsFullLine = (n, will) =>
    `Tags: ${plural(n, 'matched book')} ${will ? (n === 1 ? 'has' : 'have') : 'had'} no room for all of the file’s tags — a book holds 50 — so ${n === 1 ? 'it' : 'they'} ${will ? 'will take' : 'took'} the first that fit, in the file’s order, and the rest of ${n === 1 ? 'its row' : 'their rows'} ${will ? 'still merges' : 'merged'}.`;
  const countTooLong = (reasons) => [...reasons.values()].reduce((n, rows) => n + rows, 0);
  function sayTooLong(reasons, will) {
    for (const [reason, n] of reasons) {
      append(will
        ? `${plural(n, 'row')} would be left out: ${reason}. Nothing is cut to fit — shorten the value in the file to bring ${n === 1 ? 'it' : 'them'} in.`
        : `${plural(n, 'row')} left out: ${reason}. Nothing of ${n === 1 ? 'it' : 'them'} was imported, and nothing is cut to fit — shorten the value in the file and import ${n === 1 ? 'that row' : 'those rows'} again.`);
    }
  }

  const noUnknown = () => ({ created: [], filled: [], full: [], member: [], unusable: [], reserved: [], values: 0, unfit: 0 });
  function sayUnknown(u, will, where) {
    if (!u) return;
    const list = (names) => names.join(', ');
    if (u.created.length) {
      append(`Columns not recognised ${where} ${will ? 'will become' : 'became'} private custom fields, shown on the item’s page and never on a share page unless an admin switches the field on under Members: ${list(u.created)}.`);
    }
    if (u.filled.length) append(`Columns that match a custom field here ${will ? 'will fill' : 'filled'} it: ${list(u.filled)}.`);
    if (u.full.length) append(`Not imported — the household already has all the custom fields it can (remove one under Members, or rename the column to a field that exists): ${list(u.full)}.`);
    if (u.member.length) append(`Not imported — only an admin’s import adds a custom field (ask an admin to add fields of these names under Members first, or to run the import): ${list(u.member)}.`);
    if (u.unusable.length) append(`Not imported — a custom field’s name holds at most 40 characters: ${list(u.unusable)}.`);
    if (u.reserved.length) append(`Not imported — named as one of Nalanda’s own columns, which this kind of file doesn’t carry: ${list(u.reserved)}.`);
    if (u.unfit) append(`${plural(u.unfit, 'value')} in those columns ${u.unfit === 1 ? 'doesn’t' : 'don’t'} fit (text holds at most 500 characters; a date field takes a date as 2026-10-01; a yes/no field takes true or false) and ${u.unfit === 1 ? 'is' : 'are'} left out.`);
  }

  function parseCsv(text) {
    const out = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field); field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.length > 1 || row[0] !== '') out.push(row);
        row = [];
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); if (row.length > 1 || row[0] !== '') out.push(row); }
    return out;
  }

  async function loadRows() {
    const file = fileInput.files?.[0];
    if (!file) { say('Pick a CSV file first.'); return null; }
    const text = await file.text();
    // calibredb's JSON (ARCH.md §16 #124) becomes the rows a CSV would have given; anything else is read as CSV
    // Relative: a classic script's import() resolves against the page (/import → /calibre.js), and in
    // test/import-batches.spec.ts, which runs this file in workerd, against this file (public/calibre.js).
    const calibre = await import('./calibre.js');
    let loaded = calibre.calibreJsonRows(text);
    if (!loaded) {
      const table = parseCsv(text);
      if (table.length < 2) { say('That file has no data rows.'); return null; }
      const headers = table[0].map((h) => h.trim());
      loaded = table.slice(1).map((cells) => {
        const obj = {};
        headers.forEach((h, i) => { if (h) obj[h] = cells[i] ?? ''; });
        return obj;
      });
    }
    ratingMax = calibre.ratingMax(loaded);
    return loaded;
  }

  // what a Calibre import gave the books it matched, each with how many books — "the e-book format for 12, an ISBN for 3"
  function calibreGains(a) {
    return [
      a.formats ? `the e-book or audiobook format for ${a.formats}` : '',
      a.isbns ? `an ISBN for ${a.isbns}` : '',
      a.editions ? `the file’s ISBN as another edition (“also held as”) for ${a.editions}` : '',
      a.series ? `a series for ${a.series}` : '',
      a.tags ? `new tags for ${a.tags}` : '',
      a.ratings ? `your rating for ${a.ratings}` : '',
    ].filter(Boolean).join(', ');
  }
  const noGains = () => ({ formats: 0, isbns: 0, editions: 0, series: 0, tags: 0, ratings: 0 });
  // rows left out, each kind with its reason
  const LEFT = { no_title: 'no title' };
  // "no title" for one kind of reason; "no title: 1, …" once there are several, so each count has its reason
  const leftOut = (left) => {
    const kinds = Object.entries(left ?? {}).filter(([, n]) => n);
    return kinds.length === 1 ? (LEFT[kinds[0][0]] ?? kinds[0][0]) : kinds.map(([why, n]) => `${LEFT[why] ?? why}: ${n}`).join(', ');
  };

  function options(dryRun, batch) {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        libraryId: Number(document.getElementById('import-library').value),
        defaultType: document.getElementById('import-default-type').value,
        musicAsVinyl: document.getElementById('import-music-as-vinyl').checked,
        dates: dateBox()?.checked === true, // a matched book's date added from the file too (ARCH.md §16 #90)
        // a Calibre catalogue's e-books: owned copies unless the page says otherwise, the same for every batch (§16 #124)
        calibreOwned: document.getElementById('import-calibre-not-owned')?.checked !== true,
        ...(ratingMax === null ? {} : { ratingMax }),
        dryRun,
        rows: batch,
      }),
    };
  }

  previewBtn.addEventListener('click', async () => {
    rows = await loadRows();
    if (!rows) return;
    say(`Parsed ${plural(rows.length, 'row')}. Checking the mapping…`);
    // the sample is the first batch the import itself would send: at most 200 rows, fewer when they are long
    const [, sampleEnd] = batches(rows)[0];
    const res = await fetch('/api/import', options(true, rows.slice(0, sampleEnd)));
    if (!res.ok) { append(`Preview failed (${res.status}).`); return; }
    const data = await res.json();
    format = data.format;
    const sampled = sampleEnd;
    const tooLong = joinTooLong(new Map(), data.tooLong);
    // what the counts below cover: the whole file when the sample is all of it — never "the first 1 rows"
    const inSample = sampled === rows.length ? 'in the file' : `in the first ${sampled} rows`;
    // rows skipped for a reason of their own (no title; a Calibre row's own reason) — the ones left out for a value too
    // long are said by what was too long, below (§16 #123, #124)
    append(`${sampled === rows.length ? `All ${plural(sampled, 'row')}` : `Sample of the first ${sampled} rows`}: ${data.mapped} ${data.mapped === 1 ? 'maps' : 'map'} cleanly, ${data.skipped - countTooLong(tooLong)} would be skipped (${data.format === 'calibre' && leftOut(data.left) ? leftOut(data.left) : 'no title'}).`);
    sayTooLong(tooLong, true);
    if (data.format === 'nalanda') {
      append(`Nalanda export detected: every column maps back as it was exported, into the shelf chosen above. Types: ${Object.entries(data.byType).map(([k, v]) => `${k}: ${v}`).join(', ') || '—'}`);
      append('Rows are added, never merged — importing the same export into this shelf twice adds everything twice.');
      if (data.loans) append(`Loans ${inSample}: ${data.loans} (${data.loansOut} still out), restored onto the items they belong to. A loan to a connected household comes back as an ordinary loan under the name it was lent to.`);
      // the custom fields' values (ARCH.md §16 #95), matched to this household's fields by name: what found no field here
      // is left behind, as is a value that doesn't fit its field's kind
      if (data.customValues || data.customDropped || data.customUnfit) {
        append(`Custom fields ${inSample}: ${plural(data.customValues ?? 0, 'value')} onto fields of the same name here` +
          `${data.customDropped ? `; ${plural(data.customDropped, 'custom value')} had no field here and ${data.customDropped === 1 ? 'is' : 'are'} dropped — add the field under Members first to keep ${data.customDropped === 1 ? 'it' : 'them'}` : ''}` +
          `${data.customUnfit ? `; ${data.customUnfit} ${data.customUnfit === 1 ? 'doesn’t' : 'don’t'} fit the field's kind and ${data.customUnfit === 1 ? 'is' : 'are'} dropped` : ''}.`);
      }
      // whose each read and review becomes: a member of the same name here, or you
      const people = data.importer ? (data.people ?? []) : [];
      if (people.length) {
        if (!data.keepsNames) append(`As a member, everything in this file becomes yours (${data.importer}): only an admin's import keeps each reader's and reviewer's name.`);
        append(`Readers and reviewers ${inSample}:`);
        const brings = (p) => [p.reads ? `${p.reads} ${p.reads === 1 ? 'read' : 'reads'}` : '', p.reviews ? `${p.reviews} ${p.reviews === 1 ? 'review' : 'reviews'}` : '', p.wants ? `${p.wants} on a want list` : ''].filter(Boolean).join(', ');
        for (const p of people) {
          const who = p.former ? 'a former member' : p.name === null ? 'nobody named (an older export)' : p.name;
          const as = p.former ? 'kept unattributed' : p.known ? `→ ${p.as}` : `→ you (${data.importer})${p.name === null ? '' : ': no member here has that name'}`;
          append(`  · ${who}: ${brings(p)} ${as}`);
        }
      }
    } else if (data.format === 'goodreads' || data.format === 'storygraph' || data.format === 'librarything') {
      const source = { goodreads: 'Goodreads', storygraph: 'StoryGraph', librarything: 'LibraryThing' }[data.format];
      append(`${source} export detected: ${data.merged} match books already here (rating/review/shelves will merge onto them — ${source} wins), ${data.fresh} are new (added as “Not owned” reading-log entries).`);
      append(`Reading history: ${data.reads ?? 0} reads to add or date from shelves, Date Read and Read Count — reads already recorded here are never removed, and a second import adds nothing.`);
      if (data.tagsFull) append(tagsFullLine(data.tagsFull, true));
      if (data.notesFull) append(`Notes ${inSample}: ${plural(data.notesFull, 'book')} already here ${data.notesFull === 1 ? 'has' : 'have'} no room left for the file’s notes (notes hold 10,000 characters) — the rest of ${data.notesFull === 1 ? 'its row' : 'their rows'} still merges.`);
      // the file's Date Added (ARCH.md §16 #90): a new book always takes it; a matched one only with the box ticked
      if (data.dated) {
        append(dateBox()?.checked
          ? `Date added ${inSample}: ${plural(data.dated, 'book')} already here will take the file’s date added.`
          : `Date added ${inSample}: ${plural(data.dated, 'book')} already here ${data.dated === 1 ? 'has' : 'have'} a different date added in the file — tick “Also set the date added…” to set it. New books take it either way.`);
      }
      if (data.importer) append(`These reads, ratings and reviews become yours (${data.importer}); everyone else's stay as they are.`);
    } else if (data.format === 'calibre') {
      // a Calibre catalogue (ARCH.md §16 #124): new books are added as e-books; a match only gains what it lacked
      const cal = data.calibre;
      append(`Calibre catalogue detected: ${data.fresh} ${data.fresh === 1 ? 'is' : 'are'} new and will be added as ${cal.owned ? 'e-books you own' : '“Not owned” e-books'}; ${data.merged} match books already here.`);
      if (data.merged) {
        const gains = calibreGains(cal.added);
        append(gains
          ? `Matched books only gain what they lack — nothing you typed is changed: ${gains}${cal.unchanged ? `; ${cal.unchanged} would gain nothing` : ''}.`
          : 'The matched books already have everything this file would add: nothing changes for them.');
      }
      if (data.tagsFull) append(tagsFullLine(data.tagsFull, true));
      if (cal.notOwnedKept) append(`${plural(cal.notOwnedKept, 'matched book')} ${cal.notOwnedKept === 1 ? 'is' : 'are'} “Not owned” here and ${cal.notOwnedKept === 1 ? 'stays' : 'stay'} so — an import never changes whether you own a book already here; set it on the book’s page.`);
      if (cal.rated) append(`Ratings ${inSample}: ${cal.rated}, read as ${cal.ratingOutOfTen ? 'out of ten (half-stars)' : 'stars out of five'} — they become yours${data.importer ? ` (${data.importer})` : ''}, and never replace a rating you have given.`);
      append('Calibre keeps no reading history, so none is added. File paths (formats, cover) are read for the kind of file only and never stored.');
    } else {
      // named, so a Nalanda export that lost a column (and so its reads, reviews and loans) is noticed here
      append(`Read as a libib file — no Nalanda, Goodreads, StoryGraph, LibraryThing or Calibre columns found. Rows are added, never merged. Types: ${Object.entries(data.byType).map(([k, v]) => `${k}: ${v}`).join(', ') || '—'}`);
      if (data.importer) append(`Reads, ratings and reviews in this file become yours (${data.importer}).`);
    }
    // purchase prices (ARCH.md §16 #61): kept in the app, never on a share page; a price with no currency of its own is
    // the household's, so without one set a libib price stays in the item's details instead
    if (data.prices) append(`Purchase prices ${inSample}: ${data.prices}${data.currency ? ` (any without a currency of their own are in ${data.currency})` : ''}.`);
    if (data.pricesLeft) append(data.currency
      ? `${data.pricesLeft} ${data.pricesLeft === 1 ? 'price' : 'prices'} couldn’t be read as ${data.currency} and will stay in the item’s details, never shown on share pages.`
      : `${data.pricesLeft} ${data.pricesLeft === 1 ? 'price stays' : 'prices stay'} in the item’s details, never shown on share pages: no household currency is set. An admin sets it under Members, before importing, to bring them in as purchase prices.`);
    // a reading-site row that matches a book already here brings its reading and nothing else, as ever
    // the ASIN named only when the file brings one that becomes a field (§16 #124) — never for a catalogue with none
    const asin = data.format === 'calibre' && (data.unknown?.created ?? []).includes('ASIN');
    sayUnknown(data.unknown, true, data.format === 'nalanda' || data.format === 'libib' ? inSample : `${inSample}, for the books the file adds${asin ? ' (a Kindle book’s ASIN among them, kept as a private field named ASIN)' : ''}`);
    for (const s of data.sample) {
      append(`  · [${s.mediaType}] ${s.title}${s.creators ? ` — ${s.creators}` : ''}${s.tags.length ? ` (${s.tags.join(', ')})` : ''}`);
    }
    append(rows.length === 1 ? 'Ready to import 1 row.' : `Ready to import all ${rows.length} rows.`);
  });

  runBtn.addEventListener('click', async () => {
    if (!rows) rows = await loadRows(); // Preview is optional — load directly
    if (!rows) return; // loadRows already explained what's missing
    runBtn.disabled = true;
    previewBtn.disabled = true;
    let inserted = 0;
    let merged = 0;
    let skipped = 0;
    let dated = 0;
    const gains = noGains();
    const left = {};
    let notesFull = 0;
    let tagsFull = 0;
    const tooLong = new Map();
    const unknown = noUnknown();
    say(`Importing ${plural(rows.length, 'row')}…`);
    for (const [i, end] of batches(rows)) {
      const res = await fetch('/api/import', options(false, rows.slice(i, end)));
      if (!res.ok) {
        // the truth for the format (ARCH.md §16 #14): only a Goodreads, StoryGraph or LibraryThing row imported before
        // matches and merges on a re-run; a libib or Nalanda row is added again. Nothing landed when the first batch failed.
        const landed = inserted + merged;
        const advice = !landed
          ? 'Nothing was imported; re-run after fixing.'
          : format === 'goodreads' || format === 'storygraph' || format === 'librarything' || format === 'calibre'
            ? `${plural(inserted, 'row')} added and ${merged} merged so far; re-run after fixing — rows already imported match and merge rather than duplicate.`
            : `${plural(inserted, 'row')} added so far, from the first ${plural(i, 'row')} of the file; re-running the whole file would add them again — delete them first (they are the newest on the shelf), or cut those rows from the file.`;
        append(`Batch at row ${i} failed (${res.status}) — stopped. ${advice}`);
        sayTooLong(tooLong, false);
        sayUnknown(unknown, false, 'in the rows imported');
        previewBtn.disabled = false;
        runBtn.disabled = false;
        return;
      }
      const data = await res.json();
      format = data.format ?? format;
      inserted += data.inserted;
      merged += data.merged ?? 0;
      skipped += data.skipped;
      dated += data.dated ?? 0;
      for (const k of Object.keys(gains)) gains[k] += data.calibre?.added?.[k] ?? 0;
      for (const [why, n] of Object.entries(data.left ?? {})) left[why] = (left[why] ?? 0) + n;
      notesFull += data.notesFull ?? 0;
      tagsFull += data.tagsFull ?? 0;
      joinTooLong(tooLong, data.tooLong);
      joinUnknown(unknown, data.unknown);
      say(`Importing… ${end}/${rows.length} (${inserted} added${merged ? `, ${merged} merged` : ''})`);
    }
    say(
      `Done: ${plural(inserted, 'item')} added${merged ? `, ${merged} merged onto existing items${dated ? ` (${dated} dated from the file)` : ''}` : ''}, ${plural(skipped - countTooLong(tooLong), 'row')} skipped (${format === 'calibre' && leftOut(left) ? leftOut(left) : 'no title'}).` +
      (inserted ? ' New items arrive without covers — reload this page and run the cover backfill.' : ''),
    );
    sayTooLong(tooLong, false);
    if (tagsFull) append(tagsFullLine(tagsFull, false));
    if (notesFull) append(`${plural(notesFull, 'book')} already here had no room left for the file’s notes (notes hold 10,000 characters): ${notesFull === 1 ? 'its' : 'their'} notes were left as they are, and the rest merged.`);
    if (format === 'calibre' && merged) append(calibreGains(gains) ? `Books already here gained: ${calibreGains(gains)}. Nothing you typed was changed.` : 'The books already here had everything this file brings: nothing changed for them.');
    sayUnknown(unknown, false, format === 'goodreads' || format === 'storygraph' || format === 'librarything' || format === 'calibre' ? 'in the file, for the books it added' : 'in the file');
    previewBtn.disabled = false;
    runBtn.disabled = false;
  });
})();

// CSV export, the same way round: fetch the export a page at a time (/export.csv?after=…), each
// request well inside the 10 ms CPU cap, and join the pages here into one file. A page that
// fails fails the export — nothing partial is saved. Without JavaScript the link still
// downloads, streamed in one request (ARCH.md §16 #38).
(() => {
  const link = document.querySelector('a[data-export]');
  const status = document.getElementById('export-status');
  if (!link || !status || !window.Blob || !window.URL?.createObjectURL) return;
  let busy = false;

  link.addEventListener('click', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    link.setAttribute('aria-disabled', 'true');
    const parts = [];
    let items = 0;
    let filename = 'nalanda-export.csv';
    status.textContent = 'Exporting…';
    try {
      const url = new URL(link.href);
      let after = '0';
      for (;;) {
        url.searchParams.set('after', after);
        // a lapsed session redirects to the login page, which must not end up inside the file
        const res = await fetch(url, { redirect: 'error', cache: 'no-store' });
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
        if (!(res.headers.get('content-type') || '').startsWith('text/csv')) throw new Error('the server sent something other than CSV');
        if (after === '0') {
          filename = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || filename;
        }
        parts.push(await res.text());
        items += Number(res.headers.get('x-export-rows') || 0);
        const next = res.headers.get('x-export-next');
        if (!next) break;
        after = next;
        status.textContent = `Exporting… ${items} items so far`;
      }
      const href = URL.createObjectURL(new Blob(parts, { type: 'text/csv;charset=utf-8' }));
      const save = document.createElement('a');
      save.href = href;
      save.download = filename;
      document.body.append(save);
      save.click();
      save.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      status.textContent = `Exported ${items} ${items === 1 ? 'item' : 'items'} to ${filename}.`;
    } catch (err) {
      status.textContent = `Export failed partway (${err instanceof Error ? err.message : 'no answer'}), so nothing was saved. Try again.`;
    } finally {
      busy = false;
      link.removeAttribute('aria-disabled');
    }
  });
})();

// Kindle highlights (ARCH.md §16 #77): the file is parsed here (public/kindle.js, an ES module) and posted as books with
// their highlights, a few books a request, each answered with what matched, what was made and what was added.
(() => {
  const fileInput = document.getElementById('kindle-file');
  const previewBtn = document.getElementById('kindle-preview');
  const runBtn = document.getElementById('kindle-run');
  const status = document.getElementById('kindle-status');
  if (!fileInput || !previewBtn || !runBtn || !status) return;
  const BOOKS = 25;
  let books = null;
  const say = (msg) => { status.textContent = msg; };
  const append = (msg) => { status.textContent += `\n${msg}`; };
  // the preview's reading suggestions (ARCH.md §16 #125): a ticked box each, read again when Import is pressed
  const progressBox = document.getElementById('kindle-progress');
  const progressList = document.getElementById('kindle-progress-list');
  function clearSuggestions() {
    if (progressList) progressList.replaceChildren();
    if (progressBox) progressBox.hidden = true;
  }
  fileInput.addEventListener('change', () => { books = null; clearSuggestions(); });

  /** One ticked box: its text is built from nodes, never as HTML — a title is the file's. */
  function tick(book, kind, parts) {
    const label = document.createElement('label');
    label.className = 'inline-check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.dataset.book = String(book);
    box.dataset.kind = kind;
    // the words in one span beside the box, so the label's flex row has two children and the sentence wraps as one
    const words = document.createElement('span');
    for (const part of parts) {
      if (typeof part === 'string') words.append(part);
      else {
        const span = document.createElement('span');
        span.className = 'mono';
        span.textContent = part.mono;
        words.append(span);
      }
    }
    label.append(box, words);
    return label;
  }

  function showSuggestions(list) {
    clearSuggestions();
    if (!progressBox || !progressList || !list.length) return;
    for (const s of list) {
      const group = document.createElement('div');
      group.className = 'kindle-book';
      const title = document.createElement('p');
      title.className = 'kindle-book-title';
      title.textContent = s.title;
      group.append(title);
      if (s.start) group.append(tick(s.i, 'start', ['Start a read on ', { mono: s.start }]));
      if (s.page) group.append(tick(s.i, 'page', ['You reached at least page ', { mono: String(s.page.page) }, ' on ', { mono: s.page.on }]));
      progressList.append(group);
    }
    progressBox.hidden = false;
  }

  /** The books as posted: each with what its ticked boxes accept; none ticked, or no preview, accepts nothing. */
  function withAccepted(list) {
    return list.map((b, i) => {
      const box = (kind) => progressList?.querySelector(`input[data-book="${i}"][data-kind="${kind}"]`);
      const start = box('start')?.checked === true;
      const page = box('page')?.checked === true;
      return start || page ? { ...b, accept: { start, page } } : b;
    });
  }

  async function load() {
    const file = fileInput.files?.[0];
    if (!file) { say('Pick a Kindle file first.'); return null; }
    const { parseKindle } = await import('/kindle.js');
    const parsed = parseKindle(await file.text());
    if (!parsed.length) { say('Nothing in that file looks like a Kindle highlight.'); return null; }
    return parsed;
  }
  const options = (dryRun, batch) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ libraryId: Number(document.getElementById('kindle-library').value), dryRun, books: batch }),
  });
  const count = (list) => list.reduce((n, b) => n + b.highlights.length, 0);

  previewBtn.addEventListener('click', async () => {
    books = await load();
    if (!books) return;
    say(`Found ${books.length} ${books.length === 1 ? 'book' : 'books'} with ${count(books)} highlights. Matching…`);
    let matched = 0;
    let created = 0;
    let tooLong = 0;
    const missing = [];
    const suggestions = [];
    for (let i = 0; i < books.length; i += BOOKS) {
      const res = await fetch('/api/import/kindle', options(true, books.slice(i, i + BOOKS)));
      if (!res.ok) { append(`Preview failed (${res.status}).`); return; }
      const data = await res.json();
      matched += data.matched;
      created += data.created;
      tooLong += data.tooLong ?? 0;
      for (const t of data.titles) if (!t.found) missing.push(t.title);
      // each suggestion's book by its place in the whole file, not in its batch
      for (const s of data.suggestions ?? []) suggestions.push({ ...s, i: s.i + i });
    }
    showSuggestions(suggestions);
    append(`${matched} ${matched === 1 ? 'book is' : 'books are'} already here; ${created} would be added as “Not owned” reading-log entries on the shelf chosen.`);
    for (const t of missing.slice(0, 20)) append(`  · new: ${t}`);
    if (missing.length > 20) append(`  · and ${missing.length - 20} more`);
    if (tooLong) append(`${tooLong} ${tooLong === 1 ? 'book' : 'books'} would be left out: a title or an author longer than 500 characters.`);
    append('Every highlight becomes your quote, private until you share it.');
    if (suggestions.length) append(`Your reading: ${suggestions.length} ${suggestions.length === 1 ? 'book has a suggestion' : 'books have suggestions'} above — untick what you don’t want before importing.`);
    else if (matched) append('No reading to suggest for the books already here: their clippings carry no date or no page (a Location is not a page), or your reading of them is further along or finished.');
  });

  runBtn.addEventListener('click', async () => {
    if (!books) books = await load();
    if (!books) return;
    runBtn.disabled = true;
    previewBtn.disabled = true;
    let quotes = 0;
    let duplicates = 0;
    let created = 0;
    let started = 0;
    let pages = 0;
    let tooLong = 0;
    const posted = withAccepted(books);
    say(`Importing ${count(books)} highlights from ${books.length} ${books.length === 1 ? 'book' : 'books'}…`);
    for (let i = 0; i < books.length; i += BOOKS) {
      const res = await fetch('/api/import/kindle', options(false, posted.slice(i, i + BOOKS)));
      if (!res.ok) { append(`Batch at book ${i + 1} failed (${res.status}) — stopped; re-run, nothing is added twice.`); previewBtn.disabled = false; runBtn.disabled = false; return; }
      const data = await res.json();
      quotes += data.quotes;
      duplicates += data.duplicates;
      created += data.created;
      started += data.started ?? 0;
      pages += data.pages ?? 0;
      tooLong += data.tooLong ?? 0;
      say(`Importing… ${Math.min(i + BOOKS, books.length)}/${books.length} books (${quotes} quotes added)`);
    }
    say(`Done: ${quotes} ${quotes === 1 ? 'quote' : 'quotes'} added${duplicates ? `, ${duplicates} already here` : ''}${created ? `, ${created} ${created === 1 ? 'book' : 'books'} added as Not owned` : ''}. See them under Reading → Quotes.${started ? ` ${started} ${started === 1 ? 'read' : 'reads'} started.` : ''}${pages ? ` ${pages} ${pages === 1 ? 'page' : 'pages'} recorded.` : ''}` +
      (tooLong ? ` ${tooLong} ${tooLong === 1 ? 'book was' : 'books were'} left out: a title or an author longer than 500 characters.` : ''));
    clearSuggestions(); // done: a second press brings no suggestion twice
    previewBtn.disabled = false;
    runBtn.disabled = false;
  });
})();

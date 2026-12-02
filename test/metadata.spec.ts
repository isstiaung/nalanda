import { describe, expect, it } from 'vitest';
import { classifyBarcode, cleanDescription, creatorsMatch, isbn13Of, mergeBookCandidates, searchableTitle, titlesMatch } from '../src/metadata';
import type { Candidate } from '../src/metadata';

describe('barcode routing', () => {
  it('routes ISBN EANs to books', () => {
    expect(classifyBarcode('9780060512750')).toEqual({ kind: 'isbn13', code: '9780060512750' });
    expect(classifyBarcode('979-8-88-777666-5')).toEqual({ kind: 'isbn13', code: '9798887776665' });
  });

  it('routes an ISBN-10 to books as its own kind — one ending in X included, never as a nine-digit UPC', () => {
    expect(classifyBarcode('0060512750')).toEqual({ kind: 'isbn10', code: '0060512750' });
    expect(classifyBarcode('080442957X')).toEqual({ kind: 'isbn10', code: '080442957X' });
    expect(classifyBarcode('0-8044-2957-x')).toEqual({ kind: 'isbn10', code: '080442957X' });
    expect(classifyBarcode(' 0 8044 2957 X ')).toEqual({ kind: 'isbn10', code: '080442957X' });
    expect(classifyBarcode('ISBN 0060512750')).toEqual({ kind: 'isbn10', code: '0060512750' });
  });

  it('names the ISBN-13 an ISBN-10 stands for: 978, nine digits, the EAN check digit', () => {
    expect(isbn13Of('0060512750')).toBe('9780060512750');
    expect(isbn13Of('080442957X')).toBe('9780804429573');
    expect(isbn13Of('0441478123')).toBe('9780441478125'); // The Left Hand of Darkness, both numbers on the same edition
    expect(isbn13Of('0000000000')).toBe('9780000000002');
  });

  it('routes other EAN/UPC codes to Discogs', () => {
    expect(classifyBarcode('074646493922')).toEqual({ kind: 'upc', code: '074646493922' }); // 12-digit UPC-A
    expect(classifyBarcode('5099750442229')).toEqual({ kind: 'upc', code: '5099750442229' }); // non-978 EAN-13
  });

  it('rejects junk', () => {
    expect(classifyBarcode('hello')).toBeNull();
    expect(classifyBarcode('123')).toBeNull();
    expect(classifyBarcode('')).toBeNull();
  });
});

describe('book candidate merging', () => {
  const ol: Candidate = {
    mediaType: 'book',
    title: 'OL Title',
    creators: 'OL Author',
    publisher: 'OL Press',
    details: {},
    provider: 'openlibrary',
  };
  const gb: Candidate = {
    mediaType: 'book',
    title: 'GB Title',
    description: 'A description only Google has.',
    coverUrl: 'https://books.google/cover.jpg',
    length: 320,
    isbn13: '9780060512750',
    isbn10Upc: '0060512750',
    details: {},
    provider: 'googlebooks',
  };

  it('prefers Open Library bibliographically, fills gaps from Google Books', () => {
    const merged = mergeBookCandidates(ol, gb)!;
    expect(merged.title).toBe('OL Title');
    expect(merged.creators).toBe('OL Author');
    expect(merged.description).toBe('A description only Google has.');
    expect(merged.coverUrl).toBe('https://books.google/cover.jpg');
    expect(merged.length).toBe(320);
    expect(merged.provider).toBe('openlibrary+googlebooks');
  });

  it('takes the ISBN-13 Google Books names when Open Library’s candidate has none — an ISBN-10 lookup', () => {
    const merged = mergeBookCandidates({ ...ol, isbn10Upc: '0060512750' }, gb)!;
    expect(merged.isbn13).toBe('9780060512750');
    expect(merged.isbn10Upc).toBe('0060512750');
    expect(mergeBookCandidates({ ...ol, isbn13: '9780441478125' }, gb)!.isbn13).toBe('9780441478125'); // Open Library's first
  });

  it('handles one-sided and empty results', () => {
    expect(mergeBookCandidates(ol, null)?.provider).toBe('openlibrary');
    expect(mergeBookCandidates(null, gb)?.provider).toBe('googlebooks');
    expect(mergeBookCandidates(null, null)).toBeNull();
  });
});

describe('title matching (cover backfill pass 2 guard)', () => {
  it('accepts the same book across case, punctuation, and subtitles', () => {
    expect(titlesMatch('The Dispossessed', 'the dispossessed')).toBe(true);
    expect(titlesMatch('The Dispossessed: An Ambiguous Utopia', 'The Dispossessed')).toBe(true);
    expect(titlesMatch('Café Europa', 'Cafe Europa')).toBe(true);
  });

  it('rejects different books and too-short titles', () => {
    expect(titlesMatch('Dune', 'Neuromancer')).toBe(false);
    expect(titlesMatch('It', 'It')).toBe(false); // <3 chars normalized — deliberately cautious
  });

  it('requires the author surname to appear in the candidate creators', () => {
    expect(creatorsMatch('Italo Calvino', 'Italo Calvino')).toBe(true);
    expect(creatorsMatch('F. Scott Fitzgerald', 'Francis Scott Fitzgerald')).toBe(true);
    expect(creatorsMatch('Ursula K. Le Guin, David Mitchell', 'Ursula K. Le Guin')).toBe(true);
    expect(creatorsMatch('Italo Calvino', 'Алёна Четвертакова')).toBe(false); // the live bug this guards
    expect(creatorsMatch('Italo Calvino', undefined)).toBe(false);
    expect(creatorsMatch(null, 'Anyone At All')).toBe(true); // no author on file — title match stands alone
  });
});

describe('author guard and generational suffixes', () => {
  it('matches a record that omits Jr., Sr. or a numeral', () => {
    expect(creatorsMatch('Kurt Vonnegut Jr.', 'Kurt Vonnegut')).toBe(true);
    expect(creatorsMatch('Dean Koontz III', 'Dean Koontz')).toBe(true);
    expect(creatorsMatch('Martin Luther King Jr.', 'Martin Luther King')).toBe(true);
  });

  it('still rejects a different author', () => {
    expect(creatorsMatch('Kurt Vonnegut Jr.', 'Ursula K. Le Guin')).toBe(false);
    expect(creatorsMatch('Kurt Vonnegut Jr.', 'Kurt Andersen')).toBe(false);
  });
});

describe('provider query cleaning (cover backfill pass 2)', () => {
  it('drops series, issue and bracket noise, and spells out an ampersand', () => {
    expect(searchableTitle('Neuromancer (Sprawl, #1)')).toBe('Neuromancer');
    expect(searchableTitle('The Silence of the Lambs  (Hannibal Lecter)')).toBe('The Silence of the Lambs');
    expect(searchableTitle('Jonathan Strange & Mr Norrell')).toBe('Jonathan Strange and Mr Norrell');
    expect(searchableTitle('Neonomicon #1')).toBe('Neonomicon');
    expect(searchableTitle('Lectures from Colombo to Almora (Hard bound)')).toBe('Lectures from Colombo to Almora');
  });

  // The bracket pattern starts over at every space and every opening bracket, and a title has no length of its own:
  // twenty thousand of either took a second of each backfill pass that reached the item. At this length the unbounded
  // pattern took many seconds here; bounded, it takes under a millisecond.
  it('reads a title only as far as any real one goes', () => {
    const started = Date.now();
    expect(searchableTitle('('.repeat(40_000))).toBe('('.repeat(500)); // MAX_TITLE_PARSED of them, nothing closing any
    expect(searchableTitle(`Neuromancer${' '.repeat(40_000)}(Sprawl, #1)`)).toBe('Neuromancer');
    expect(searchableTitle(`Neuromancer (Sprawl, #1)${'['.repeat(40_000)}`)).toMatch(/^Neuromancer \[{1,500}$/);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('searches the main title, not the subtitle', () => {
    expect(searchableTitle('Disciplined Entrepreneurship: 24 Steps to a Successful Startup')).toBe(
      'Disciplined Entrepreneurship',
    );
  });

  it('keeps the original when cleaning would leave too little to search for', () => {
    expect(searchableTitle('We (Canons)')).toBe('We (Canons)');
    expect(searchableTitle('It')).toBe('It');
  });
});

describe('description cleaning', () => {
  it('keeps an escaped > that is part of the text', () => {
    expect(cleanDescription('<p>&gt;50 recipes for the weeknight cook, each under thirty minutes.</p>')).toBe(
      '>50 recipes for the weeknight cook, each under thirty minutes.',
    );
    expect(cleanDescription('A study of attention and its limits.\n&gt;90% of readers finished it in a week.')).toBe(
      'A study of attention and its limits.\n>90% of readers finished it in a week.',
    );
  });

  it('strips reference-style links and blockquote markers', () => {
    const raw =
      "[Comment by Kim Stanley Robinson, on The Guardian's website][1]:\n" +
      'The Left Hand of Darkness by Ursula K Le Guin (1969)\n\n' +
      '> One of my favourite novels is The Left Hand of Darkness, and it still serves very well.\n\n' +
      '  [1]: https://example.com/guardian';
    const out = cleanDescription(raw);
    expect(out).not.toContain('][1]');
    expect(out).not.toContain('>');
    expect(out).toContain("Comment by Kim Stanley Robinson, on The Guardian's website:");
    expect(out).toContain('One of my favourite novels');
    expect(out).not.toContain('https://example.com');
  });

  it('strips Open Library markdown and its source footnote', () => {
    const raw = '**Small Is Beautiful** is a collection of essays by [E. F. Schumacher](https://example.com).\n\n([source][1])\n\n  [1]: https://openlibrary.org/x';
    expect(cleanDescription(raw)).toBe('Small Is Beautiful is a collection of essays by E. F. Schumacher.');
  });

  it('strips the HTML Google Books returns', () => {
    expect(cleanDescription('<p>A novel about <i>everything</i> &amp; nothing at all, at length.</p>')).toBe(
      'A novel about everything & nothing at all, at length.',
    );
  });

  // A provider's text is anyone's to write — Open Library's is edited by the public — and has no length of its own.
  // `<[^>]+>` and the link patterns read on to the end of the text from every "<", "[" or "](" that nothing closed:
  // twenty thousand of one took half a second of the lookup or backfill pass that met them, and many times that here.
  it('cleans text of any length in time that grows with it, whatever it is made of', () => {
    const n = 40_000;
    const tail = ' and then forty characters or more of ordinary text.';
    const started = Date.now();
    const HOSTILE = ['<', '[', '[a](', '[a][', '](', '**', '__a', '`', '> ', '<br ', ' *a', '&', '# '];
    for (const hostile of HOSTILE) {
      // cleaned in time, and made to fit what a description holds (§16 #123): shortened, never refused
      expect([...cleanDescription(hostile.repeat(n / hostile.length) + tail)!].length, hostile).toBeLessThanOrEqual(10_000);
    }
    expect(cleanDescription(`A line${' '.repeat(n)}\n${' '.repeat(n)}and another, with a long gap before the break.`)).toBe('A line…'); // what fits of it
    expect(cleanDescription(`A line${' '.repeat(4_000)}\n${' '.repeat(4_000)}and another, with a long gap before the break.`)).toContain('and another');
    expect(Date.now() - started).toBeLessThan(1000);
    // one that fits keeps its end, whatever it is made of
    for (const hostile of HOSTILE) expect(cleanDescription(hostile.repeat(4_000 / hostile.length) + tail), hostile).toContain('ordinary text');
    // and links read as they always did: an address with a bracket of its own still ends at the first ")"
    expect(cleanDescription('See [the book](https://example.com/a_(novel)) and [another](https://example.com/b), then <b>this</b>, at length.')).toBe(
      'See the book) and another, then this, at length.',
    );
    expect(cleanDescription('An unclosed [bracket and a (parenthesis stay as they were written, and a < b stays too.')).toBe(
      'An unclosed [bracket and a (parenthesis stay as they were written, and a < b stays too.',
    );
  });

  it('rejects a stub too short to be worth storing', () => {
    expect(cleanDescription('First published 1944.')).toBeNull();
    expect(cleanDescription('   ')).toBeNull();
    expect(cleanDescription(null)).toBeNull();
  });
});

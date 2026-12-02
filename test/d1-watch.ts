// A D1 handle that reports every statement run through it (ARCH.md §16 #120): the wrapping the suite already counts
// calls with (budgeted() in src/federation/budget.ts, counting() in query-cost.spec.ts), keeping each statement's SQL
// so a test can say what a request did to the database — on its own, in a batch, or in work it left for waitUntil.
export type Ran = {
  sql: string;
  /** How it was run: on its own, in a batch, or through exec(). */
  via: 'statement' | 'batch' | 'exec';
  /** Rows D1 says it wrote — undefined where D1 gives no meta (first(), raw(), exec()). */
  written?: number;
};

const INNER = Symbol('inner statement');
type Wrapped = D1PreparedStatement & { [INNER]: D1PreparedStatement; sql: string };

/** A statement that changes the database, by its text: an INSERT, UPDATE, DELETE or REPLACE — bare or after a WITH — or any DDL. */
export function writes(sql: string): boolean {
  const text = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '');
  if (/^(insert|update|delete|replace|create|drop|alter|vacuum|reindex)\b/i.test(text)) return true;
  // a CTE in front of a write: WITH … ) INSERT|UPDATE|DELETE|REPLACE
  return /^with\b/i.test(text) && /\)\s*(insert\s+(into|or)|update\s|delete\s+from|replace\s+into)/i.test(text);
}

export function watching(d1: D1Database, ran: (statement: Ran) => void): D1Database {
  const wrap = (inner: D1PreparedStatement, sql: string): Wrapped =>
    ({
      [INNER]: inner,
      sql,
      bind: (...values: unknown[]) => wrap(inner.bind(...values), sql),
      first: (...args: unknown[]) => {
        ran({ sql, via: 'statement' });
        return (inner.first as (...a: unknown[]) => Promise<unknown>)(...args);
      },
      raw: (...args: unknown[]) => {
        ran({ sql, via: 'statement' });
        return (inner.raw as (...a: unknown[]) => Promise<unknown>)(...args);
      },
      all: async () => {
        const r = await inner.all();
        ran({ sql, via: 'statement', written: r.meta.rows_written });
        return r;
      },
      run: async () => {
        const r = await inner.run();
        ran({ sql, via: 'statement', written: r.meta.rows_written });
        return r;
      },
    }) as unknown as Wrapped;
  return {
    prepare: (sql: string) => wrap(d1.prepare(sql), sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await d1.batch(statements.map((st) => (st as Wrapped)[INNER] ?? st));
      statements.forEach((st, i) => ran({ sql: (st as Wrapped).sql ?? '(a statement prepared elsewhere)', via: 'batch', written: results[i]?.meta.rows_written }));
      return results;
    },
    exec: (sql: string) => {
      ran({ sql, via: 'exec' });
      return d1.exec(sql);
    },
    dump: () => d1.dump(),
  } as unknown as D1Database;
}

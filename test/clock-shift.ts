// Loaded only when SHIFT_DAYS is set (vitest.config.ts): JS's clock moved by that many days — running, not frozen —
// to match SQLite's 'now', which the config moves by rewriting the SQL. `npm run test:ahead` runs the suite a month
// and a year ahead; the weekly CI run does too.
import { env } from 'cloudflare:test';

const OFFSET = Number((env as unknown as { SHIFT_DAYS: string }).SHIFT_DAYS) * 86_400_000;
const holder = globalThis as unknown as { __realDate?: DateConstructor };
if (OFFSET && !holder.__realDate) {
  const RealDate = Date;
  holder.__realDate = RealDate;
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + OFFSET);
      // @ts-expect-error spread into Date's overloads
      else super(...args);
    }
    static override now() {
      return RealDate.now() + OFFSET;
    }
  }
  globalThis.Date = ShiftedDate as unknown as DateConstructor;
}

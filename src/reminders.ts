// The hourly run behind reminders (ARCH.md §16 #130), the one thing this app does without being asked by a request. It
// finds the devices whose morning it is, and wakes those with something due. Bounded: three D1 calls and MAX_WAKES
// requests out, whatever the household holds.
import { daysWithDue, livePushDevices, settlePushDevices } from './db/queries';
import type { Bindings } from './env';
import { federationOffline } from './federation/offline';
import { hourIn, todayIn } from './lib/dates';
import { loadPushKey, wake } from './lib/push';

/** Reminders go out from nine in the device's morning; a run that failed is made up later, but not at night. */
const FROM_HOUR = 9;
const UNTIL_HOUR = 20;
/** Outside requests in one run: the free plan allows 50. Devices past it are first in the next hour's. */
export const MAX_WAKES = 40;
const AT_ONCE = 6;

export async function sendReminders(env: Bindings, now: number = Date.now()): Promise<void> {
  // a restored copy holds real people's devices, as it does real peers (§16 #92)
  if (federationOffline(env)) return;
  const key = await loadPushKey(env.PUSH_PRIVATE_KEY);
  if (!key) return;
  const morning = (await livePushDevices(env.DB))
    .map((d) => ({ ...d, day: todayIn(d.zone, now), hour: hourIn(d.zone, now) }))
    .filter((d) => d.checkedOn !== d.day && d.hour >= FROM_HOUR && d.hour < UNTIL_HOUR);
  if (!morning.length) return;
  const due = await daysWithDue(env.DB, [...new Set(morning.map((d) => d.day))]);
  const done = morning.filter((d) => !due.has(d.day));
  const gone: string[] = [];
  const waking = morning.filter((d) => due.has(d.day)).slice(0, MAX_WAKES);
  for (let i = 0; i < waking.length; i += AT_ONCE) {
    await Promise.all(
      waking.slice(i, i + AT_ONCE).map(async (d) => {
        const outcome = await wake(key, d, now);
        if (outcome === 'sent') done.push(d);
        if (outcome === 'gone') gone.push(d.endpoint);
        // failed: left as it was, so the next hour tries again
      }),
    );
  }
  await settlePushDevices(env.DB, done.map(({ endpoint, day }) => ({ endpoint, day })), gone);
}

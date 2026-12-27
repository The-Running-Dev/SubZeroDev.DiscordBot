import type { Millis } from '../core/index.ts';

/** `days`: 0 is Sunday. `time` is "HH:MM". */
export type Repeat = { kind: 'everyHours'; hours: number } | { kind: 'weekly'; days: (0 | 1 | 2 | 3 | 4 | 5 | 6)[]; time: string };

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

const formats = new Map<string, Intl.DateTimeFormat>();

/** What a clock in the zone shows at this moment, written as if it were UTC. */
function wallClock(at: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formats.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)])) as Record<'year' | 'month' | 'day' | 'hour' | 'minute', number>;
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
}

/** The first moment a clock in the zone shows this, or null if it never does, as in the hour skipped when clocks go forward. */
function momentOf(wall: number, timeZone: string): number | null {
  // The offsets on both sides of a change of clocks.
  const moments = [wall - day, wall, wall + day].map((near) => wall - (wallClock(near, timeZone) - near)).filter((at) => wallClock(at, timeZone) === wall);
  return moments.length === 0 ? null : Math.min(...moments);
}

/**
 * The first run after `after`. `anchor` is what "every so many hours" counts from. A weekly time that a night skips runs at the next minute there is,
 * and one that a night has twice runs the first time.
 */
export function nextRun(repeat: Repeat, timeZone: string, after: Millis, anchor: Millis): Millis {
  if (repeat.kind === 'everyHours') {
    const step = repeat.hours * hour;
    return (anchor + (Math.floor((after - anchor) / step) + 1) * step) as Millis;
  }
  const [hours = 0, minutes = 0] = repeat.time.split(':').map(Number);
  const today = Math.floor(wallClock(after, timeZone) / day) * day;
  for (let date = today - day; date <= today + 8 * day; date += day) {
    if (!(repeat.days as number[]).includes(new Date(date).getUTCDay())) continue;
    let wall = date + hours * hour + minutes * minute;
    let at = momentOf(wall, timeZone);
    while (at === null) {
      wall += minute;
      at = momentOf(wall, timeZone);
    }
    if (at > after) return at as Millis;
  }
  throw new Error('a weekly schedule without a day');
}

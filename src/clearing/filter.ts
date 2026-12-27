import { type MessageId, type Snowflake, snowflakeAt, timeOf } from '../core/index.ts';
import type { DiscordRequests, MessageView } from '../discord/index.ts';
import type { StoredFilter } from '../store/index.ts';

/** The most messages Discord gives in one answer. */
export const pageSize = 100;
/** A count looks no further back than this. */
const mostCounted = 1000;

export interface RoughCount { items: number; atLeast: boolean }

/** Nothing but pinned messages is left out. Only such a clear touches threads. */
export function isWipe({ keepPinned: _, ...rest }: StoredFilter): boolean {
  return Object.values(rest).every((part) => part === undefined);
}

/** The part of the filter that makes no sense, or null. */
export function problemIn({ lastN, authorId, authorKind, before, after }: StoredFilter): keyof StoredFilter | null {
  if (lastN !== undefined && !(Number.isSafeInteger(lastN) && lastN >= 1)) return 'lastN';
  if (authorKind !== undefined && authorId !== undefined) return 'authorKind';
  return after !== undefined && before !== undefined && after >= before ? 'after' : null;
}

/** Whether the filter means this message. "The newest N" is not looked at: that needs the messages before it. */
export function matches({ authorId, authorKind, before, after, keepPinned }: StoredFilter, m: MessageView): boolean {
  const sent = timeOf(m.id);
  return !(keepPinned && m.pinned)
    && (authorId === undefined || m.authorId === authorId)
    && (authorKind === undefined || m.fromBot === (authorKind === 'bots'))
    && (before === undefined || sent < before)
    && (after === undefined || sent > after);
}

/** Where reading back starts: below the cutoff, and below `before` when that is earlier. */
export function startOf({ before }: StoredFilter, cutoffId: Snowflake): Snowflake {
  return before !== undefined && before < timeOf(cutoffId) ? snowflakeAt(before) : cutoffId;
}

/** Whether nothing older than this message can match. */
export const isLast = ({ after }: StoredFilter, id: MessageId): boolean => after !== undefined && timeOf(id) <= after;

/** Counts what the filter means among the newest messages, until `late` aborts. Null when nothing could be read. */
export async function countRoughly(read: (before: Snowflake) => ReturnType<DiscordRequests['listMessages']>, filter: StoredFilter, newest: Snowflake, late: AbortSignal): Promise<RoughCount | null> {
  const tooLate = new Promise<null>((resolve) => { late.addEventListener('abort', () => resolve(null), { once: true }); });
  let before = startOf(filter, newest);
  let items = 0;
  for (let seen = 0; seen < mostCounted; seen += pageSize) {
    const page = await Promise.race([read(before), tooLate]);
    if (!page?.ok) return seen === 0 ? null : { items, atLeast: true };
    items += page.value.filter((m) => matches(filter, m)).length;
    if (filter.lastN !== undefined && items >= filter.lastN) return { items: filter.lastN, atLeast: false };
    const oldest = page.value.at(-1);
    if (oldest === undefined || page.value.length < pageSize || isLast(filter, oldest.id)) return { items, atLeast: false };
    before = oldest.id;
  }
  return { items, atLeast: true };
}

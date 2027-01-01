import { type ChannelId, type MessageId, type Millis, ok, type Result, type Snowflake, snowflakeAt, timeOf } from '../core/index.ts';
import type { DiscordError, DiscordRequests, MessageView, ThreadSet, ThreadView } from '../discord/index.ts';
import type { StoredFilter } from '../store/index.ts';

/** The most messages Discord gives in one answer. */
export const pageSize = 100;
/** Discord deletes many at a time only up to 14 days. An hour less, so that no message passes that age on its way. */
export const bulkAge = 14 * 24 * 3_600_000 - 3_600_000;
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

/**
 * Whether the filter can mean this post, by who started it and when. `startedAsMeant` answers the rest: Discord does not say
 * with the post whether a bot started it.
 */
export function matchesPost({ authorId, before, after }: StoredFilter, post: ThreadView): boolean {
  const started = timeOf(post.id);
  return (authorId === undefined || post.ownerId === authorId) && (before === undefined || started < before) && (after === undefined || started > after);
}

/** Null when the first message of the post is gone, so that nobody can tell. */
export async function startedAsMeant({ authorKind }: StoredFilter, requests: Pick<DiscordRequests, 'threadStarter'>, post: ChannelId): Promise<Result<boolean | null, DiscordError>> {
  if (authorKind === undefined) return ok(true);
  const starter = await requests.threadStarter(post);
  return starter.ok ? ok(starter.value && starter.value.fromBot === (authorKind === 'bots')) : starter;
}

/** Where reading back starts: below the cutoff, and below `before` when that is earlier. */
export function startOf({ before }: StoredFilter, cutoffId: Snowflake): Snowflake {
  return before !== undefined && before < timeOf(cutoffId) ? snowflakeAt(before) : cutoffId;
}

/** Whether nothing older than this message can match. */
export const isLast = ({ after }: StoredFilter, id: MessageId): boolean => after !== undefined && timeOf(id) <= after;

/** Answers null once `late` aborts. */
const lateness = (late: AbortSignal): Promise<null> => new Promise((resolve) => {
  if (late.aborted) resolve(null);
  else late.addEventListener('abort', () => resolve(null), { once: true });
});

/** Whether there are so many messages Discord deletes only one at a time that the clear takes long. False when it could not be read in time. */
export async function hasManyOld(read: (before: Snowflake) => ReturnType<DiscordRequests['listMessages']>, now: Millis, late: AbortSignal): Promise<boolean> {
  if (late.aborted) return false;
  const page = await Promise.race([read(snowflakeAt((now - bulkAge) as Millis)), lateness(late)]);
  return page?.ok === true && page.value.length === pageSize;
}

/** Counts what the filter means among the newest messages, until `late` aborts. Null when nothing could be read. */
export async function countRoughly(read: (before: Snowflake) => ReturnType<DiscordRequests['listMessages']>, filter: StoredFilter, newest: Snowflake, late: AbortSignal): Promise<RoughCount | null> {
  const tooLate = lateness(late);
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

/** The same for the posts of a forum. */
export async function countPosts(requests: Pick<DiscordRequests, 'listThreads' | 'threadStarter'>, forum: ChannelId, filter: StoredFilter, late: AbortSignal): Promise<RoughCount | null> {
  const tooLate = lateness(late);
  const seen = new Set<ChannelId>();
  let items = 0;
  for (const set of ['active', 'archivedPublic'] satisfies ThreadSet[]) {
    for (let before: string | null = null; ;) {
      const page: Awaited<ReturnType<DiscordRequests['listThreads']>> | null = await Promise.race([requests.listThreads(forum, set, before), tooLate]);
      if (!page?.ok) return seen.size === 0 ? null : { items, atLeast: true };
      for (const post of page.value.items) {
        if (seen.has(post.id)) continue;
        if (seen.size === mostCounted) return { items, atLeast: true };
        seen.add(post.id);
        if (!matchesPost(filter, post) || (filter.keepPinned && post.pinned)) continue;
        const meant = await Promise.race([startedAsMeant(filter, requests, post.id), tooLate]);
        if (!meant?.ok) return { items, atLeast: true };
        if (meant.value) items += 1;
        if (filter.lastN !== undefined && items >= filter.lastN) return { items: filter.lastN, atLeast: false };
      }
      before = page.value.next;
      if (before === null) break;
    }
  }
  return { items, atLeast: false };
}

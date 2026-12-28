import { setTimeout as wait } from 'node:timers/promises';
import type { AccessError, Capability } from '../access/index.ts';
import { type Actor, type ChannelId, compareSnowflakes, type EntityId, type GuildId, type MessageId, type Millis, type Result, timeOf } from '../core/index.ts';
import { type DiscordError, type DiscordRequests, isPassing, type MessageView, type ThreadSet, type ThreadView } from '../discord/index.ts';
import { type ClearRow, isNotWritable, type StoredFailure, type StoredFilter, type TargetRow, type Tx } from '../store/index.ts';
import { bulkAge, isLast, matches, matchesPost, pageSize, startedAsMeant, startOf } from './filter.ts';
import { type ClearingParts, hasBegun, isLeft, type ProgressPlace } from './index.ts';
import { clearEntry, createReporter, ranForNothing, type Reporter, waitAfter } from './progress.ts';
import { createRecreating } from './recreate.ts';

const unknownChannel = 10003;
const unknownMessage = 10008;
const archivedThread = 50083;

/** Active threads are asked for again at the end, for those opened while the archived ones were being read. */
const threadSets: ThreadSet[] = ['active', 'archivedPublic', 'archivedPrivate', 'active'];
/** Announcement channels and forums have no private threads. */
const setsIn = (kind: TargetRow['kind']): ThreadSet[] => threadSets.filter((set) => (kind !== 'announcement' && kind !== 'forum') || set !== 'archivedPrivate');

type ClearCapability = Extract<Capability, 'clearInPlace' | 'deleteThreads' | 'recreateChannel'>;
type Step = { kind: 'next' } | { kind: 'later'; mayHaveHappened: boolean } | { kind: 'failed'; failure: StoredFailure } | { kind: 'stopped' };
const next: Step = { kind: 'next' };
/** The page is too old to go by; what is left of it is read again. */
const readAgain = 'readAgain';

export interface Work {
  clear: ClearRow; target: TargetRow; requests: DiscordRequests; reason: string; halt: AbortSignal;
  /** Messages on the current page that cannot be deleted. Kept while a page is read again, so none is counted twice. */
  refused: Set<MessageId>;
  /** Answers false when the clear was told to stop, or `until` aborted, before its row could be saved. */
  saved(until?: AbortSignal): Promise<boolean>;
}
/** Where messages are being cleared, and which. */
interface Room { place: ChannelId; filter: StoredFilter; floorId: MessageId | null }
export interface Ending { state: 'done' | 'failed' | 'cancelled'; failure: StoredFailure | null }
interface Job { place: ProgressPlace | undefined; cancel: AbortController; dropped: AbortController; ended: PromiseWithResolvers<void> }

export interface Engine {
  add(id: EntityId, place?: ProgressPlace): void;
  /** Stops as `cancel` does, without waiting for the end. */
  stop(id: EntityId): void;
  /** No delete request is sent after this call, apart from one already on its way. Resolves once the clear has ended. */
  cancel(id: EntityId): Promise<void>;
  /** For a clear whose end was saved elsewhere: leaves everything as it is, and asks nothing more of Discord. */
  drop(id: EntityId): void;
  run(signal: AbortSignal): Promise<void>;
  health(now: Millis): ClearingHealth;
}

/** Running and waiting count channels, not whole clears. Messages are those deleted since the program started. */
export interface ClearingHealth { running: number; waiting: number; messagesDeleted: number; longestWithoutProgressMs: number }

/** Channels of one server that are being cleared at the same time. */
const mostWorking = 3;

/** Hands out each server's places in the order they were asked for, except that `first` goes before all others. */
function createPlaces(most: number) {
  const servers = new Map<GuildId, { taken: number; waiting: (() => void)[] }>();
  return {
    /** Answers false, without a place, when `signal` aborts first. */
    async take(guild: GuildId, first: boolean, signal: AbortSignal): Promise<boolean> {
      const server = servers.get(guild) ?? { taken: 0, waiting: [] };
      servers.set(guild, server);
      if (signal.aborted) return false;
      if (server.taken < most) {
        server.taken += 1;
        return true;
      }
      return new Promise((resolve) => {
        const giveUp = (): void => {
          server.waiting.splice(server.waiting.indexOf(turn), 1);
          resolve(false);
        };
        const turn = (): void => {
          signal.removeEventListener('abort', giveUp);
          resolve(true);
        };
        if (first) server.waiting.unshift(turn);
        else server.waiting.push(turn);
        signal.addEventListener('abort', giveUp, { once: true });
      });
    },
    leave(guild: GuildId): void {
      const server = servers.get(guild);
      if (!server) return;
      const turn = server.waiting.shift();
      if (turn) turn();
      else server.taken -= 1;
    },
  };
}

const describe = (problem: unknown): string => (problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem);

export function createEngine(parts: ClearingParts): Engine {
  const { discord, access, settings, journal, store, log, pace } = parts;
  const switchedOff = (guild: GuildId): boolean => !settings.read(guild, 'clearing').enabled;
  const jobs = new Map<EntityId, Job>();
  const places = createPlaces(mostWorking);
  let launch: ((id: EntityId, job: Job) => void) | null = null;
  /** The channels being worked on, and when each last got further. */
  const atWork = new Map<TargetRow, Millis>();
  let waitingForPlace = 0;
  let messagesDeleted = 0;
  const gotFurther = (target: TargetRow): void => {
    if (atWork.has(target)) atWork.set(target, discord.serverTime());
  };

  /** While the database cannot be written, waits and tries again. Answers null when `signal` aborts first. */
  async function save<T>(work: (tx: Tx) => T, signal: AbortSignal): Promise<{ value: T } | null> {
    for (;;) {
      const saved = saveNow(work);
      if (saved) return saved;
      await wait(pace.saving, undefined, { signal }).catch(() => undefined);
      if (signal.aborted) return null;
    }
  }

  /** One attempt, for what must not be saved later than it was decided. Answers null when nothing can be saved now. */
  function saveNow<T>(work: (tx: Tx) => T): { value: T } | null {
    try {
      return { value: store.transaction(work) };
    } catch (problem) {
      if (!isNotWritable(problem)) throw problem;
    }
    log('warn', 'clear.cannotSave');
    return null;
  }

  const later = (error: DiscordError): Step => ({ kind: 'later', mayHaveHappened: error.code === 'unavailable' && error.mayHaveHappened });

  const rejected = (discordCode: number): Step => ({ kind: 'failed', failure: { code: 'rejected', discordCode } });
  const isRejected = (step: Step | 'done', discordCode: number): boolean =>
    step !== 'done' && step.kind === 'failed' && step.failure.code === 'rejected' && step.failure.discordCode === discordCode;

  /** What an error means when it is about the whole channel or thread; null when it is only about the request. */
  function placeProblem(error: DiscordError, capability: ClearCapability = 'clearInPlace'): Step | null {
    if (error.code === 'forbidden') return { kind: 'failed', failure: { code: 'forbidden', capability } };
    if (isPassing(error)) return later(error);
    // Anything but the message being gone means the channel or the server is.
    if (error.code === 'notFound' && error.discordCode !== unknownMessage) return rejected(error.discordCode);
    return error.code === 'rejected' && error.discordCode === archivedThread ? rejected(archivedThread) : null;
  }
  const problemOf = (error: DiscordError, capability?: ClearCapability): Step => placeProblem(error, capability) ?? rejected('discordCode' in error ? error.discordCode : 0);

  /** Null when the bot may. */
  function accessProblem(checked: Result<void, AccessError>, capability: ClearCapability = 'clearInPlace'): Step | null {
    if (checked.ok) return null;
    return checked.error.code === 'botMissing' ? { kind: 'failed', failure: { code: 'forbidden', capability } } : { kind: 'later', mayHaveHappened: false };
  }

  /** `outdated` is asked only after at least one message was dealt with, so reading again always gets further. */
  async function deleteSingly({ target, requests, reason, halt, refused, saved }: Work, place: ChannelId, ids: MessageId[], outdated: () => boolean): Promise<Step | typeof readAgain> {
    for (const [index, id] of ids.entries()) {
      if (halt.aborted) return { kind: 'stopped' };
      if (index > 0 && outdated()) return readAgain;
      const done = await requests.deleteMessage(place, id, reason, halt);
      const problem = done.ok ? null : placeProblem(done.error);
      if (problem) return problem;
      if (!done.ok && done.error.code !== 'notFound') {
        refused.add(id);
        continue;
      }
      target.deleted += 1;
      messagesDeleted += 1;
      if (!(await saved())) return { kind: 'stopped' };
    }
    return next;
  }

  async function deletePage(work: Work, { place, filter, floorId }: Room, page: MessageView[], readAt: number): Promise<Step | typeof readAgain> {
    const { target, requests, reason, halt, refused, saved } = work;
    const isBelowFloor = (id: MessageId): boolean => floorId !== null && compareSnowflakes(id, floorId) < 0;
    // The first line of a thread belongs to the thread; like what the filter leaves out, it does not count as a failure.
    const meant = page.filter((m) => !m.starter && matches(filter, m) && !isBelowFloor(m.id));
    for (const m of meant) if (!m.deletable) refused.add(m.id);
    const youngest = discord.serverTime() - bulkAge;
    const wanted = meant.filter((m) => !refused.has(m.id)).map((m) => m.id);
    const young = wanted.filter((id) => timeOf(id) > youngest);
    let singly = wanted;
    if (young.length >= 2) {
      if (halt.aborted) return { kind: 'stopped' };
      const done = await requests.bulkDelete(place, young, reason, halt);
      if (done.ok) {
        target.deleted += young.length;
        messagesDeleted += young.length;
        singly = wanted.filter((id) => timeOf(id) <= youngest);
        if (!(await saved())) return { kind: 'stopped' };
      } else {
        const problem = placeProblem(done.error);
        if (problem) return problem;
        // Refused as a batch, over age or anything else: each message still gets its own try.
      }
    }
    // Old messages go slowly, and one further down the page may be pinned meanwhile.
    return deleteSingly(work, place, singly, () => filter.keepPinned && performance.now() - readAt >= pace.pinsTrusted);
  }

  /** The channel looks empty. Without Read Message History, Discord shows that instead of an error. */
  const emptyProblem = async ({ clear, target }: Work): Promise<Step | null> => accessProblem(await access.checkBotFresh(clear.guildId, 'clearInPlace', target.channelId, 'background'));

  /**
   * For "the newest N": walks back to the Nth message that matches and saves it, before anything is deleted. Then the clear
   * covers the same messages however often it is taken up again. Each call reads one page.
   */
  function floorSteps(work: Work): () => Promise<Step | 'done'> {
    const { clear: { filter, cutoffId }, target, requests, saved } = work;
    let before = startOf(filter, cutoffId);
    let left = filter.lastN ?? 0;
    let lowest: MessageId | null = null;
    return async () => {
      const page = await requests.listMessages(target.channelId, before, pageSize);
      if (!page.ok) return problemOf(page.error);
      const oldest = page.value.at(-1);
      const problem = oldest === undefined ? await emptyProblem(work) : null;
      if (problem) return problem;
      const found = page.value.filter((m) => matches(filter, m)).slice(0, left);
      left -= found.length;
      lowest = found.at(-1)?.id ?? lowest;
      if (oldest !== undefined && left > 0 && !isLast(filter, oldest.id)) {
        before = oldest.id;
        return next;
      }
      if (lowest === null) return 'done';
      target.floorId = lowest;
      target.phase = 'messages';
      return (await saved()) ? next : { kind: 'stopped' };
    };
  }

  /** The threads of the channel, or posts of the forum, that were there at the cutoff. Newest first. */
  async function threadsOf({ clear: { cutoffId }, target, requests, halt }: Work): Promise<Step | ThreadView[]> {
    const found = new Map<ChannelId, ThreadView>();
    for (const set of setsIn(target.kind)) {
      for (let before: string | null = null; ;) {
        if (halt.aborted) return { kind: 'stopped' };
        const page: Awaited<ReturnType<DiscordRequests['listThreads']>> = await requests.listThreads(target.channelId, set, before);
        if (!page.ok) return problemOf(page.error, 'deleteThreads');
        for (const thread of page.value.items) {
          // A thread has the ID of the message it began with, so one made after the cutoff can have an older ID.
          if (compareSnowflakes(thread.id, cutoffId) < 0 && thread.createdAt < timeOf(cutoffId)) found.set(thread.id, thread);
        }
        before = page.value.next;
        if (before === null) break;
      }
    }
    return [...found.values()].sort((a, b) => compareSnowflakes(b.id, a.id));
  }

  /** The same for the newest N posts of a forum. Each call looks at one post. */
  function postFloorSteps(work: Work): () => Promise<Step | 'done'> {
    const { clear: { filter }, target, requests, saved } = work;
    let posts: ThreadView[] | null = null;
    let left = filter.lastN ?? 0;
    let lowest: ChannelId | null = null;
    return async () => {
      if (posts === null) {
        const listed = await threadsOf(work);
        if (!Array.isArray(listed)) return listed;
        posts = listed.filter((post) => matchesPost(filter, post) && !(filter.keepPinned && post.pinned));
      }
      const post = posts[0];
      if (post !== undefined && left > 0) {
        const meant = await startedAsMeant(filter, requests, post.id);
        const problem = meant.ok ? null : problemOf(meant.error);
        if (problem && !isRejected(problem, unknownChannel)) return problem;
        posts.shift();
        if (meant.ok && meant.value) left -= 1;
        // A post whose start is gone does not count as one of the N, but it is within reach, so the report names it as kept.
        if (meant.ok && meant.value !== false) lowest = post.id;
        return next;
      }
      if (lowest === null) return 'done';
      target.floorId = lowest;
      target.phase = 'threads';
      return (await saved()) ? next : { kind: 'stopped' };
    };
  }

  /** Works back from the cutoff, one page at a time, until nothing older is meant. */
  async function clearPage(work: Work, room: Room): Promise<Step | 'done'> {
    const { clear: { cutoffId }, target, requests, refused, saved } = work;
    const { place, filter, floorId } = room;
    const readAt = performance.now();
    const page = await requests.listMessages(place, target.cursorId ?? startOf(filter, cutoffId), pageSize);
    if (!page.ok) return problemOf(page.error);
    const oldest = page.value.at(-1);
    if (oldest === undefined) return (await emptyProblem(work)) ?? 'done';
    const result = await deletePage(work, room, page.value, readAt);
    if (result === readAgain) return next;
    if (result.kind !== 'next') return result;
    target.cursorId = oldest.id;
    target.undeletable += refused.size;
    refused.clear();
    if (!(await saved())) return { kind: 'stopped' };
    return isLast(filter, oldest.id) || (floorId !== null && compareSnowflakes(oldest.id, floorId) <= 0) ? 'done' : next;
  }

  /**
   * Deals with the threads that existed at the cutoff, newest first. Each call does one step; the last one moves on to the
   * messages, which a forum has none of. The filter is about whole posts: what goes from one that stays is all but its pins.
   */
  function threadSteps(work: Work): () => Promise<Step | 'done'> {
    const { clear, target, requests, reason, halt, refused, saved } = work;
    let left: ChannelId[] | null = null;
    /** What `deleted` was when this run opened the thread it is in. */
    let openedAt: number | null = null;
    const save = async (): Promise<Step> => ((await saved()) ? next : { kind: 'stopped' });

    const isMeant = (thread: ThreadView): boolean => matchesPost(clear.filter, thread)
      && (target.cursorId === null || compareSnowflakes(thread.id, target.cursorId) < 0)
      && (target.floorId === null || compareSnowflakes(thread.id, target.floorId) >= 0);

    function leave(thread: ChannelId): Promise<Step> {
      target.threadId = null;
      target.threadReopened = false;
      target.cursorId = thread;
      openedAt = null;
      return save();
    }
    function gone(thread: ChannelId): Promise<Step> {
      target.threadsDeleted += 1;
      return leave(thread);
    }

    /** It stays as it is. */
    function keep(thread: ChannelId): Promise<Step> {
      target.threadsKept += 1;
      return leave(thread);
    }

    async function decide(id: ChannelId): Promise<Step> {
      const meant = await startedAsMeant(clear.filter, requests, id);
      if (!meant.ok) {
        const problem = problemOf(meant.error);
        return isRejected(problem, unknownChannel) ? leave(id) : problem;
      }
      if (meant.value === null) return keep(id);
      if (!meant.value) return leave(id);
      let stays = false;
      if (clear.filter.keepPinned) {
        const pins = await requests.hasPins(id);
        const problem = pins.ok ? null : problemOf(pins.error);
        if (problem) return isRejected(problem, unknownChannel) ? gone(id) : problem;
        stays = pins.ok && pins.value;
        // Without Read Message History, Discord shows no pins instead of an error.
        const unreadable = stays ? null : accessProblem(await access.checkBotFresh(clear.guildId, 'clearInPlace', target.channelId, 'background'));
        if (unreadable) return unreadable;
      }
      // Asked last: pinning posts a message too, so this also shows a pin that was set since.
      const thread = await requests.getThread(id);
      if (!thread.ok) {
        const problem = problemOf(thread.error, 'deleteThreads');
        return isRejected(problem, unknownChannel) ? gone(id) : problem;
      }
      const { newestMessageId, archived, locked, pinned } = thread.value;
      if (clear.filter.keepPinned && pinned) return keep(id);
      stays ||= newestMessageId !== null && compareSnowflakes(newestMessageId, clear.cutoffId) >= 0;
      if (halt.aborted) return { kind: 'stopped' };
      if (stays) {
        target.threadId = id;
        target.cursorId = null;
        // Discord lets messages be deleted in an archived thread, unless it is locked too.
        target.threadReopened = archived && locked;
        target.threadsKept += 1;
        return save();
      }
      const done = await requests.deleteChannel(id, reason);
      const problem = done.ok ? null : problemOf(done.error, 'deleteThreads');
      return problem === null || isRejected(problem, unknownChannel) ? gone(id) : problem;
    }

    /** One step in a thread that stays. */
    async function inside(id: ChannelId): Promise<Step> {
      if (target.threadReopened && openedAt === null) {
        const opened = await requests.setThreadArchived(id, false, reason);
        const problem = opened.ok ? null : problemOf(opened.error, 'deleteThreads');
        if (problem && !isRejected(problem, unknownChannel)) return problem;
        openedAt = target.deleted;
      }
      let result = await clearPage(work, { place: id, filter: { keepPinned: clear.filter.keepPinned }, floorId: null });
      if (isRejected(result, archivedThread) && openedAt !== target.deleted) {
        // Discord archives a quiet thread by itself, also while its messages are being deleted.
        target.threadReopened = true;
        openedAt = null;
        return save();
      }
      if (result === 'done' && target.threadReopened) {
        const closed = await requests.setThreadArchived(id, true, reason);
        if (!closed.ok) result = problemOf(closed.error, 'deleteThreads');
      }
      if (isRejected(result, unknownChannel)) {
        refused.clear();
        target.threadsKept -= 1;
        return gone(id);
      }
      return result === 'done' ? leave(id) : result;
    }

    return async () => {
      const possible = accessProblem(access.checkBot(clear.guildId, 'deleteThreads', target.channelId), 'deleteThreads');
      if (possible) return possible;
      if (target.threadId !== null) return inside(target.threadId);
      if (left === null) {
        const listed = await threadsOf(work);
        if (!Array.isArray(listed)) return listed;
        left = listed.filter(isMeant).map((thread) => thread.id);
      }
      const thread = left[0];
      if (thread === undefined) {
        if (target.kind === 'forum') return 'done';
        target.phase = 'messages';
        target.cursorId = null;
        return save();
      }
      const result = await decide(thread);
      if (result.kind === 'next') left.shift();
      return result;
    };
  }

  /** What comes first differs: the floor for "the newest N", the threads for a wipe. The messages of the channel itself come last. */
  async function clearChannel(work: Work): Promise<StoredFailure | 'done' | 'stopped'> {
    const { clear, target, halt, refused, saved } = work;
    const steps: Partial<Record<TargetRow['phase'], () => Promise<Step | 'done'>>> = {
      floor: target.kind === 'forum' ? postFloorSteps(work) : floorSteps(work),
      threads: threadSteps(work),
      messages: () => clearPage(work, { place: target.channelId, filter: clear.filter, floorId: target.floorId }),
    };
    let failures = 0;
    while (!halt.aborted) {
      const step = steps[target.phase];
      if (!step) throw new Error('this phase is only for a channel that is replaced');
      const possible = accessProblem(access.checkBot(clear.guildId, 'clearInPlace', target.channelId));
      const result = possible ?? await step();
      if (result === 'done') return 'done';
      if (result.kind === 'later') {
        target.countIsMinimum ||= result.mayHaveHappened;
        failures += 1;
        log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
        // What the failed step found out is kept, but keeping it is not getting further.
        const lastProgress = atWork.get(target);
        const kept = await saved();
        if (lastProgress !== undefined) atWork.set(target, lastProgress);
        if (kept) await waitAfter(failures, pace, halt);
        continue;
      }
      failures = 0;
      if (result.kind === 'next') {
        // Some steps only read, and save nothing.
        gotFurther(target);
        continue;
      }
      // Only for the end that follows: after a restart the page is read and counted again.
      target.undeletable += refused.size;
      return result.kind === 'failed' ? result.failure : 'stopped';
    }
    return 'stopped';
  }

  /** Answers false when the program stops before the end could be saved; the next start then takes the channel up again. */
  async function end({ clear, target }: Work, targets: TargetRow[], { state, failure }: Ending, signal: AbortSignal): Promise<boolean> {
    target.state = state;
    target.failure = failure;
    target.snapshot = null;
    const isLast = !targets.some(isLeft);
    if (isLast) {
      clear.status = targets.some((t) => t.state === 'cancelled' && (t.failure === null || t.failure.code === 'featureOff')) ? 'cancelled' : 'finished';
      clear.finishedAt = discord.serverTime();
    }
    const saved = await save((tx) => {
      // The end of another channel may still be waiting to be saved, and an ended clear must not have a channel that is left.
      for (const each of isLast ? targets : [target]) tx.clears.saveTarget(each);
      if (!isLast) return;
      tx.clears.setStatus(clear.id, clear.status, clear.finishedAt);
      // Read here: the person may have deleted their data since the clear was read.
      const erased = tx.clears.finishErasures(clear.id);
      const requestedBy = clear.requestedBy !== null && erased.includes(clear.requestedBy) ? null : clear.requestedBy;
      if (!(clear.source === 'schedule' && ranForNothing(targets))) journal.add(tx, clear.guildId, clearEntry({ ...clear, requestedBy }, targets));
    }, signal);
    if (!saved) return false;
    log('info', 'clear.ended', {
      clearId: clear.id, guildId: clear.guildId, channelId: target.channelId, state, deleted: target.deleted, undeletable: target.undeletable,
      threadsDeleted: target.threadsDeleted, threadsKept: target.threadsKept, replacementId: target.replacementId, failure: failure?.code ?? null,
    });
    return true;
  }

  /**
   * Archives a thread again that the clear opened and could not finish, however long Discord is out of reach.
   * After a "forbidden" it stays open, because no more is asked of Discord then.
   * Answers false when the program is stopping first: the clear must stay unfinished, so that the next start does this.
   */
  async function closeThread({ clear, target, requests, reason }: Work, forbidden: boolean, signal: AbortSignal): Promise<boolean> {
    if (target.threadId === null || !target.threadReopened) return true;
    let code: DiscordError['code'] = 'forbidden';
    for (let failures = 1; !forbidden && !signal.aborted; failures += 1) {
      const closed = await requests.setThreadArchived(target.threadId, true, reason);
      if (closed.ok) {
        target.threadReopened = false;
        return true;
      }
      code = closed.error.code;
      if (placeProblem(closed.error)?.kind !== 'later') break;
      await waitAfter(failures, pace, signal);
    }
    if (signal.aborted) return false;
    log('warn', 'clear.threadLeftOpen', { clearId: clear.id, threadId: target.threadId, code });
    return true;
  }

  /**
   * What keeps a channel whose turn has come from being started, or null. While Discord cannot be asked, waits and asks again.
   * `late` is null when the hour no longer counts.
   */
  async function problemBefore({ clear, target, halt }: Work, late: AbortSignal | null): Promise<Ending | 'stopped' | null> {
    if (halt.aborted) return 'stopped';
    // A clear by schedule has nobody whose rights could change, and no hour.
    if (clear.requestedBy === null || clear.source === 'schedule') return null;
    const actor: Actor = { guildId: clear.guildId, userId: clear.requestedBy, via: clear.source };
    const over = (): Ending | 'stopped' | null => {
      if (halt.aborted) return 'stopped';
      // A channel whose old self is being deleted is finished whatever the settings say.
      if (!hasBegun(target) && switchedOff(clear.guildId)) return { state: 'cancelled', failure: { code: 'featureOff' } };
      return late !== null && (late.aborted || discord.serverTime() - clear.createdAt >= pace.starting) ? { state: 'cancelled', failure: { code: 'expired' } } : null;
    };
    for (let failures = 1; ; failures += 1) {
      const before = over();
      if (before) return before;
      const caps: ClearCapability[] = clear.method === 'recreate' ? ['recreateChannel'] : target.includeThreads ? ['clearInPlace', 'deleteThreads'] : ['clearInPlace'];
      const checked = await Promise.all(caps.map((cap) => access.check(actor, cap, target.channelId, 'background')));
      const after = over();
      if (after) return after;
      const refused = checked.flatMap((c) => (c.ok ? [] : [c.error.code]));
      if (refused.length === 0) return null;
      if (!refused.includes('cannotCheck')) {
        // In a channel that is gone nobody has any rights.
        const isGone = discord.guild(clear.guildId)?.channels.has(target.channelId) === false;
        return isGone ? { state: 'failed', failure: { code: 'rejected', discordCode: unknownChannel } } : { state: 'cancelled', failure: { code: 'requesterNotAllowed' } };
      }
      await waitAfter(failures, pace, late ? AbortSignal.any([halt, late]) : halt);
    }
  }

  const recreate = createRecreating(parts, access, { save, saveNow, problemBefore });

  /**
   * Marks a channel whose turn has come as started, or answers what keeps it from that. While nothing can be saved, waits and
   * checks everything again: the hour or the requester's rights can end meanwhile.
   */
  async function begin(work: Work, late: AbortSignal): Promise<Ending | 'stopped' | null> {
    const { clear, target, halt } = work;
    for (;;) {
      const problem = await problemBefore(work, late);
      if (problem) return problem;
      const saved = saveNow((tx) => {
        tx.clears.saveTarget({ ...target, state: 'running' });
        tx.clears.setStatus(clear.id, 'running', null);
      });
      if (saved) {
        clear.status = 'running';
        target.state = 'running';
        return null;
      }
      await wait(pace.saving, undefined, { signal: AbortSignal.any([halt, late]) }).catch(() => undefined);
    }
  }

  /** Takes one channel from waiting for its turn to its end. Answers false when the next start has to take it up again. */
  async function clearTarget(work: Work, targets: TargetRow[], late: AbortSignal, signal: AbortSignal): Promise<boolean> {
    const { clear, target } = work;
    const recreating = clear.method === 'recreate';
    // Once the old channel is being deleted, only the end of the program holds the rest up.
    const halt = hasBegun(target) ? signal : work.halt;
    const resumed = target.state === 'running';
    if (resumed) {
      // The stop may have fallen between a deletion and its count.
      target.countIsMinimum = !recreating;
      log('info', 'clear.resumed', { clearId: clear.id, channelId: target.channelId, deleted: target.deleted });
    }
    waitingForPlace += 1;
    const hasPlace = await places.take(clear.guildId, resumed, resumed ? halt : AbortSignal.any([halt, late]));
    waitingForPlace -= 1;
    if (hasPlace) atWork.set(target, discord.serverTime());
    try {
      // A channel that was being replaced may have a new one already, which must not stay behind after a cancel.
      let ending = resumed && recreating ? null : halt.aborted ? 'stopped' as const : resumed ? null : await begin(work, late);
      if (ending === null && recreating) {
        ending = await recreate(work, late, signal);
      } else if (ending === null) {
        const result = await clearChannel(work);
        ending = result === 'stopped' ? result : result === 'done' ? { state: 'done', failure: null } : { state: 'failed', failure: result };
      }
      const closed = await closeThread(work, ending !== 'stopped' && ending.failure?.code === 'forbidden', signal);
      if (!closed || (ending === 'stopped' && signal.aborted)) return false;
      const cancelled: Ending = { state: 'cancelled', failure: switchedOff(clear.guildId) ? { code: 'featureOff' } : null };
      // A recreate ends itself when told to stop, without knowing whether it was this switch.
      return await end(work, targets, ending === 'stopped' || (ending.state === 'cancelled' && ending.failure === null) ? cancelled : ending, signal);
    } catch (problem) {
      log('error', 'clear.broke', { clearId: clear.id, channelId: target.channelId, problem: describe(problem) });
      target.countIsMinimum = !recreating;
      return (await closeThread(work, false, signal)) && (await end(work, targets, { state: 'failed', failure: null }, signal));
    } finally {
      atWork.delete(target);
      if (hasPlace) places.leave(clear.guildId);
    }
  }

  async function load(id: EntityId, signal: AbortSignal): Promise<{ clear: ClearRow; targets: TargetRow[] } | null> {
    const found = await save((tx) => tx.clears.get(id), signal);
    if (!found) return null;
    if (!found.value || found.value.targets.length === 0) throw new Error('a queued clear is not in the database');
    return found.value;
  }

  const reporterFor = (clear: ClearRow, targets: TargetRow[], place: ProgressPlace | undefined, signal: AbortSignal): Reporter => createReporter({
    clear, targets, place, pace, log, signal, requests: discord.requests(clear.guildId, 'background', 'clearing'),
    save: async (change) => (await save(change, signal)) !== null,
  });

  async function perform(id: EntityId, job: Job, stopping: AbortSignal): Promise<void> {
    // A dropped clear ends the way the program does: nothing more is asked, changed or shown.
    const signal = AbortSignal.any([stopping, job.dropped.signal]);
    const loaded = await load(id, signal);
    if (!loaded) return;
    const { clear, targets } = loaded;
    const reporter = reporterFor(clear, targets, job.place, signal);
    if (clear.cancelRequestedAt !== null) job.cancel.abort();
    const halt = AbortSignal.any([signal, job.cancel.signal]);
    const late = new AbortController();
    const hour = clear.requestedBy === null || clear.source === 'schedule' ? undefined : setTimeout(() => late.abort(), Math.max(clear.createdAt + pace.starting - discord.serverTime(), 0));
    const requests = discord.requests(clear.guildId, 'background', 'clearing');
    const reason = `Clear ${id}${clear.requestedBy === null ? '' : ` requested by ${clear.requestedBy}`}`;
    // Those that had started go first.
    const left = targets.filter(isLeft).sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running'));
    const ended = await Promise.all(left.map((target) => clearTarget({
      clear, target, halt, requests, reason, refused: new Set(),
      async saved(until = halt) {
        const done = await save((tx) => tx.clears.saveTarget(target), until);
        if (done) reporter.update();
        if (done) gotFurther(target);
        return done !== null;
      },
    }, targets, late.signal, signal)));
    clearTimeout(hour);
    job.ended.resolve();
    await (ended.every(Boolean) ? reporter.finish() : reporter.settled());
  }

  return {
    health: (now) => ({
      running: atWork.size, waiting: waitingForPlace, messagesDeleted,
      longestWithoutProgressMs: Math.max(0, ...[...atWork.values()].map((last) => now - last)),
    }),
    add(id, place) {
      const job: Job = { place, cancel: new AbortController(), dropped: new AbortController(), ended: Promise.withResolvers() };
      jobs.set(id, job);
      launch?.(id, job);
    },
    async cancel(id) {
      const job = jobs.get(id);
      job?.cancel.abort();
      await job?.ended.promise;
    },
    stop(id) {
      jobs.get(id)?.cancel.abort();
    },
    drop(id) {
      jobs.get(id)?.dropped.abort();
    },
    async run(signal) {
      const working = new Set<Promise<void>>();
      const track = (id: EntityId, doing: Promise<void>): void => {
        const tracked = doing
          .catch((problem: unknown) => log('error', 'clear.broke', { clearId: id, problem: describe(problem) }))
          .finally(() => working.delete(tracked));
        working.add(tracked);
      };
      const start = (id: EntityId, job: Job): void => track(id, perform(id, job, signal).finally(() => {
        job.ended.resolve();
        jobs.delete(id);
      }));

      const left = await save((tx) => ({ unfinished: tx.clears.unfinished(), unreported: tx.clears.unreported() }), signal);
      for (const id of left?.value.unfinished ?? []) if (!jobs.has(id)) this.add(id);
      for (const [id, job] of jobs) start(id, job);
      launch = start;
      for (const id of left?.value.unreported ?? []) {
        track(id, load(id, signal).then((found) => (found ? reporterFor(found.clear, found.targets, undefined, signal).finish() : undefined)));
      }
      if (!signal.aborted) await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
      await Promise.all(working);
    },
  };
}

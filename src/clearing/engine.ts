import { setTimeout as wait } from 'node:timers/promises';
import type { AccessError } from '../access/index.ts';
import type { ChannelId, EntityId, MessageId } from '../core/index.ts';
import { timeOf } from '../core/index.ts';
import type { DiscordError, DiscordRequests, MessageView } from '../discord/index.ts';
import { type ClearRow, isNotWritable, type StoredFailure, type TargetRow, type Tx } from '../store/index.ts';
import type { ClearingParts, ProgressPlace } from './index.ts';
import { createReporter, type Reporter, waitAfter } from './progress.ts';

const pageSize = 100;
const unknownMessage = 10008;
/** Discord refuses to delete older messages in bulk after 14 days; the hour covers clocks and waiting. */
const bulkAge = 14 * 24 * 3_600_000 - 3_600_000;

type Step = { kind: 'next' } | { kind: 'later'; mayHaveHappened: boolean } | { kind: 'failed'; failure: StoredFailure } | { kind: 'stopped' };
const next: Step = { kind: 'next' };

/** `saved` answers false when the clear was told to stop before its count could be saved. */
interface Work { clear: ClearRow; target: TargetRow; requests: DiscordRequests; reason: string; halt: AbortSignal; saved(): Promise<boolean> }
interface Job { place: ProgressPlace | undefined; cancel: AbortController; ended: PromiseWithResolvers<void> }

export interface Engine {
  add(id: EntityId, place?: ProgressPlace): void;
  /** No delete request is sent after this call, apart from one already on its way. Resolves once the clear has ended. */
  cancel(id: EntityId): Promise<void>;
  run(signal: AbortSignal): Promise<void>;
}

const describe = (problem: unknown): string => (problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem);

export function createEngine({ discord, access, store, log, pace }: ClearingParts): Engine {
  const jobs = new Map<EntityId, Job>();
  let launch: ((id: EntityId, job: Job) => void) | null = null;

  /** While the database cannot be written, waits and tries again. Answers null when `signal` aborts first. */
  async function save<T>(work: (tx: Tx) => T, signal: AbortSignal): Promise<{ value: T } | null> {
    for (;;) {
      try {
        return { value: store.transaction(work) };
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
      }
      log('warn', 'clear.cannotSave');
      await wait(pace.saving, undefined, { signal }).catch(() => undefined);
      if (signal.aborted) return null;
    }
  }

  const later = (error: DiscordError): Step => ({ kind: 'later', mayHaveHappened: error.code === 'unavailable' && error.mayHaveHappened });

  /** What an error means when it is about the whole channel; null when it is only about the request. */
  function channelProblem(error: DiscordError): Step | null {
    if (error.code === 'forbidden') return { kind: 'failed', failure: { code: 'forbidden', capability: 'clearInPlace' } };
    if (error.code === 'unavailable' || error.code === 'badToken') return later(error);
    // Anything but the message being gone means the channel or the server is.
    if (error.code === 'notFound' && error.discordCode !== unknownMessage) return { kind: 'failed', failure: { code: 'rejected', discordCode: error.discordCode } };
    return null;
  }

  const accessProblem = (error: AccessError): Step =>
    error.code === 'botMissing' ? { kind: 'failed', failure: { code: 'forbidden', capability: 'clearInPlace' } } : { kind: 'later', mayHaveHappened: false };

  async function deleteSingly({ target, requests, reason, halt, saved }: Work, ids: MessageId[], refused: Set<MessageId>): Promise<Step> {
    for (const id of ids) {
      if (halt.aborted) return { kind: 'stopped' };
      const done = await requests.deleteMessage(target.channelId, id, reason, halt);
      const problem = done.ok ? null : channelProblem(done.error);
      if (problem) return problem;
      if (!done.ok && done.error.code !== 'notFound') {
        refused.add(id);
        continue;
      }
      target.deleted += 1;
      if (!(await saved())) return { kind: 'stopped' };
    }
    return next;
  }

  async function deletePage(work: Work, page: MessageView[], refused: Set<MessageId>): Promise<Step> {
    const { target, requests, reason, halt, saved } = work;
    for (const m of page) if (!m.deletable) refused.add(m.id);
    const youngest = discord.serverTime() - bulkAge;
    const wanted = page.filter((m) => !refused.has(m.id)).map((m) => m.id);
    const young = wanted.filter((id) => timeOf(id) > youngest);
    let singly = wanted;
    if (young.length >= 2) {
      if (halt.aborted) return { kind: 'stopped' };
      const done = await requests.bulkDelete(target.channelId, young, reason, halt);
      if (done.ok) {
        target.deleted += young.length;
        singly = wanted.filter((id) => timeOf(id) <= youngest);
        if (!(await saved())) return { kind: 'stopped' };
      } else {
        const problem = channelProblem(done.error);
        if (problem) return problem;
        // Refused as a batch, over age or anything else: each message still gets its own try.
      }
    }
    return deleteSingly(work, singly, refused);
  }

  /** Works back from the cutoff, page by page, until nothing older is left. */
  async function clearChannel(work: Work): Promise<StoredFailure | 'done' | 'stopped'> {
    const { clear, target, requests, halt, saved } = work;
    /** Messages on the current page that stay. Kept while a page is read again, so none is counted twice. */
    let refused = new Set<MessageId>();
    let failures = 0;

    async function step(channel: ChannelId): Promise<Step | 'done'> {
      const possible = access.checkBot(clear.guildId, 'clearInPlace', channel);
      if (!possible.ok) return accessProblem(possible.error);
      const page = await requests.listMessages(channel, target.cursorId ?? clear.cutoffId, pageSize);
      if (!page.ok) {
        const code = 'discordCode' in page.error ? page.error.discordCode : 0;
        return channelProblem(page.error) ?? { kind: 'failed', failure: { code: 'rejected', discordCode: code } };
      }
      const oldest = page.value.at(-1);
      if (oldest === undefined) {
        // Without Read Message History, Discord shows an empty channel instead of an error.
        const readable = await access.checkBotFresh(clear.guildId, 'clearInPlace', channel);
        return readable.ok ? 'done' : accessProblem(readable.error);
      }
      const result = await deletePage(work, page.value, refused);
      if (result.kind !== 'next') return result;
      target.cursorId = oldest.id;
      target.undeletable += refused.size;
      refused = new Set();
      return (await saved()) ? next : { kind: 'stopped' };
    }

    while (!halt.aborted) {
      const result = await step(target.channelId);
      if (result === 'done') return 'done';
      if (result.kind === 'later') {
        target.countIsMinimum ||= result.mayHaveHappened;
        failures += 1;
        log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
        if (await saved()) await waitAfter(failures, pace, halt);
        continue;
      }
      failures = 0;
      if (result.kind === 'next') continue;
      // Only for the end that follows: after a restart the page is read and counted again.
      target.undeletable += refused.size;
      return result.kind === 'failed' ? result.failure : 'stopped';
    }
    return 'stopped';
  }

  /** Answers false when the program stops before the end could be saved; the next start then takes the clear up again. */
  async function end(clear: ClearRow, target: TargetRow, state: TargetRow['state'], failure: StoredFailure | null, signal: AbortSignal): Promise<boolean> {
    target.state = state;
    target.failure = failure;
    clear.status = state === 'cancelled' ? 'cancelled' : 'finished';
    clear.finishedAt = discord.serverTime();
    const saved = await save((tx) => {
      tx.clears.saveTarget(target);
      tx.clears.setStatus(clear.id, clear.status, clear.finishedAt);
    }, signal);
    if (!saved) return false;
    log('info', 'clear.ended', {
      clearId: clear.id, guildId: clear.guildId, channelId: target.channelId, state, deleted: target.deleted, undeletable: target.undeletable,
      failure: failure?.code ?? null,
    });
    return true;
  }

  async function load(id: EntityId, signal: AbortSignal): Promise<{ clear: ClearRow; target: TargetRow } | null> {
    const found = await save((tx) => tx.clears.get(id), signal);
    if (!found) return null;
    const target = found.value?.targets[0];
    if (!found.value || !target) throw new Error('a queued clear is not in the database');
    return { clear: found.value.clear, target };
  }

  const reporterFor = (clear: ClearRow, target: TargetRow, place: ProgressPlace | undefined, signal: AbortSignal): Reporter => createReporter({
    clear, target, place, pace, log, signal, requests: discord.requests(clear.guildId, 'interactive', 'clearing'),
    save: async (change) => (await save(change, signal)) !== null,
  });

  async function work(id: EntityId, job: Job, signal: AbortSignal): Promise<void> {
    const loaded = await load(id, signal);
    if (!loaded) return;
    const { clear, target } = loaded;
    const reporter = reporterFor(clear, target, job.place, signal);
    if (clear.cancelRequestedAt !== null) job.cancel.abort();
    const halt = AbortSignal.any([signal, job.cancel.signal]);
    // Taken up again after a stop, which may have fallen between a deletion and its count.
    if (target.state === 'running') {
      target.countIsMinimum = true;
      log('info', 'clear.resumed', { clearId: id, deleted: target.deleted });
    }
    let ended: boolean;
    try {
      clear.status = 'running';
      target.state = 'running';
      await save((tx) => {
        tx.clears.saveTarget(target);
        tx.clears.setStatus(id, clear.status, null);
      }, halt);
      const result = await clearChannel({
        clear, target, halt, requests: discord.requests(clear.guildId, 'interactive', 'clearing'),
        reason: `Clear ${id}${clear.requestedBy === null ? '' : ` requested by ${clear.requestedBy}`}`,
        async saved() {
          const done = await save((tx) => tx.clears.saveTarget(target), halt);
          if (done) reporter.update();
          return done !== null;
        },
      });
      if (result === 'stopped' && signal.aborted) ended = false;
      else if (result === 'stopped') ended = await end(clear, target, 'cancelled', null, signal);
      else if (result === 'done') ended = await end(clear, target, 'done', null, signal);
      else ended = await end(clear, target, 'failed', result, signal);
    } catch (problem) {
      log('error', 'clear.broke', { clearId: id, problem: describe(problem) });
      target.countIsMinimum = true;
      ended = await end(clear, target, 'failed', null, signal);
    }
    job.ended.resolve();
    await (ended ? reporter.finish() : reporter.settled());
  }

  return {
    add(id, place) {
      const job: Job = { place, cancel: new AbortController(), ended: Promise.withResolvers() };
      jobs.set(id, job);
      launch?.(id, job);
    },
    async cancel(id) {
      const job = jobs.get(id);
      job?.cancel.abort();
      await job?.ended.promise;
    },
    async run(signal) {
      const working = new Set<Promise<void>>();
      const track = (id: EntityId, doing: Promise<void>): void => {
        const tracked = doing
          .catch((problem: unknown) => log('error', 'clear.broke', { clearId: id, problem: describe(problem) }))
          .finally(() => working.delete(tracked));
        working.add(tracked);
      };
      const start = (id: EntityId, job: Job): void => track(id, work(id, job, signal).finally(() => {
        job.ended.resolve();
        jobs.delete(id);
      }));

      const left = await save((tx) => ({ unfinished: tx.clears.unfinished(), unreported: tx.clears.unreported() }), signal);
      for (const id of left?.value.unfinished ?? []) if (!jobs.has(id)) this.add(id);
      for (const [id, job] of jobs) start(id, job);
      launch = start;
      for (const id of left?.value.unreported ?? []) {
        track(id, load(id, signal).then((found) => (found ? reporterFor(found.clear, found.target, undefined, signal).finish() : undefined)));
      }
      if (!signal.aborted) await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
      await Promise.all(working);
    },
  };
}

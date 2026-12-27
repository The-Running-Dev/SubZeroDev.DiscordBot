import { setTimeout as wait } from 'node:timers/promises';
import type { AccessError } from '../access/index.ts';
import type { ChannelId, EntityId, MessageId, Millis } from '../core/index.ts';
import { timeOf } from '../core/index.ts';
import type { DiscordError, DiscordRequests, MessageView } from '../discord/index.ts';
import type { ClearRow, StoredFailure, TargetRow } from '../store/index.ts';
import { type ClearingParts, type ProgressPlace, viewOf } from './index.ts';

const pageSize = 100;
const unknownMessage = 10008;
/** Discord refuses to delete older messages in bulk after 14 days; the hour covers clocks and waiting. */
const bulkAge = 14 * 24 * 3_600_000 - 3_600_000;
const longestWait = 60_000;

type Step = { kind: 'next' } | { kind: 'later'; mayHaveHappened: boolean } | { kind: 'failed'; failure: StoredFailure } | { kind: 'stopped' };
const next: Step = { kind: 'next' };

export interface Engine { add(id: EntityId, progress?: ProgressPlace): void; run(signal: AbortSignal): Promise<void> }

export function createEngine({ discord, access, store, log }: ClearingParts): Engine {
  const places = new Map<EntityId, ProgressPlace>();
  let queue: EntityId[] = [];
  let wake = (): void => {};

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

  async function deleteSingly(target: TargetRow, ids: MessageId[], refused: Set<MessageId>, requests: DiscordRequests, reason: string, signal: AbortSignal): Promise<Step> {
    for (const id of ids) {
      if (signal.aborted) return { kind: 'stopped' };
      const done = await requests.deleteMessage(target.channelId, id, reason);
      const problem = done.ok ? null : channelProblem(done.error);
      if (problem) return problem;
      if (done.ok || done.error.code === 'notFound') target.deleted += 1;
      else refused.add(id);
    }
    return next;
  }

  async function deletePage(target: TargetRow, page: MessageView[], refused: Set<MessageId>, requests: DiscordRequests, reason: string, signal: AbortSignal): Promise<Step> {
    for (const m of page) if (!m.deletable) refused.add(m.id);
    const youngest = discord.serverTime() - bulkAge;
    const wanted = page.filter((m) => !refused.has(m.id)).map((m) => m.id);
    const young = wanted.filter((id) => timeOf(id) > youngest);
    let singly = wanted;
    if (young.length >= 2) {
      const done = await requests.bulkDelete(target.channelId, young, reason);
      if (done.ok) {
        target.deleted += young.length;
        singly = wanted.filter((id) => timeOf(id) <= youngest);
      } else {
        const problem = channelProblem(done.error);
        if (problem) return problem;
        // Refused as a batch, over age or anything else: each message still gets its own try.
      }
    }
    return deleteSingly(target, singly, refused, requests, reason, signal);
  }

  /** Works back from the cutoff, page by page, until nothing older is left. */
  async function clearChannel(clear: ClearRow, target: TargetRow, signal: AbortSignal): Promise<StoredFailure | 'done' | 'stopped'> {
    const requests = discord.requests(clear.guildId, 'interactive', 'clearing');
    const reason = `Clear ${clear.id}${clear.requestedBy === null ? '' : ` requested by ${clear.requestedBy}`}`;
    const save = (): void => store.transaction((tx) => tx.clears.saveTarget(target));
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
      const result = await deletePage(target, page.value, refused, requests, reason, signal);
      if (result.kind !== 'next') return result;
      target.cursorId = oldest.id;
      target.undeletable += refused.size;
      refused = new Set();
      return next;
    }

    while (!signal.aborted) {
      const result = await step(target.channelId);
      if (result === 'done') return 'done';
      if (result.kind === 'later') {
        target.countIsMinimum ||= result.mayHaveHappened;
        save();
        failures += 1;
        log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
        await wait(Math.min(1000 * 2 ** (failures - 1), longestWait), undefined, { signal }).catch(() => undefined);
        continue;
      }
      failures = 0;
      if (result.kind === 'failed') target.undeletable += refused.size;
      save();
      if (result.kind === 'failed') return result.failure;
      if (result.kind === 'stopped') return 'stopped';
    }
    return 'stopped';
  }

  function end(clear: ClearRow, target: TargetRow, state: TargetRow['state'], failure: StoredFailure | null): void {
    target.state = state;
    target.failure = failure;
    clear.status = state === 'cancelled' ? 'cancelled' : 'finished';
    clear.finishedAt = discord.serverTime() as Millis;
    store.transaction((tx) => {
      tx.clears.saveTarget(target);
      tx.clears.setStatus(clear.id, clear.status, clear.finishedAt);
    });
    log('info', 'clear.ended', {
      clearId: clear.id, guildId: clear.guildId, channelId: target.channelId, state, deleted: target.deleted, undeletable: target.undeletable,
      failure: failure?.code ?? null,
    });
  }

  async function work(id: EntityId, signal: AbortSignal): Promise<void> {
    const found = store.transaction((tx) => tx.clears.get(id));
    const target = found?.targets[0];
    if (!found || !target) throw new Error('a queued clear is not in the database');
    const { clear } = found;
    try {
      clear.status = 'running';
      target.state = 'running';
      store.transaction((tx) => {
        tx.clears.saveTarget(target);
        tx.clears.setStatus(id, clear.status, null);
      });
      const result = await clearChannel(clear, target, signal);
      if (result === 'stopped') return;
      if (result === 'done') end(clear, target, 'done', null);
      else end(clear, target, 'failed', result);
    } catch (problem) {
      log('error', 'clear.broke', { clearId: id, problem: problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem });
      target.countIsMinimum = true;
      end(clear, target, 'cancelled', null);
    }
    if (!(await places.get(id)?.report(viewOf(clear, [target])))) log('warn', 'clear.reportNotShown', { clearId: id });
  }

  return {
    add(id, progress) {
      if (progress) places.set(id, progress);
      queue.push(id);
      wake();
    },
    async run(signal) {
      // Clears cut off by a stop are ended here, so that their channels can be cleared again.
      store.transaction((tx) => {
        for (const id of tx.clears.unfinished()) {
          if (queue.includes(id)) continue;
          for (const target of tx.clears.get(id)?.targets ?? []) tx.clears.saveTarget({ ...target, state: 'cancelled', countIsMinimum: true });
          tx.clears.setStatus(id, 'cancelled', discord.serverTime());
          log('warn', 'clear.cutOff', { clearId: id });
        }
      });
      const working = new Set<Promise<void>>();
      signal.addEventListener('abort', () => wake(), { once: true });
      while (!signal.aborted) {
        const ids = queue;
        queue = [];
        for (const id of ids) {
          const job = work(id, signal)
            .catch((problem: unknown) => log('error', 'clear.broke', { clearId: id, problem: problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem }))
            .finally(() => {
              places.delete(id);
              working.delete(job);
            });
          working.add(job);
        }
        if (queue.length === 0 && !signal.aborted) await new Promise<void>((resolve) => { wake = resolve; });
      }
      await Promise.all(working);
    },
  };
}

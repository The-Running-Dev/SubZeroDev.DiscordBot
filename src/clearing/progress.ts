import { setTimeout as wait } from 'node:timers/promises';
import type { Log, Result } from '../core/index.ts';
import type { DiscordError, DiscordRequests } from '../discord/index.ts';
import type { ClearRow, TargetRow, Tx } from '../store/index.ts';
import { type Pace, type ProgressPlace, viewOf } from './index.ts';

/** Waits longer after each failure in a row; returns early when `signal` aborts. */
export const waitAfter = (failures: number, pace: Pace, signal: AbortSignal): Promise<void> =>
  wait(Math.min(pace.firstRetry * 2 ** (failures - 1), pace.longestRetry), undefined, { signal }).catch(() => undefined);

export interface Reporter {
  /** Shows the counts if it is time to. Never holds up the deleting. */
  update(): void;
  /** Shows the end, or removes the progress message after a clean one. */
  finish(): Promise<void>;
  /** Resolves once a message being posted is remembered for the next start. Other progress is not waited for. */
  settled(): Promise<void>;
}

interface ReporterParts {
  clear: ClearRow; target: TargetRow; place: ProgressPlace | undefined; requests: DiscordRequests; pace: Pace; log: Log; signal: AbortSignal;
  /** Answers false when the program stops before it could save. */
  save(work: (tx: Tx) => void): Promise<boolean>;
}

/** Everyone in the channel can read this, so it has counts only: no channel name, and not who asked. */
function publicText(target: TargetRow, ended: boolean, elsewhere: boolean): string {
  const clearing = elsewhere ? 'Clearing another channel' : 'Clearing';
  const counted = (count: number, one: string): string => `${count.toLocaleString('en')} ${one}${count === 1 ? '' : 's'}`;
  const messages = counted(target.deleted, 'message');
  const items = target.kind !== 'forum' ? messages : `${counted(target.threadsDeleted, 'post')}${target.deleted > 0 ? ` and ${messages}` : ''}`;
  const count = `${target.countIsMinimum ? 'at least ' : ''}${items} deleted`;
  if (!ended) return `${clearing}: ${count} so far.`;
  const kept = target.undeletable > 0 ? `, ${target.undeletable.toLocaleString('en')} could not be deleted` : '';
  return `${clearing} has ended: ${count}${kept}. Use /clears for details.`;
}

export function createReporter({ clear, target, place, requests, pace, log, signal, save }: ReporterParts): Reporter {
  let privately = place;
  let publicly = clear.progressChannelId !== null;
  let sending: Promise<void> | null = null;
  let posting: Promise<void> | null = null;
  let nextAt = Date.now() + pace.privateProgress;

  async function saveMessage(id: ClearRow['progressMessageId']): Promise<void> {
    clear.progressMessageId = id;
    const channel = clear.progressChannelId;
    if (channel !== null) await save((tx) => tx.clears.setProgress(clear.id, channel, id));
  }

  /** Answers null when the message was shown or can never be, and the error when trying again could help. */
  async function showPublicly(ended: boolean): Promise<DiscordError | null> {
    const channel = clear.progressChannelId;
    // After a "forbidden" no request goes to the cleared channel any more, so a progress message there stays as it is.
    if (!publicly || channel === null || (target.failure?.code === 'forbidden' && channel === target.channelId)) return null;
    const message = { text: publicText(target, ended, channel !== target.channelId) };
    let done: Result<unknown, DiscordError>;
    if (clear.progressMessageId === null) {
      const posted = requests.post(channel, message).then(async (answer) => {
        if (answer.ok) await saveMessage(answer.value);
        return answer;
      });
      posting = posted.then(() => undefined, () => undefined);
      done = await posted;
      // It may be there already, so posting again could leave two.
      if (!done.ok && done.error.code === 'unavailable' && done.error.mayHaveHappened) publicly = false;
    } else {
      done = await requests.edit(channel, clear.progressMessageId, message);
    }
    if (done.ok) return null;
    if (done.error.code !== 'unavailable') publicly = false;
    if (publicly) return done.error;
    log('warn', 'clear.progressNotShown', { clearId: clear.id, reason: done.error.code });
    return null;
  }

  async function showPrivately(): Promise<boolean> {
    if (privately && !(await privately.report(viewOf(clear, [target])))) privately = undefined;
    return privately !== undefined;
  }

  return {
    update() {
      if (sending || Date.now() < nextAt) return;
      sending = (async () => {
        if (!(await showPrivately()) && !signal.aborted) await showPublicly(false);
      })()
        .catch((problem: unknown) => log('error', 'clear.progressBroke', { clearId: clear.id, problem: problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem }))
        .finally(() => {
          sending = null;
          nextAt = Date.now() + (privately ? pace.privateProgress : pace.publicProgress);
        });
    },
    async finish() {
      await sending;
      const shown = await showPrivately();
      const clean = viewOf(clear, [target]).clean === true;
      for (let failures = 1; !signal.aborted; failures += 1) {
        let problem: DiscordError | null = null;
        if (!clean) {
          if (!shown || clear.progressMessageId !== null) problem = await showPublicly(true);
        } else if (clear.progressChannelId !== null && clear.progressMessageId !== null) {
          const removed = await requests.deleteMessage(clear.progressChannelId, clear.progressMessageId, `Clear ${clear.id} is done`);
          if (!removed.ok && removed.error.code === 'unavailable') problem = removed.error;
          else if (!removed.ok && removed.error.code !== 'notFound') log('warn', 'clear.progressNotRemoved', { clearId: clear.id, reason: removed.error.code });
        }
        if (problem === null) {
          // Forgetting the message marks it as needing nothing more after a restart.
          if (clear.progressMessageId !== null) await saveMessage(null);
          break;
        }
        await waitAfter(failures, pace, signal);
      }
      if (!shown) log('info', 'clear.reportNotPrivate', { clearId: clear.id });
    },
    async settled() {
      await posting;
    },
  };
}

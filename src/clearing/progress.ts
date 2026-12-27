import { setTimeout as wait } from 'node:timers/promises';
import type { ChannelId, Log, Result } from '../core/index.ts';
import { type DiscordError, type DiscordRequests, isPassing } from '../discord/index.ts';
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
  clear: ClearRow; targets: TargetRow[]; place: ProgressPlace | undefined; requests: DiscordRequests; pace: Pace; log: Log; signal: AbortSignal;
  /** Answers false when the program stops before it could save. */
  save(work: (tx: Tx) => void): Promise<boolean>;
}

/** Everyone in the channel can read this, so it has counts only: no channel name, and not who asked. */
function publicText({ method }: ClearRow, targets: TargetRow[], ended: boolean, channel: ChannelId): string {
  if (method === 'recreate') {
    const count = `${targets.filter((t) => t.phase === 'finish').length} of ${targets.length} replaced`;
    return ended ? `Replacing channels by empty ones has ended: ${count}. Use /clears for details.` : `Replacing channels by empty ones: ${count} so far.`;
  }
  const clearing = targets.length > 1 ? `Clearing ${targets.length} channels` : targets[0]?.channelId === channel ? 'Clearing' : 'Clearing another channel';
  const sum = (part: (t: TargetRow) => number): number => targets.reduce((all, t) => all + part(t), 0);
  const deleted = sum((t) => t.deleted);
  const undeletable = sum((t) => t.undeletable);
  const counted = (count: number, one: string): string => `${count.toLocaleString('en')} ${one}${count === 1 ? '' : 's'}`;
  const messages = counted(deleted, 'message');
  const inForums = targets.filter((t) => t.kind === 'forum');
  const posts = counted(inForums.reduce((all, t) => all + t.threadsDeleted, 0), 'post');
  const items = inForums.length === 0 ? messages : deleted > 0 || inForums.length < targets.length ? `${posts} and ${messages}` : posts;
  const count = `${targets.some((t) => t.countIsMinimum) ? 'at least ' : ''}${items} deleted`;
  if (!ended) return `${clearing}: ${count} so far.`;
  const kept = undeletable > 0 ? `, ${undeletable.toLocaleString('en')} could not be deleted` : '';
  return `${clearing} has ended: ${count}${kept}. Use /clears for details.`;
}

export function createReporter({ clear, targets, place, requests, pace, log, signal, save }: ReporterParts): Reporter {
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
    if (!publicly || channel === null || targets.some((t) => t.failure?.code === 'forbidden' && t.channelId === channel)) return null;
    const message = { text: publicText(clear, targets, ended, channel) };
    let done: Result<unknown, DiscordError>;
    if (clear.progressMessageId === null) {
      const posted = requests.post(channel, message).then(async (answer) => {
        // Otherwise it was in a channel that has been replaced since, and is gone with it.
        if (answer.ok && clear.progressChannelId === channel) await saveMessage(answer.value);
        return answer;
      });
      posting = posted.then(() => undefined, () => undefined);
      done = await posted;
      // It may be there already, so posting again could leave two.
      if (!done.ok && done.error.code === 'unavailable' && done.error.mayHaveHappened && clear.progressChannelId === channel) publicly = false;
    } else {
      done = await requests.edit(channel, clear.progressMessageId, message);
    }
    if (done.ok || clear.progressChannelId !== channel) return null;
    if (!isPassing(done.error)) publicly = false;
    if (publicly) return done.error;
    log('warn', 'clear.progressNotShown', { clearId: clear.id, reason: done.error.code });
    return null;
  }

  async function showPrivately(): Promise<boolean> {
    if (privately && !(await privately.report(viewOf(clear, targets)))) privately = undefined;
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
      const clean = viewOf(clear, targets).clean === true;
      for (let failures = 1; !signal.aborted; failures += 1) {
        let problem: DiscordError | null = null;
        if (!clean) {
          if (!shown || clear.progressMessageId !== null) problem = await showPublicly(true);
        } else if (clear.progressChannelId !== null && clear.progressMessageId !== null) {
          const removed = await requests.deleteMessage(clear.progressChannelId, clear.progressMessageId, `Clear ${clear.id} is done`);
          if (!removed.ok && isPassing(removed.error)) problem = removed.error;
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

/** Nothing went and nothing was in the way. A schedule that finds its channels empty says nothing about it. */
export const ranForNothing = (targets: TargetRow[]): boolean => targets.every((t) => t.state === 'done' && t.deleted === 0 && t.threadsDeleted === 0 && t.undeletable === 0);

/** What the log keeps about a clear that has ended. The summary names no one and no channel. */
export function clearEntry(clear: ClearRow, targets: TargetRow[]): { kind: 'clear'; summary: string; details: Record<string, string | number | null> } {
  const sum = (count: (target: TargetRow) => number): number => targets.reduce((total, target) => total + count(target), 0);
  const failed = sum((t) => Number(t.state === 'failed'));
  const notCleared = sum((t) => Number(t.state === 'cancelled'));
  const undeletable = sum((t) => t.undeletable);
  const outcome = clear.status === 'cancelled' ? 'A clear was cancelled' : failed + notCleared + undeletable > 0 ? 'A clear finished with problems' : 'A clear finished';
  return {
    kind: 'clear',
    summary: targets.some((t) => t.countIsMinimum) ? `${outcome}. At least this much was deleted` : outcome,
    details: {
      method: clear.method === 'recreate' ? 'new channel' : 'in place', actor: clear.requestedBy,
      deleted: sum((t) => t.deleted), undeletable, threadsDeleted: sum((t) => t.threadsDeleted), threadsKept: sum((t) => t.threadsKept),
      replaced: sum((t) => Number(t.phase === 'finish' && t.replacementId !== null)), channels: targets.length, failed, notCleared,
      ...Object.fromEntries(targets.map((t, index) => [`channel${index + 1}`, (t.phase === 'finish' ? t.replacementId : null) ?? t.channelId])),
    },
  };
}

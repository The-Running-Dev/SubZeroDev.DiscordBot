import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Access } from '../access/index.ts';
import { type ChannelId, timeOf } from '../core/index.ts';
import { type ChannelSnapshot, type DiscordError, isPassing } from '../discord/index.ts';
import type { StoredFailure, Tx } from '../store/index.ts';
import type { Ending, Work } from './engine.ts';
import { type ClearingParts, hasBegun } from './index.ts';
import { waitAfter } from './progress.ts';

const unknownChannel = 10003;
const tooManyChannels = 30013;
const requiredForCommunity = 50074;

interface Shared {
  /** Waits while the database cannot be written. Answers null when `signal` aborts first. */
  save(work: (tx: Tx) => void, signal: AbortSignal): Promise<unknown>;
  /** One attempt. Answers null when nothing can be saved now. */
  saveNow(work: (tx: Tx) => void): unknown;
  /** `late` is null when the hour no longer counts. */
  problemBefore(work: Work, late: AbortSignal | null): Promise<Ending | 'stopped' | null>;
}

const failed = (failure: StoredFailure): Ending => ({ state: 'failed', failure });
/** Any other "not found" is no proof that the channel is gone. */
const isGone = (error: DiscordError): boolean => error.code === 'notFound' && error.discordCode === unknownChannel;
function refusalOf(error: DiscordError): StoredFailure {
  if (error.code === 'forbidden') return { code: 'forbidden', capability: 'recreateChannel' };
  const discordCode = 'discordCode' in error ? error.discordCode : 0;
  if (discordCode === tooManyChannels) return { code: 'channelLimit' };
  return discordCode === requiredForCommunity ? { code: 'protectedChannel' } : { code: 'rejected', discordCode };
}

/** Whether a channel like the first is still like the second. A new name is only taken over, and the place shifts when other channels move. */
function isAlike(a: ChannelSnapshot, b: ChannelSnapshot): boolean {
  const compared = ({ name: _, position: __, overwrites, ...rest }: ChannelSnapshot) => ({ ...rest, overwrites: overwrites.toSorted((x, y) => x.id.localeCompare(y.id)) });
  return isDeepStrictEqual(compared(a), compared(b));
}

/**
 * Replaces a channel by an empty one that is like it. The old channel is deleted only while the new one is known to exist, and every step is saved
 * before the next, so that a stop at any moment leaves the server with one of the two.
 */
export function createRecreating({ log, pace, channelReplaced }: ClearingParts, access: Access, { save, saveNow, problemBefore }: Shared) {
  /** Asks until Discord gives an answer; null when `until` aborts first. Only for requests that may be repeated. */
  async function ask<T>({ clear, target }: Work, request: () => Promise<{ ok: true; value: T } | { ok: false; error: DiscordError }>, until: AbortSignal) {
    for (let failures = 1; !until.aborted; failures += 1) {
      const answer = await request();
      if (answer.ok || !isPassing(answer.error)) return answer;
      log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
      await waitAfter(failures, pace, until);
    }
    return null;
  }

  async function exists(work: Work, channel: ChannelId, until: AbortSignal): Promise<boolean | null> {
    const found = await ask(work, () => work.requests.snapshotChannel(channel), until);
    return found && (found.ok || !isGone(found.error));
  }

  /** The new channel is looked for before it is made, because an earlier attempt may have made it. Answers null when `until` aborts first. */
  async function makeNew(work: Work, until: AbortSignal): Promise<Ending | 'made' | null> {
    const { clear, target, requests, reason, saved } = work;
    if (target.snapshot === null || target.temporaryTag === null || target.createAfter === null) {
      const like = await ask(work, () => requests.snapshotChannel(target.channelId), until);
      if (!like) return null;
      if (!like.ok) return failed(refusalOf(like.error));
      target.snapshot = like.value;
      target.temporaryTag = randomBytes(8).toString('hex');
      // By Discord's clock, like the channel's ID.
      target.createAfter = timeOf(clear.cutoffId);
      if (!(await saved(until))) return null;
    }
    const { snapshot, temporaryTag, createAfter } = target;
    let known: ChannelId | undefined;
    for (let failures = 1; target.replacementId === null; failures += 1) {
      const found = await ask(work, () => requests.findChannelsByTag(temporaryTag, createAfter), until);
      if (!found || until.aborted) return null;
      if (!found.ok) return failed(refusalOf(found.error));
      if (found.value.length > 1) return failed({ code: 'severalReplacements', channelIds: found.value });
      const there = found.value[0] ?? known;
      const made = there === undefined ? await requests.createChannel(snapshot, `clearing-${temporaryTag}`, reason, until) : { ok: true as const, value: there };
      if (made.ok && there === undefined && failures > 1) {
        // An earlier attempt without an answer can have made one too by now, so look once more.
        known = made.value;
      } else if (made.ok) {
        target.replacementId = made.value;
        if (!(await saved(until))) return null;
      } else if (isPassing(made.error)) {
        log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
        await waitAfter(failures, pace, until);
      } else {
        return failed(refusalOf(made.error));
      }
    }
    return 'made';
  }

  /** Once the deleting has begun, only the end of the program or a refusal stops it: not a cancel, and not the hour. */
  async function deleteOld(work: Work, late: AbortSignal, signal: AbortSignal): Promise<Ending | 'stopped' | 'deleted' | 'changed'> {
    const { clear, target, requests, reason } = work;
    for (let failures = 0; ;) {
      const begun = hasBegun(target);
      const halt = begun ? signal : work.halt;
      const until = begun ? signal : AbortSignal.any([halt, late]);
      if (target.replacementId === null) return failed({ code: 'replacementGone' });
      if (begun && await exists(work, target.channelId, until) === false) return 'deleted';
      const problem = await problemBefore({ ...work, halt }, begun ? null : late);
      if (problem) return problem;
      const spareId = target.replacementId;
      const held: { ending: Ending | 'deleted' | 'changed' | null; unsaved: boolean } = { ending: null, unsaved: false };
      // The last look, made when the deletion is next in line: the check above can wait for long, and so can the deletion's
      // turn. The old channel first and the new one last, so that nothing waits between the answer about the new one and
      // the deletion.
      const done = await requests.deleteChannel(target.channelId, reason, async (read) => {
        const old = await read(target.channelId);
        const spare = await read(spareId);
        if (!spare.ok && isGone(spare.error)) held.ending = failed({ code: 'replacementGone' });
        else if (!old.ok && isGone(old.error)) held.ending = 'deleted';
        if (held.ending || until.aborted) return false;
        const seen = (spare.ok || !isPassing(spare.error)) && (old.ok || !isPassing(old.error));
        // After a deletion without an answer the new channel stays, because the old one can still go.
        if (!begun && old.ok && target.snapshot) {
          if (!isAlike(old.value, target.snapshot)) held.ending = 'changed';
          else target.snapshot = { ...target.snapshot, name: old.value.name };
          if (held.ending) return false;
        }
        const possible = access.checkBot(clear.guildId, 'recreateChannel', target.channelId);
        if (!possible.ok && possible.error.code === 'botMissing') held.ending = failed({ code: 'forbidden', capability: 'recreateChannel' });
        if (held.ending || !seen || !possible.ok) return false;
        target.phase = 'deleteOld';
        // Not saved later than it was decided: the checks are made again after a wait.
        if (!begun && !saveNow((tx) => tx.clears.saveTarget(target))) {
          target.phase = 'create';
          held.unsaved = true;
          return false;
        }
        return true;
      });
      if (held.ending) return held.ending;
      if (held.unsaved) {
        await wait(pace.saving, undefined, { signal: until }).catch(() => undefined);
        continue;
      }
      if (done.ok || isGone(done.error)) return 'deleted';
      if (!isPassing(done.error)) return failed(refusalOf(done.error));
      if (!begun && until.aborted) continue;
      failures += 1;
      log('warn', 'clear.waiting', { clearId: clear.id, channelId: target.channelId, failures });
      await waitAfter(failures, pace, hasBegun(target) ? signal : until);
    }
  }

  /** Leaves the server as it was. If the old channel is gone after all, the new one takes its place instead. */
  async function undo<E extends Ending | 'changed'>(work: Work, after: E, signal: AbortSignal): Promise<Ending | E | 'stopped'> {
    let ending: Ending | E = after;
    const { target, requests, reason } = work;
    const { temporaryTag, createAfter } = target;
    if (temporaryTag === null || createAfter === null) return ending;
    if (target.replacementId === null) {
      const found = await ask(work, () => requests.findChannelsByTag(temporaryTag, createAfter), signal);
      if (!found) return 'stopped';
      if (!found.ok) return ending;
      if (found.value.length > 1) return failed({ code: 'severalReplacements', channelIds: found.value });
      target.replacementId = found.value[0] ?? null;
    }
    for (let failures = 1; target.replacementId !== null; failures += 1) {
      const old = await exists(work, target.channelId, signal);
      if (old === null) return 'stopped';
      if (!old) return finish(work, signal);
      const removed = await requests.deleteChannel(target.replacementId, reason);
      if (removed.ok || isGone(removed.error)) break;
      if (!isPassing(removed.error)) {
        ending = failed({ code: 'spareChannelLeft', channelId: target.replacementId });
        break;
      }
      await waitAfter(failures, pace, signal);
    }
    target.phase = 'create';
    target.replacementId = null;
    return ending;
  }

  async function finish(work: Work, signal: AbortSignal): Promise<Ending | 'stopped'> {
    const { clear, target, requests, reason } = work;
    const { snapshot, replacementId } = target;
    if (snapshot === null || replacementId === null) throw new Error('a replaced channel has no replacement');
    if (target.phase !== 'finish') {
      target.phase = 'finish';
      // The progress message went with the old channel.
      if (clear.progressChannelId === target.channelId) {
        clear.progressChannelId = replacementId;
        clear.progressMessageId = null;
      }
      const recorded = await save((tx) => {
        tx.clears.saveTarget(target);
        if (clear.progressChannelId === replacementId) tx.clears.setProgress(clear.id, replacementId, clear.progressMessageId);
        channelReplaced(tx, clear.guildId, target.channelId, replacementId);
      }, signal);
      if (!recorded) return 'stopped';
      log('info', 'clear.channelReplaced', { clearId: clear.id, guildId: clear.guildId, from: target.channelId, to: replacementId });
    }
    const named = await ask(work, () => requests.renameAndPlace(replacementId, snapshot.name, snapshot.position, reason), signal);
    if (!named) return 'stopped';
    if (named.ok) return { state: 'done', failure: null };
    log('warn', 'clear.notRenamed', { clearId: clear.id, channelId: replacementId, code: named.error.code });
    return failed(isGone(named.error) ? { code: 'replacementGone' } : { code: 'temporaryNameLeft', channelId: replacementId });
  }

  /** Answers 'stopped' only when the program stops; the next start then goes on from the last step saved. */
  return async (work: Work, late: AbortSignal, signal: AbortSignal): Promise<Ending | 'stopped'> => {
    const { target, halt } = work;
    const cancelled: Ending = { state: 'cancelled', failure: null };
    const until = AbortSignal.any([halt, late]);
    for (let rounds = 1; ; rounds += 1) {
      if (target.phase === 'create') {
        const made = await makeNew(work, until);
        if (made === null) return signal.aborted ? 'stopped' : undo(work, halt.aborted ? cancelled : { state: 'cancelled', failure: { code: 'expired' } }, signal);
        if (made !== 'made') return undo(work, made, signal);
      }
      if (target.phase === 'finish') return finish(work, signal);
      const deleted = await deleteOld(work, late, signal);
      if (deleted === 'deleted') return finish(work, signal);
      if (signal.aborted) return 'stopped';
      const undone = await undo(work, deleted === 'stopped' ? cancelled : deleted, signal);
      if (undone !== 'changed') return undone;
      // Someone changed the old channel, so the new one is made again, like the old one is now.
      log('info', 'clear.channelChanged', { clearId: work.clear.id, channelId: target.channelId, rounds });
      Object.assign(target, { snapshot: null, temporaryTag: null, createAfter: null });
      if (!(await work.saved(signal))) return 'stopped';
      await waitAfter(rounds, pace, until);
    }
  };
}

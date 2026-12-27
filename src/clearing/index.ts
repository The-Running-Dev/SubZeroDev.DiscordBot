import { setTimeout as wait } from 'node:timers/promises';
import type { Access, AccessError } from '../access/index.ts';
import {
  type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, snowflakeAt, type UserId,
} from '../core/index.ts';
import type { DiscordClient } from '../discord/index.ts';
import { type ClearRow, type ClearStatus, isNotWritable, type Store, type StoredFailure, type StoredFilter, type TargetRow, type TargetState, type Tx } from '../store/index.ts';
import { createEngine } from './engine.ts';
import { countPosts, countRoughly, isWipe, pageSize, problemIn, type RoughCount } from './filter.ts';

export { isWipe, type RoughCount } from './filter.ts';

/** The most channels in one clear. */
export const mostChannels = 100;
/** The most clears of one server that have not ended. */
export const mostUnfinished = 10;

export type ClearingError = { module: 'clearing' } & (
  | { code: 'unsupportedChannel' }
  /** Several channels were named, or a category, and none of them can be cleared. */
  | { code: 'nothingToClear' }
  /** `limit` is `mostChannels` or `mostUnfinished`. */
  | { code: 'tooMany'; limit: number }
  | { code: 'invalidFilter'; field: keyof ClearFilter }
  | { code: 'channelBusy'; channelId: ChannelId; clearId: EntityId }
  /** Used already, too old, or made before the bot restarted. */
  | { code: 'previewExpired' }
  | { code: 'notFound' }
  | { code: 'tooLateToCancel' }
  /** Saving failed, and nothing was done. */
  | { code: 'notWritable' });

export type ClearFilter = StoredFilter;
export type ClearFailure = StoredFailure;
export type Confirmation = 'confirmed' | 'skipped';
/** A category stands for the channels in it at the time of the preview. */
export interface ClearRequest { targets: ChannelId[]; method: 'inPlace'; filter: ClearFilter }
export interface ClearPreview {
  id: EntityId; expiresAt: Millis; method: 'inPlace'; filter: ClearFilter;
  channels: {
    id: ChannelId; name: string; kind: 'text' | 'announcement' | 'forum' | 'voice';
    /** Threads will not be touched, because the clear is no wipe or the person may not delete them. */
    threadsKept: boolean;
    /** In posts for a forum, otherwise in messages. Only to inform: what gets deleted never depends on it. Null when it was not asked for or nothing could be read in time. */
    count: RoughCount | null;
  }[];
  /** Named, but not going to be cleared. The name is empty where the person lacks a right, because they may not even see that channel. */
  excluded: { id: ChannelId; name: string; reason: AccessError | ClearingError }[];
}
export interface ClearView {
  id: EntityId; status: ClearStatus; clean: boolean | null; method: ClearRow['method']; filter: ClearFilter;
  requestedBy: UserId | null; source: ClearRow['source']; confirmation: Confirmation | null; createdAt: Millis; finishedAt: Millis | null;
  targets: {
    channelId: ChannelId; name: string; kind: TargetRow['kind']; state: TargetState; deleted: number; countIsMinimum: boolean; undeletable: number;
    /** When threads are not included, both counts stay 0. */
    includeThreads: boolean; threadsDeleted: number; threadsKept: number; failure: ClearFailure | null;
  }[];
}
/** `report` answers false once Discord stops allowing edits. */
export interface ProgressPlace { channelId: ChannelId; report(view: ClearView): Promise<boolean> }

export interface Clearing {
  preview(actor: Actor, request: ClearRequest, withCount: boolean): Promise<Result<ClearPreview, AccessError | ClearingError>>;
  /** Messages posted after the moment of this call are never deleted. */
  start(actor: Actor, previewId: EntityId, confirmation: Confirmation, progress?: ProgressPlace): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** A clear can be seen or cancelled by someone who could start it now, or who has Manage Server. For others it is `notFound`. */
  get(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** At most one more delete request is sent. A view that is cancelled without `finishedAt` is still waiting for that one. */
  cancel(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** Unfinished clears first, then the newest. A page can hold fewer than `limit`: what the person may not see is left out. */
  list(actor: Actor, page: PageRequest): Promise<Result<Page<ClearView>, AccessError | ClearingError>>;
  /** Does the deleting: takes up unfinished clears again, and returns after `signal` aborts. */
  run(signal: AbortSignal): Promise<void>;
}

export interface ClearingParts { discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime'>; access: Access; store: Store; log: Log; pace: Pace }

/** Waiting times in milliseconds. Tests use shorter ones. */
export interface Pace {
  /** Between tries to save while the database cannot be written. */
  saving: number;
  /** After Discord gave no answer: the first wait, doubled after each failure in a row up to the longest. */
  firstRetry: number;
  longestRetry: number;
  privateProgress: number;
  publicProgress: number;
  /** How long a page is trusted to show what is pinned. */
  pinsTrusted: number;
  /** How long `cancel` waits for the request on its way. */
  cancelling: number;
  /** How long a preview waits for all its counts together. */
  counting: number;
  /** After confirming, a channel that was not started for this long is left alone. */
  starting: number;
}
export const usualPace: Pace = { saving: 60_000, firstRetry: 1_000, longestRetry: 60_000, privateProgress: 5_000, publicProgress: 30_000, pinsTrusted: 5_000, cancelling: 5_000, counting: 5_000, starting: 3_600_000 };

const previewLifetime = 15 * 60_000;
/** Channels counted at the same time, so that one preview does not use up all requests the bot may send. */
const countedAtOnce = 5;

/** Not ended yet. */
export const isLeft = (target: TargetRow): boolean => target.state === 'pending' || target.state === 'running';

export function viewOf(clear: ClearRow, targets: TargetRow[]): ClearView {
  const ended = clear.finishedAt !== null;
  const cancelling = !ended && clear.cancelRequestedAt !== null;
  return {
    id: clear.id, status: cancelling ? 'cancelled' : clear.status, clean: ended ? targets.every((t) => t.state === 'done' && t.undeletable === 0) : null,
    method: clear.method, filter: clear.filter, requestedBy: clear.requestedBy, source: clear.source, confirmation: clear.confirmation,
    createdAt: clear.createdAt, finishedAt: clear.finishedAt,
    targets: targets.map((t) => ({
      channelId: t.channelId, name: t.channelName, kind: t.kind, includeThreads: t.includeThreads, threadsDeleted: t.threadsDeleted, threadsKept: t.threadsKept, state: cancelling && isLeft(t) ? 'cancelled' : t.state, deleted: t.deleted, countIsMinimum: t.countIsMinimum,
      undeletable: t.undeletable, failure: t.failure,
    })),
  };
}

type Clearable = Omit<ClearPreview['channels'][number], 'count'>;

export function createClearing(parts: ClearingParts): Clearing {
  const { discord, access, store, log, pace } = parts;
  const engine = createEngine(parts);
  const previews = new Map<EntityId, { preview: ClearPreview; guildId: GuildId; userId: UserId }>();

  function saving<T>(work: (tx: Tx) => T): Result<T, ClearingError> {
    try {
      return ok(store.transaction(work));
    } catch (problem) {
      if (!isNotWritable(problem)) throw problem;
      return fail({ module: 'clearing', code: 'notWritable' });
    }
  }

  async function mayManage(actor: Actor, channels: ChannelId[]): Promise<Result<boolean, AccessError>> {
    const caps = [['manageSettings', [undefined]], ['clearInPlace', channels]] as const;
    for (const [cap, places] of caps) {
      const checked = await Promise.all(places.map((place) => access.check(actor, cap, place)));
      const unknown = checked.find((c) => !c.ok && c.error.code !== 'actorMissing');
      if (unknown && !unknown.ok) return unknown;
      if (checked.length > 0 && checked.every((c) => c.ok)) return ok(true);
    }
    return ok(false);
  }

  async function find(actor: Actor, id: EntityId): Promise<Result<{ clear: ClearRow; targets: TargetRow[] }, AccessError | ClearingError>> {
    const notFound = fail({ module: 'clearing', code: 'notFound' } as const);
    const read = saving((tx) => tx.clears.get(id));
    if (!read.ok) return read;
    if (read.value === null || read.value.clear.guildId !== actor.guildId) return notFound;
    const allowed = await mayManage(actor, read.value.targets.map((t) => t.channelId));
    if (!allowed.ok) return allowed;
    // Read again, because the count moved on during the check.
    const now = saving((tx) => tx.clears.get(id));
    if (!now.ok) return now;
    return allowed.value && now.value !== null ? ok(now.value) : notFound;
  }

  /** Asks again each time, because rights and channels change between a preview and its confirmation. */
  async function clearable(actor: Actor, channelId: ChannelId, withThreads: boolean): Promise<Result<Clearable, AccessError | ClearingError>> {
    const known = discord.guild(actor.guildId);
    if (known?.available && !known.channels.has(channelId)) return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const allowed = await access.check(actor, 'clearInPlace', channelId);
    if (!allowed.ok) return allowed;
    const channel = discord.guild(actor.guildId)?.channels.get(channelId);
    if (channel?.kind !== 'text' && channel?.kind !== 'announcement' && channel?.kind !== 'forum' && channel?.kind !== 'voice') return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const possible = access.checkBot(actor.guildId, 'clearInPlace', channelId);
    if (!possible.ok) return possible;
    let threadsKept = false;
    if (channel.kind === 'text' || channel.kind === 'announcement') {
      const threads = withThreads ? await access.check(actor, 'deleteThreads', channelId) : null;
      if (threads && !threads.ok && threads.error.code !== 'actorMissing') return threads;
      threadsKept = !threads?.ok;
      const deletable = threadsKept ? null : access.checkBot(actor.guildId, 'deleteThreads', channelId);
      if (deletable && !deletable.ok) return deletable;
    }
    const busy = saving((tx) => tx.clears.holding(channelId));
    if (!busy.ok) return busy;
    if (busy.value !== null) return fail({ module: 'clearing', code: 'channelBusy', channelId, clearId: busy.value });
    return ok({ id: channelId, name: channel.name, kind: channel.kind, threadsKept });
  }

  /** Puts the channels of a category in its place, in the order Discord shows them. */
  function expand(guildId: GuildId, targets: ChannelId[]): ChannelId[] {
    const channels = discord.guild(guildId)?.channels;
    return [...new Set(targets.flatMap((id) => (channels?.get(id)?.kind !== 'category' ? id : [...channels.values()]
      .filter((c) => c.parentId === id)
      .sort((a, b) => Number(a.kind === 'voice') - Number(b.kind === 'voice') || a.position - b.position)
      .map((c) => c.id))))];
  }

  const fullServer = (tx: Tx, guild: GuildId): boolean => tx.clears.list(guild, false, null, mostUnfinished).length >= mostUnfinished;
  const tooMany = (limit: number) => fail({ module: 'clearing', code: 'tooMany', limit } as const);
  /** These say nothing about the channel, so leaving it out would be wrong. */
  const isAboutAll = (error: AccessError | ClearingError): boolean => error.code === 'cannotCheck' || error.code === 'notInServer' || error.code === 'notWritable';

  async function countAll(guild: GuildId, channels: Clearable[], filter: ClearFilter): Promise<Map<ChannelId, RoughCount | null>> {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), pace.counting);
    const requests = discord.requests(guild, 'background', 'clearing');
    const counts = new Map<ChannelId, RoughCount | null>();
    const left = channels.values();
    const countNext = async (): Promise<void> => {
      for (const { id, kind } of left) {
        if (late.signal.aborted) return;
        counts.set(id, kind === 'forum'
          ? await countPosts(requests, id, filter, late.signal)
          : await countRoughly((before) => requests.listMessages(id, before, pageSize), filter, snowflakeAt(discord.serverTime()), late.signal));
      }
    };
    try {
      await Promise.all(Array.from({ length: countedAtOnce }, countNext));
      return counts;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async preview(actor, request, withCount) {
      const field = problemIn(request.filter);
      if (field !== null) return fail({ module: 'clearing', code: 'invalidFilter', field });
      const ids = expand(actor.guildId, request.targets);
      if (ids.length > mostChannels) return tooMany(mostChannels);
      const full = saving((tx) => fullServer(tx, actor.guildId));
      if (!full.ok) return full;
      if (full.value) return tooMany(mostUnfinished);
      const channels: Clearable[] = [];
      const excluded: ClearPreview['excluded'] = [];
      const checked = await Promise.all(ids.map(async (id) => ({ id, found: await clearable(actor, id, isWipe(request.filter)) })));
      for (const { id, found } of checked) {
        if (found.ok) channels.push(found.value);
        // One channel that was named itself gets its own answer.
        else if (isAboutAll(found.error) || (ids.length === 1 && ids[0] === request.targets[0])) return found;
        else excluded.push({ id, name: found.error.code === 'actorMissing' ? '' : (discord.guild(actor.guildId)?.channels.get(id)?.name ?? ''), reason: found.error });
      }
      if (channels.length === 0) return fail({ module: 'clearing', code: 'nothingToClear' });
      const counts = withCount ? await countAll(actor.guildId, channels, request.filter) : null;
      if (!store.writable()) return fail({ module: 'clearing', code: 'notWritable' });
      const now = discord.serverTime();
      for (const [id, made] of previews) if (made.preview.expiresAt <= now) previews.delete(id);
      const preview: ClearPreview = {
        id: newEntityId(now), expiresAt: (now + previewLifetime) as Millis, method: request.method, filter: request.filter, excluded,
        channels: channels.map((c) => ({ ...c, count: counts?.get(c.id) ?? null })),
      };
      previews.set(preview.id, { preview, guildId: actor.guildId, userId: actor.userId });
      return ok(preview);
    },

    async start(actor, previewId, confirmation, progress) {
      // Nothing may wait before these lines: they fix the moment of confirming and use the preview up.
      const now = discord.serverTime();
      const made = previews.get(previewId);
      if (made && (made.guildId !== actor.guildId || made.userId !== actor.userId)) return fail({ module: 'clearing', code: 'notFound' });
      previews.delete(previewId);
      if (!made || made.preview.expiresAt <= now) return fail({ module: 'clearing', code: 'previewExpired' });

      // Threads that the preview promised to leave alone stay, even if the person may delete them by now.
      const checked = await Promise.all(made.preview.channels.map((c) => clearable(actor, c.id, !c.threadsKept)));
      const refusals = checked.flatMap((c) => (c.ok ? [] : [c]));
      const refusal = refusals.find((r) => isAboutAll(r.error)) ?? (checked.length === 1 ? refusals[0] : undefined);
      if (refusal) return refusal;
      if (refusals.length === checked.length) return fail({ module: 'clearing', code: 'nothingToClear' });
      // A message posted in a thread would be newer than the clear, and so keep a thread that is meant to go.
      const progressChannelId = progress && discord.guild(actor.guildId)?.channels.has(progress.channelId) ? progress.channelId : null;
      const clear: ClearRow = {
        id: newEntityId(now), guildId: actor.guildId, requestedBy: actor.userId, source: actor.via, method: made.preview.method,
        filter: made.preview.filter, cutoffId: snowflakeAt(now), confirmation, status: 'queued', createdAt: now, cancelRequestedAt: null,
        finishedAt: null, progressChannelId, progressMessageId: null,
      };
      const inserted = saving((tx): Result<TargetRow[], ClearingError> => {
        if (fullServer(tx, clear.guildId)) return tooMany(mostUnfinished);
        const rows: TargetRow[] = [];
        let busy: Result<never, ClearingError> | null = null;
        for (const channel of checked) {
          if (!channel.ok) continue;
          const { id, name, kind, threadsKept } = channel.value;
          // Another clear can have taken it while the other channels were being checked.
          const clearId = tx.clears.holding(id);
          if (clearId !== null) {
            busy = fail({ module: 'clearing', code: 'channelBusy', channelId: id, clearId });
            continue;
          }
          const includeThreads = kind !== 'voice' && !threadsKept;
          rows.push({
            clearId: clear.id, position: rows.length, channelId: id, channelName: name, kind, state: 'pending',
            phase: clear.filter.lastN !== undefined ? 'floor' : includeThreads ? 'threads' : 'messages', includeThreads, floorId: null, cursorId: null, threadId: null, threadReopened: false, deleted: 0, threadsDeleted: 0, threadsKept: 0, undeletable: 0, countIsMinimum: false, failure: null,
          });
        }
        if (rows.length === 0 && busy) return busy;
        // It is missing if the database could not be written when the bot joined.
        tx.guilds.ensure(clear.guildId, now);
        tx.clears.insert(clear, rows);
        return ok(rows);
      });
      if (!inserted.ok) return inserted;
      if (!inserted.value.ok) return inserted.value;
      const rows = inserted.value.value;
      log('info', 'clear.started', { clearId: clear.id, guildId: clear.guildId, channels: rows.length, dropped: checked.length - rows.length, confirmation });
      engine.add(clear.id, progress);
      return ok(viewOf(clear, rows));
    },

    async get(actor, id) {
      const found = await find(actor, id);
      return found.ok ? ok(viewOf(found.value.clear, found.value.targets)) : found;
    },

    async cancel(actor, id) {
      const found = await find(actor, id);
      if (!found.ok) return found;
      const { clear, targets } = found.value;
      if (clear.finishedAt !== null) return fail({ module: 'clearing', code: 'tooLateToCancel' });
      clear.cancelRequestedAt ??= discord.serverTime();
      const at = clear.cancelRequestedAt;
      // If this cannot be saved the clear still stops now, and ends as cancelled once saving works.
      saving((tx) => tx.clears.requestCancel(id, at));
      log('info', 'clear.cancelRequested', { clearId: id, guildId: clear.guildId });
      await Promise.race([engine.cancel(id), wait(pace.cancelling, undefined, { ref: false })]);
      const now = saving((tx) => tx.clears.get(id));
      return ok(now.ok && now.value ? viewOf(now.value.clear, now.value.targets) : viewOf(clear, targets));
    },

    async list(actor, { after, limit = 50 }) {
      const size = Math.min(Math.max(Math.trunc(limit), 1), 100);
      const cursor = after === undefined ? null : /^(unfinished|ended):([0-9a-z]+)$/.exec(after);
      if (after !== undefined && cursor === null) return ok({ items: [], next: null });
      const read = saving((tx) => {
        const before = (cursor?.[2] ?? null) as EntityId | null;
        const ids = cursor?.[1] === 'ended' ? [] : tx.clears.list(actor.guildId, false, before, size + 1);
        if (ids.length <= size) ids.push(...tx.clears.list(actor.guildId, true, cursor?.[1] === 'ended' ? before : null, size + 1 - ids.length));
        return { more: ids.length > size, rows: ids.slice(0, size).flatMap((id) => tx.clears.get(id) ?? []) };
      });
      if (!read.ok) return read;
      const allowed = new Map<string, boolean>();
      const items: ClearView[] = [];
      for (const { clear, targets } of read.value.rows) {
        const channels = targets.map((t) => t.channelId);
        const key = channels.join();
        if (!allowed.has(key)) {
          const checked = await mayManage(actor, channels);
          if (!checked.ok) return checked;
          allowed.set(key, checked.value);
        }
        if (allowed.get(key)) items.push(viewOf(clear, targets));
      }
      const last = read.value.rows.at(-1)?.clear;
      return ok({ items, next: read.value.more && last ? `${last.finishedAt === null ? 'unfinished' : 'ended'}:${last.id}` : null });
    },

    run: (signal) => engine.run(signal),
  };
}

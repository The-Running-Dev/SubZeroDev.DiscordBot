import { setTimeout as wait } from 'node:timers/promises';
import type { Access, AccessError } from '../access/index.ts';
import { inFlight,
  type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, type Snowflake, snowflakeAt, type UserId,
} from '../core/index.ts';
import { channelsOf, type DiscordClient } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Settings } from '../settings/index.ts';
import { type ClearRow, type ClearStatus, isNotWritable, type Store, type StoredFailure, type StoredFilter, type TargetRow, type TargetState, type Tx } from '../store/index.ts';
import { type ClearingHealth, createEngine } from './engine.ts';
import { clearEntry } from './progress.ts';
import { countPosts, countRoughly, hasManyOld, isWipe, pageSize, problemIn, type RoughCount } from './filter.ts';

export { isWipe, type RoughCount } from './filter.ts';
export type { ClearingHealth } from './engine.ts';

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
  /** Replacing a channel removes everything in it, so nothing can be kept. */
  | { code: 'recreateWithFilter' }
  /** The channel has a permission rule that the bot may not give to a new channel. */
  | { code: 'cannotCopyPermissions'; needsAdministrator: boolean }
  /** A Community server needs this channel, so it cannot be deleted. */
  | { code: 'protectedChannel' }
  /** Used already, too old, or made before the bot restarted. */
  | { code: 'previewExpired' }
  | { code: 'notFound' }
  | { code: 'tooLateToCancel' }
  /** Saving failed, and nothing was done. */
  | { code: 'notWritable' }
  /** Clearing is turned off in this server. */
  | { code: 'featureOff' });

export type ClearFilter = StoredFilter;
export type ClearFailure = StoredFailure;
export type Confirmation = 'confirmed' | 'skipped';
/** `recreate` makes a new channel like the old one and deletes the old one. */
export type Method = ClearRow['method'];
export type ClearWarning =
  | 'newChannelId' | 'webhooksAndInvites' | 'pinsLost' | 'recreateIsFaster'
  /** Followers of an announcement channel may be lost. */
  | 'followers'
  /** The server uses one of the channels for these. */
  | 'systemChannel' | 'idleChannel' | 'onboarding' | 'onboardingUnknown';
/** A category stands for the channels in it at the time of the preview. */
export interface ClearRequest { targets: ChannelId[]; method: Method; filter: ClearFilter }
export interface ClearPreview {
  id: EntityId; expiresAt: Millis; method: Method; filter: ClearFilter;
  channels: {
    id: ChannelId; name: string; kind: 'text' | 'announcement' | 'forum' | 'voice';
    /** Threads will not be touched, because the clear is no wipe or the person may not delete them. */
    threadsKept: boolean;
    /** In posts for a forum, otherwise in messages. Only to inform: what gets deleted never depends on it. Null when it was not asked for or nothing could be read in time. */
    count: RoughCount | null;
    /** At least 100 messages are too old to be deleted many at a time. Only asked for together with `count`. */
    manyOldMessages: boolean;
    /** How many of the bot's messages where members choose roles are in the channel. */
    selfRoleMessages: number;
  }[];
  /** Named, but not going to be cleared. The name is empty where the person lacks a right, because they may not even see that channel. */
  excluded: { id: ChannelId; name: string; reason: AccessError | ClearingError }[];
  warnings: ClearWarning[];
}
export interface ClearView {
  id: EntityId; status: ClearStatus; clean: boolean | null; method: Method; filter: ClearFilter;
  requestedBy: UserId | null; source: ClearRow['source']; confirmation: Confirmation | null; createdAt: Millis; finishedAt: Millis | null;
  targets: {
    channelId: ChannelId; name: string; kind: TargetRow['kind']; state: TargetState; deleted: number; countIsMinimum: boolean; undeletable: number;
    /** When threads are not included, both counts stay 0. */
    includeThreads: boolean; threadsDeleted: number; threadsKept: number; failure: ClearFailure | null;
    /** The channel that took the place of this one. Null while this one is still there. */
    replacementId: ChannelId | null;
  }[];
}
/** `report` answers false once Discord stops allowing edits. */
export interface ProgressPlace { channelId: ChannelId; report(view: ClearView): Promise<boolean> }

export interface Clearing {
  health(now: Millis): ClearingHealth;
  preview(actor: Actor, request: ClearRequest, withCount: boolean): Promise<Result<ClearPreview, AccessError | ClearingError>>;
  /** Messages posted after the moment of this call are never deleted. */
  start(actor: Actor, previewId: EntityId, confirmation: Confirmation, progress?: ProgressPlace): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** A clear can be seen or cancelled by someone who could start it now, or who has Manage Server. For others it is `notFound`. */
  get(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  /**
   * A schedule's clear, made as part of the same change to the database. It has no requester and no hour limit, and it asks nobody's rights.
   * Channels that another clear holds, or that are gone, are left out. Null when none is left, the server has its ten unfinished clears, or clearing is off.
   */
  startScheduled(tx: Tx, guild: GuildId, schedule: EntityId, channels: ChannelId[], filter: ClearFilter): EntityId | null;
  /** At most one more delete request is sent. A view that is cancelled without `finishedAt` is still waiting for that one. */
  cancel(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** Unfinished clears first, then the newest. A page can hold fewer than `limit`: what the person may not see is left out. */
  list(actor: Actor, page: PageRequest): Promise<Result<Page<ClearView>, AccessError | ClearingError>>;
  /**
   * Cancels every clear of a server, as part of the same change to the database, and stops asking Discord for them at once.
   * After `botRemoved` they have ended. After `featureOff` they end on their own and are reported, and a channel whose old self is being deleted is still finished.
   * If the change cannot be saved, the caller has to try again.
   */
  cancelAll(tx: Tx, guild: GuildId, why: 'botRemoved' | 'featureOff'): void;
  /** Takes a person's ID off the server's clears, or off every server's. Unfinished ones lose it when they end. */
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
  /** What is under way that would save something about this person; null for nothing. */
  settling(user: UserId): Promise<unknown> | null;
  /** Removes clears that ended over 90 days ago. */
  prune(now: Millis): void;
  /** Does the deleting: takes up unfinished clears again, and returns after `signal` aborts. */
  run(signal: AbortSignal): Promise<void>;
}

/** Moves everything that refers to a channel to the one that replaced it, as part of the same change to the database. */
export type ChannelReplaced = (tx: Tx, guild: GuildId, from: ChannelId, to: ChannelId) => void;
/** How many messages where members choose roles are posted in a channel. */
export type CountSelfRoles = (guild: GuildId, channel: ChannelId) => number;
export interface ClearingParts {
  discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime'>; access: Access; settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log; pace: Pace; channelReplaced: ChannelReplaced; countSelfRoles: CountSelfRoles;
}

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
/** How long an ended clear is kept. */
const keptFor = 90 * 86_400_000;
/** Channels counted at the same time, so that one preview does not use up all requests the bot may send. */
const countedAtOnce = 5;

/** Not ended yet. */
export const isLeft = (target: TargetRow): boolean => target.state === 'pending' || target.state === 'running';

/** The old channel is being deleted or is gone, so it is too late to leave everything as it was. */
export const hasBegun = (target: TargetRow): boolean => target.phase === 'deleteOld' || target.phase === 'finish';
const isReplaced = (target: TargetRow): boolean => target.phase === 'finish';

/** A channel of a clear, before anything has been done to it. */
function targetOf(clear: ClearRow, position: number, channelId: ChannelId, channelName: string, kind: TargetRow['kind'], includeThreads: boolean): TargetRow {
  return {
    clearId: clear.id, position, channelId, channelName, kind, state: 'pending',
    phase: clear.method === 'recreate' ? 'create' : clear.filter.lastN !== undefined ? 'floor' : includeThreads ? 'threads' : 'messages',
    includeThreads, floorId: null, cursorId: null, threadId: null, threadReopened: false, deleted: 0, threadsDeleted: 0, threadsKept: 0, undeletable: 0,
    countIsMinimum: false, failure: null, snapshot: null, temporaryTag: null, createAfter: null, replacementId: null,
  };
}

export function viewOf(clear: ClearRow, targets: TargetRow[]): ClearView {
  const ended = clear.finishedAt !== null;
  const cancelling = !ended && clear.cancelRequestedAt !== null;
  return {
    id: clear.id, status: cancelling ? 'cancelled' : clear.status, clean: ended ? targets.every((t) => t.state === 'done' && t.undeletable === 0) : null,
    method: clear.method, filter: clear.filter, requestedBy: clear.requestedBy, source: clear.source, confirmation: clear.confirmation,
    createdAt: clear.createdAt, finishedAt: clear.finishedAt,
    targets: targets.map((t) => ({
      channelId: t.channelId, name: t.channelName, kind: t.kind, includeThreads: t.includeThreads, threadsDeleted: t.threadsDeleted, threadsKept: t.threadsKept, state: cancelling && isLeft(t) && !hasBegun(t) ? 'cancelled' : t.state, deleted: t.deleted, countIsMinimum: t.countIsMinimum,
      undeletable: t.undeletable, failure: t.failure, replacementId: isReplaced(t) ? t.replacementId : null,
    })),
  };
}

type Clearable = Omit<ClearPreview['channels'][number], 'count' | 'manyOldMessages' | 'selfRoleMessages'>;
/** What reading a channel before the preview told. */
type Seen = Pick<ClearPreview['channels'][number], 'count' | 'manyOldMessages'>;

export function createClearing(parts: ClearingParts): Clearing {
  const { discord, access, settings, journal, store, log, pace, countSelfRoles } = parts;
  const switchedOff = (guild: GuildId): boolean => !settings.read(guild, 'clearing').enabled;
  const off = fail({ module: 'clearing', code: 'featureOff' } as const);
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

  const placesOf = (targets: TargetRow[]): ChannelId[] => targets.map((t) => (isReplaced(t) ? t.replacementId : null) ?? t.channelId);

  async function mayManage(actor: Actor, method: Method, channels: ChannelId[]): Promise<Result<boolean, AccessError>> {
    const caps = [['manageSettings', [undefined]], [method === 'recreate' ? 'recreateChannel' : 'clearInPlace', channels]] as const;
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
    const allowed = await mayManage(actor, read.value.clear.method, placesOf(read.value.targets));
    if (!allowed.ok) return allowed;
    // Read again, because the count moved on during the check.
    const now = saving((tx) => tx.clears.get(id));
    if (!now.ok) return now;
    return allowed.value && now.value !== null ? ok(now.value) : notFound;
  }

  /** Asks again each time, because rights and channels change between a preview and its confirmation. */
  async function clearable(actor: Actor, channelId: ChannelId, method: Method, withThreads: boolean): Promise<Result<Clearable, AccessError | ClearingError>> {
    const known = discord.guild(actor.guildId);
    if (known?.available && !known.channels.has(channelId)) return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const capability = method === 'recreate' ? 'recreateChannel' : 'clearInPlace';
    const allowed = await access.check(actor, capability, channelId);
    if (!allowed.ok) return allowed;
    const guild = discord.guild(actor.guildId);
    const channel = guild?.channels.get(channelId);
    if (channel?.kind !== 'text' && channel?.kind !== 'announcement' && channel?.kind !== 'forum' && channel?.kind !== 'voice') return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const possible = access.checkBot(actor.guildId, capability, channelId);
    if (!possible.ok) return possible;
    let threadsKept = false;
    if (method === 'recreate') {
      if (channelId === guild?.rulesChannelId || channelId === guild?.updatesChannelId) return fail({ module: 'clearing', code: 'protectedChannel' });
      const copying = access.canCopyRules(actor.guildId, channelId);
      if (copying !== 'yes') return fail({ module: 'clearing', code: 'cannotCopyPermissions', needsAdministrator: copying === 'needsAdministrator' });
    } else if (channel.kind === 'text' || channel.kind === 'announcement') {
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

  const fullServer = (tx: Tx, guild: GuildId): boolean => tx.clears.list(guild, false, null, mostUnfinished).length >= mostUnfinished;
  const tooMany = (limit: number) => fail({ module: 'clearing', code: 'tooMany', limit } as const);
  /** These say nothing about the channel, so leaving it out would be wrong. */
  const isAboutAll = (error: AccessError | ClearingError): boolean => error.code === 'cannotCheck' || error.code === 'notInServer' || error.code === 'notWritable';

  async function readAll(actor: Actor, channels: Clearable[], method: Method, filter: ClearFilter): Promise<Map<ChannelId, Seen>> {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), pace.counting);
    const requests = discord.requests(actor.guildId, 'background', 'clearing');
    const seen = new Map<ChannelId, Seen>();
    // Only then would replacing the channel do the same.
    const couldReplace = method === 'inPlace' && isWipe(filter) && !filter.keepPinned;
    const left = channels.values();
    const countNext = async (): Promise<void> => {
      for (const { id, kind } of left) {
        if (late.signal.aborted) return;
        const read = (before: Snowflake) => requests.listMessages(id, before, pageSize);
        const now = discord.serverTime();
        // Looked at first: counting can use all the time there is, and the count is not needed for this.
        const manyOldMessages = couldReplace && kind !== 'forum' && await hasManyOld(read, now, late.signal) && (await clearable(actor, id, 'recreate', true)).ok;
        const count = kind === 'forum' ? await countPosts(requests, id, filter, late.signal) : await countRoughly(read, filter, snowflakeAt(now), late.signal);
        seen.set(id, { count, manyOldMessages });
      }
    };
    try {
      await Promise.all(Array.from({ length: countedAtOnce }, countNext));
      return seen;
    } finally {
      clearTimeout(timer);
    }
  }

  async function warningsFor(guildId: GuildId, method: Method, channels: ClearPreview['channels']): Promise<ClearWarning[]> {
    if (method === 'inPlace') return channels.some((c) => c.manyOldMessages) ? ['recreateIsFaster'] : [];
    const guild = discord.guild(guildId);
    const isNamed = (id: ChannelId | null | undefined): boolean => channels.some((c) => c.id === id);
    const shown = await discord.requests(guildId, 'interactive', 'clearing').onboardingChannels();
    return [
      'newChannelId', 'webhooksAndInvites', 'pinsLost',
      ...(channels.some((c) => c.kind === 'announcement') ? ['followers' as const] : []),
      ...(isNamed(guild?.systemChannelId) ? ['systemChannel' as const] : []),
      ...(isNamed(guild?.afkChannelId) ? ['idleChannel' as const] : []),
      ...(!shown.ok ? ['onboardingUnknown' as const] : shown.value.some(isNamed) ? ['onboarding' as const] : []),
    ];
  }

  const underway = inFlight();

  async function previewed(actor: Actor, request: ClearRequest, withCount: boolean): Promise<Result<ClearPreview, AccessError | ClearingError>> {
    if (switchedOff(actor.guildId)) return off;
    const field = problemIn(request.filter);
    if (field !== null) return fail({ module: 'clearing', code: 'invalidFilter', field });
    if (request.method === 'recreate' && (request.filter.keepPinned || !isWipe(request.filter))) return fail({ module: 'clearing', code: 'recreateWithFilter' });
    const ids = channelsOf(discord.guild(actor.guildId)?.channels, request.targets);
    if (ids.length > mostChannels) return tooMany(mostChannels);
    const full = saving((tx) => fullServer(tx, actor.guildId));
    if (!full.ok) return full;
    if (full.value) return tooMany(mostUnfinished);
    const channels: Clearable[] = [];
    const excluded: ClearPreview['excluded'] = [];
    const checked = await Promise.all(ids.map(async (id) => ({ id, found: await clearable(actor, id, request.method, isWipe(request.filter)) })));
    for (const { id, found } of checked) {
      if (found.ok) channels.push(found.value);
      // One channel that was named itself gets its own answer.
      else if (isAboutAll(found.error) || (ids.length === 1 && ids[0] === request.targets[0])) return found;
      else excluded.push({ id, name: found.error.code === 'actorMissing' ? '' : (discord.guild(actor.guildId)?.channels.get(id)?.name ?? ''), reason: found.error });
    }
    if (channels.length === 0) return fail({ module: 'clearing', code: 'nothingToClear' });
    const seen = withCount ? await readAll(actor, channels, request.method, request.filter) : null;
    const listed = channels.map((c) => ({ ...c, ...(seen?.get(c.id) ?? { count: null, manyOldMessages: false }), selfRoleMessages: countSelfRoles(actor.guildId, c.id) }));
    const warnings = await warningsFor(actor.guildId, request.method, listed);
    if (!store.writable()) return fail({ module: 'clearing', code: 'notWritable' });
    const now = discord.serverTime();
    for (const [id, made] of previews) if (made.preview.expiresAt <= now) previews.delete(id);
    const preview: ClearPreview = {
      id: newEntityId(now), expiresAt: (now + previewLifetime) as Millis, method: request.method, filter: request.filter, excluded, warnings,
      channels: listed,
    };
    previews.set(preview.id, { preview, guildId: actor.guildId, userId: actor.userId });
    return ok(preview);
  }

  async function confirmed(actor: Actor, previewId: EntityId, confirmation: Confirmation, progress?: ProgressPlace): Promise<Result<ClearView, AccessError | ClearingError>> {
    // Nothing may wait before these lines: they fix the moment of confirming and use the preview up.
    const now = discord.serverTime();
    const made = previews.get(previewId);
    if (made && (made.guildId !== actor.guildId || made.userId !== actor.userId)) return fail({ module: 'clearing', code: 'notFound' });
    previews.delete(previewId);
    if (!made || made.preview.expiresAt <= now) return fail({ module: 'clearing', code: 'previewExpired' });

    // Threads that the preview promised to leave alone stay, even if the person may delete them by now.
    const checked = await Promise.all(made.preview.channels.map((c) => clearable(actor, c.id, made.preview.method, !c.threadsKept)));
    const refusals = checked.flatMap((c) => (c.ok ? [] : [c]));
    const refusal = refusals.find((r) => isAboutAll(r.error)) ?? (checked.length === 1 ? refusals[0] : undefined);
    if (refusal) return refusal;
    if (refusals.length === checked.length) return fail({ module: 'clearing', code: 'nothingToClear' });
    // A message posted in a thread would be newer than the clear, and so keep a thread that is meant to go.
    const progressChannelId = progress && discord.guild(actor.guildId)?.channels.has(progress.channelId) ? progress.channelId : null;
    const clear: ClearRow = {
      id: newEntityId(now), guildId: actor.guildId, requestedBy: actor.userId, source: actor.via, method: made.preview.method,
      filter: made.preview.filter, cutoffId: snowflakeAt(now), confirmation, status: 'queued', createdAt: now, cancelRequestedAt: null,
      finishedAt: null, progressChannelId, progressMessageId: null, scheduleId: null,
    };
    // Nothing may wait between this and the saving, or a clear could slip past a switch-off that has just cancelled the others.
    if (switchedOff(actor.guildId)) return off;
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
        rows.push(targetOf(clear, rows.length, id, name, kind, includeThreads));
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
  }

  return {
    preview(actor, request, withCount) {
      // A deletion of their data waits for this, and then drops what it made.
      const author = request.filter.authorId;
      return underway.during([actor.userId, author === 'erased' ? undefined : author], () => previewed(actor, request, withCount));
    },

    start(actor, previewId, confirmation, progress) {
      // A deletion of their data waits for this: a clear that is saved after it would keep the ID.
      const author = previews.get(previewId)?.preview.filter.authorId;
      return underway.during([actor.userId, author === 'erased' ? undefined : author], () => confirmed(actor, previewId, confirmation, progress));
    },

    eraseMember(tx, user, guild) {
      tx.clears.eraseMember(user, guild);
      // One that names them alone, confirmed later, would save the ID again.
      for (const [id, made] of previews) {
        if (made.preview.filter.authorId === user && (guild === null || made.guildId === guild)) previews.delete(id);
      }
    },
    settling: (user) => underway.settling(user),

    startScheduled(tx, guild, schedule, channels, filter) {
      if (switchedOff(guild) || fullServer(tx, guild)) return null;
      const now = discord.serverTime();
      const known = discord.guild(guild)?.channels;
      const clear: ClearRow = {
        id: newEntityId(now), guildId: guild, requestedBy: null, source: 'schedule', method: 'inPlace', filter, cutoffId: snowflakeAt(now), confirmation: null,
        status: 'queued', createdAt: now, cancelRequestedAt: null, finishedAt: null, progressChannelId: null, progressMessageId: null, scheduleId: schedule,
      };
      const rows: TargetRow[] = [];
      for (const id of channels) {
        const channel = known?.get(id);
        if (channel?.kind !== 'text' && channel?.kind !== 'announcement' && channel?.kind !== 'forum' && channel?.kind !== 'voice') continue;
        if (tx.clears.holding(id) !== null) continue;
        // Threads of a channel go only when everything goes. A forum's posts are what there is to clear.
        const includeThreads = channel.kind === 'forum' || (channel.kind !== 'voice' && isWipe(filter));
        rows.push(targetOf(clear, rows.length, id, channel.name, channel.kind, includeThreads));
      }
      if (rows.length === 0) return null;
      tx.guilds.ensure(guild, now);
      tx.clears.insert(clear, rows);
      // The engine reads the clear from the database, so it hears of it once the change is saved.
      queueMicrotask(() => {
        if (store.read((after) => after.clears.get(clear.id)) === null) return;
        log('info', 'clear.started', { clearId: clear.id, guildId: guild, channels: rows.length, dropped: channels.length - rows.length, confirmation: null });
        engine.add(clear.id);
      });
      return clear.id;
    },

    async get(actor, id) {
      const found = await find(actor, id);
      return found.ok ? ok(viewOf(found.value.clear, found.value.targets)) : found;
    },

    async cancel(actor, id) {
      const found = await find(actor, id);
      if (!found.ok) return found;
      const { clear, targets } = found.value;
      const waiting = targets.filter((t) => isLeft(t) && !hasBegun(t));
      if (clear.finishedAt !== null || waiting.length === 0) return fail({ module: 'clearing', code: 'tooLateToCancel' });
      clear.cancelRequestedAt ??= discord.serverTime();
      const at = clear.cancelRequestedAt;
      // If this cannot be saved the clear still stops now, and ends as cancelled once saving works.
      saving((tx) => tx.clears.requestCancel(id, at));
      log('info', 'clear.cancelRequested', { clearId: id, guildId: clear.guildId });
      await Promise.race([engine.cancel(id), wait(pace.cancelling, undefined, { ref: false })]);
      const now = saving((tx) => tx.clears.get(id));
      if (!now.ok || !now.value) return ok(viewOf(clear, targets));
      // The deleting of the old channel can have begun just before.
      const after = new Map(now.value.targets.map((t) => [t.position, t]));
      if (waiting.every(({ position }) => { const t = after.get(position); return t !== undefined && hasBegun(t); })) return fail({ module: 'clearing', code: 'tooLateToCancel' });
      return ok(viewOf(now.value.clear, now.value.targets));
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
        const channels = placesOf(targets);
        const key = [clear.method, ...channels].join();
        if (!allowed.has(key)) {
          const checked = await mayManage(actor, clear.method, channels);
          if (!checked.ok) return checked;
          allowed.set(key, checked.value);
        }
        if (allowed.get(key)) items.push(viewOf(clear, targets));
      }
      const last = read.value.rows.at(-1)?.clear;
      return ok({ items, next: read.value.more && last ? `${last.finishedAt === null ? 'unfinished' : 'ended'}:${last.id}` : null });
    },

    cancelAll(tx, guild, why) {
      const now = discord.serverTime();
      for (const id of tx.clears.list(guild, false, null, -1)) {
        const found = tx.clears.get(id);
        if (why === 'featureOff') {
          if (!found?.targets.some((t) => isLeft(t) && !hasBegun(t))) continue;
          tx.clears.requestCancel(id, found.clear.cancelRequestedAt ?? now);
          engine.stop(id);
          log('info', 'clear.cancelledForServer', { clearId: id, guildId: guild, why });
          continue;
        }
        engine.drop(id);
        if (!found) continue;
        const targets = found.targets.map((target): TargetRow => (isLeft(target) ? { ...target, state: 'cancelled', failure: { code: why }, snapshot: null } : target));
        for (const target of targets) tx.clears.saveTarget(target);
        tx.clears.setStatus(id, 'cancelled', now);
        const erased = tx.clears.finishErasures(id);
        const requestedBy = found.clear.requestedBy !== null && erased.includes(found.clear.requestedBy) ? null : found.clear.requestedBy;
        journal.add(tx, guild, clearEntry({ ...found.clear, requestedBy, status: 'cancelled' }, targets));
        // Nobody can bring that message up to date any more.
        if (found.clear.progressChannelId !== null) tx.clears.setProgress(id, found.clear.progressChannelId, null);
        log('info', 'clear.cancelledForServer', { clearId: id, guildId: guild, why });
      }
    },

    prune(now) {
      store.transaction((tx) => tx.clears.prune((now - keptFor) as Millis));
    },

    run: (signal) => engine.run(signal),
    health: (now) => engine.health(now),
  };
}

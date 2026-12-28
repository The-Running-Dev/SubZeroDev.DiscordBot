import type { Access, AccessError } from '../access/index.ts';
import { type ChannelReplaced, type ClearFilter, type Clearing, mostChannels, type CountSelfRoles } from '../clearing/index.ts';
import { type Actor, type ChannelId, type EntityId, fail, type GuildId, inFlight, type Log, type Millis, newEntityId, ok, type Result, type UserId } from '../core/index.ts';
import { type ChannelView, channelsOf, type DiscordClient } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Settings } from '../settings/index.ts';
import { isNotWritable, type ScheduleRow, type Store, type Tx } from '../store/index.ts';
import { nextRun, type Repeat } from './next-run.ts';

export { nextRun, type Repeat };

export const mostSchedules = 25;
export const longestAgeDays = 3650;
export const longestEveryHours = 8760;
const day = 86_400_000;
/** A run that is later than this counts as late. */
const lateAfter = 5 * 60_000;

export interface ScheduleInput { targets: ChannelId[]; what: { kind: 'wipe' } | { kind: 'olderThan'; ageMs: number }; keepPinned: boolean; repeat: Repeat }
export type Hold = 'byAdmin' | 'featureOff' | 'botRemoved';
export interface ScheduleView extends ScheduleInput { id: EntityId; nextDueAt: Millis | null; holds: Hold[]; createdBy: UserId | null; lastClearId: EntityId | null }
export interface SchedulePreview { channels: { id: ChannelId; name: string; selfRoleMessages: number }[]; warnings: ('laterChannelsIncluded' | 'threadsDeleted' | 'pinsLost')[] }
export type ScheduleError = { module: 'schedules' } & (
  | { code: 'invalid'; field: 'targets' | 'age' | 'hours' | 'days' | 'time' }
  | { code: 'unsupportedChannel'; channelId: ChannelId }
  | { code: 'tooMany'; limit: number }
  | { code: 'notFound' }
  | { code: 'featureOff' }
  | { code: 'notWritable' });

export interface Schedules {
  /** `changing` names the schedule that is to be changed, which does not count against the limit again. */
  preview(actor: Actor, input: ScheduleInput, changing?: EntityId): Promise<Result<SchedulePreview, AccessError | ScheduleError>>;
  create(actor: Actor, input: ScheduleInput, confirmed: true): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  /** Keeps what holds the schedule. The next due time moves only when the times it repeats at change. */
  update(actor: Actor, id: EntityId, input: ScheduleInput, confirmed: true): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  /** Resuming lifts what an admin or the bot's removal holds, never what clearing being off holds. */
  setPaused(actor: Actor, id: EntityId, paused: boolean): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  remove(actor: Actor, id: EntityId): Promise<Result<void, AccessError | ScheduleError>>;
  list(actor: Actor): Promise<Result<ScheduleView[], AccessError>>;
  /** Starts what is due. A server that Discord has not sent, or says is out of reach, keeps its due times. */
  tick(now: Millis): void;
  health(now: Millis): { active: number; held: number; late: number; latestByMs: number };
  holdAll(tx: Tx, guild: GuildId, why: 'featureOff' | 'botRemoved'): void;
  liftFeatureHold(tx: Tx, guild: GuildId, now: Millis): void;
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
  /** Null when nothing is under way that would save something about them. */
  settling(user: UserId): Promise<unknown> | null;
  channelReplaced: ChannelReplaced;
}

export interface ScheduleParts {
  access: Pick<Access, 'check' | 'checkBot'>; discord: Pick<DiscordClient, 'guild' | 'serverTime'>; settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>;
  clearing: Pick<Clearing, 'startScheduled'>; countSelfRoles: CountSelfRoles; store: Store; log: Log;
}

const clearableKinds: ReadonlySet<ChannelView['kind']> = new Set(['text', 'announcement', 'forum', 'voice']);

/** The part of what was asked for that makes no sense, or null. */
function problemIn({ targets, what, repeat }: ScheduleInput): 'targets' | 'age' | 'hours' | 'days' | 'time' | null {
  if (targets.length === 0 || targets.length > mostChannels) return 'targets';
  if (what.kind === 'olderThan' && !(Number.isSafeInteger(what.ageMs) && what.ageMs >= day && what.ageMs <= longestAgeDays * day)) return 'age';
  if (repeat.kind === 'everyHours') return Number.isSafeInteger(repeat.hours) && repeat.hours >= 1 && repeat.hours <= longestEveryHours ? null : 'hours';
  if (repeat.days.length === 0 || !repeat.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return 'days';
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(repeat.time) ? null : 'time';
}

const holdsOf = (row: ScheduleRow): Hold[] =>
  ([['byAdmin', row.heldByAdmin], ['featureOff', row.heldFeatureOff], ['botRemoved', row.heldBotRemoved]] as const).flatMap(([hold, held]) => (held ? [hold] : []));

export function createSchedules({ access, discord, settings, journal, clearing, countSelfRoles, store, log }: ScheduleParts): Schedules {
  const invalid = (field: 'targets' | 'age' | 'hours' | 'days' | 'time') => fail({ module: 'schedules', code: 'invalid', field } as const);
  const off = fail({ module: 'schedules', code: 'featureOff' } as const);
  const notFound = fail({ module: 'schedules', code: 'notFound' } as const);
  const tooMany = fail({ module: 'schedules', code: 'tooMany', limit: mostSchedules } as const);
  const switchedOff = (guild: GuildId): boolean => !settings.read(guild, 'clearing').enabled;
  const zoneOf = (guild: GuildId): string => settings.read(guild, 'general').config.timeZone;

  function saving<T>(work: (tx: Tx) => T): Result<T, ScheduleError> {
    try {
      return ok(store.transaction(work));
    } catch (problem) {
      if (!isNotWritable(problem)) throw problem;
      return fail({ module: 'schedules', code: 'notWritable' });
    }
  }

  const viewOf = (tx: Tx, row: ScheduleRow): ScheduleView => ({
    id: row.id, targets: row.targets, what: row.maxAgeMs === null ? { kind: 'wipe' } : { kind: 'olderThan', ageMs: row.maxAgeMs }, keepPinned: row.keepPinned,
    repeat: row.repeat as Repeat, nextDueAt: row.nextDueAt, holds: holdsOf(row), createdBy: row.createdBy, lastClearId: tx.schedules.lastClear(row.id),
  });

  const channelsIn = (guild: GuildId) => discord.guild(guild)?.channels;
  const isCategory = (guild: GuildId, id: ChannelId): boolean => channelsIn(guild)?.get(id)?.kind === 'category';
  /** What a run clears: the channels named, and those now in the categories named. One that is not there is kept, to be named as gone. */
  const covered = (guild: GuildId, targets: ChannelId[]): ChannelId[] => channelsOf(channelsIn(guild), targets).filter((id) => {
    const kind = channelsIn(guild)?.get(id)?.kind;
    return kind === undefined || clearableKinds.has(kind);
  });
  /** Of those, the ones that are there because their category is named. */
  const throughCategory = (guild: GuildId, targets: ChannelId[]): ChannelId[] => covered(guild, targets).filter((id) => !targets.includes(id));

  /** Manage Server, and the right to clear each channel and category named, and each channel now in those, for both the person and the bot. */
  async function allowed(actor: Actor, targets: ChannelId[], wipe: boolean): Promise<Result<void, AccessError | ScheduleError>> {
    const manage = await access.check(actor, 'manageSettings');
    if (!manage.ok) return manage;
    const guild = discord.guild(actor.guildId);
    for (const channelId of targets) {
      const kind = guild?.channels.get(channelId)?.kind;
      if (guild?.available && (kind === undefined || (kind !== 'category' && !clearableKinds.has(kind)))) return fail({ module: 'schedules', code: 'unsupportedChannel', channelId });
    }
    for (const channelId of new Set([...targets, ...covered(actor.guildId, targets)])) {
      const kind = channelsIn(actor.guildId)?.get(channelId)?.kind;
      // A wipe takes the threads too. A forum's posts are threads whatever is cleared.
      const caps = (wipe && kind !== 'voice') || kind === 'forum' ? (['clearInPlace', 'deleteThreads'] as const) : (['clearInPlace'] as const);
      for (const cap of caps) {
        const person = await access.check(actor, cap, channelId);
        if (!person.ok) return person;
        const bot = access.checkBot(actor.guildId, cap, channelId);
        if (!bot.ok) return bot;
      }
    }
    return ok(undefined);
  }

  /** Whether a new schedule may be set up as asked. */
  async function acceptable(actor: Actor, input: ScheduleInput, changing?: EntityId): Promise<Result<void, AccessError | ScheduleError>> {
    const field = problemIn(input);
    if (field !== null) return invalid(field);
    const may = await allowed(actor, input.targets, input.what.kind === 'wipe');
    if (!may.ok) return may;
    if (switchedOff(actor.guildId)) return off;
    return changing === undefined && store.read((tx) => tx.schedules.list(actor.guildId)).length >= mostSchedules ? tooMany : may;
  }

  /** What clearing being off and the other holds leave of the due time: counted from now once nothing holds it. */
  function release(row: ScheduleRow, now: Millis): void {
    if (row.nextDueAt !== null || holdsOf(row).length > 0) return;
    row.anchorAt = now;
    row.nextDueAt = nextRun(row.repeat as Repeat, zoneOf(row.guildId), now, now);
  }

  const listed = (found: ChannelId[]) => ({ channels: found.length, ...Object.fromEntries(found.map((channel, index) => [index === 0 ? 'channel' : `channel${index + 1}`, channel])) });

  /** Makes one clear for a schedule that is due and moves it on, as one change. */
  function start(guild: GuildId, id: EntityId, now: Millis): void {
    store.transaction((tx) => {
      // It may have been paused, removed or run since it was found to be due.
      const row = tx.schedules.get(guild, id);
      if (!row || row.nextDueAt === null || row.nextDueAt > now) return;
      const channels = discord.guild(guild)?.channels;
      const targets = covered(guild, row.targets);
      let left = targets.filter((channel) => !channels?.has(channel) || tx.clears.holding(channel) !== null);
      // Those in a category that this schedule has not reached yet, and was not set up with.
      const known = tx.schedules.known(row.id);
      const added = throughCategory(guild, row.targets).filter((channel) => !known.has(channel) && !left.includes(channel));
      const filter: ClearFilter = { keepPinned: row.keepPinned, ...(row.maxAgeMs === null ? {} : { before: (now - row.maxAgeMs) as Millis }) };
      const started = clearing.startScheduled(tx, guild, id, targets, filter);
      if (started === null) left = targets;
      else if (added.length > 0) {
        tx.schedules.addKnown(row.id, added);
        journal.add(tx, guild, { kind: 'schedule', summary: 'A scheduled clear reached channels added to its category, for the first time', details: listed(added) });
      }
      if (left.length > 0) {
        journal.add(tx, guild, {
          kind: 'schedule',
          summary: started === null ? 'A scheduled clear did not run: none of its channels could be cleared then' : 'A scheduled clear left out channels that were being cleared or are gone',
          details: listed(left),
        });
      }
      row.nextDueAt = nextRun(row.repeat as Repeat, zoneOf(guild), now, row.anchorAt);
      tx.schedules.saveDue(row);
      log('info', 'schedule.ran', { scheduleId: id, guildId: guild, clearId: started, leftOut: left.length });
    });
  }

  const underway = inFlight();

  return {
    async preview(actor, input, changing) {
      const may = await acceptable(actor, input, changing);
      if (!may.ok) return may;
      const channels = channelsIn(actor.guildId);
      const targets = covered(actor.guildId, input.targets);
      const later = input.targets.some((id) => isCategory(actor.guildId, id));
      // What comes later into a category may have threads too.
      const threads = (later && input.what.kind === 'wipe') || targets.some((id) => {
        const kind = channels?.get(id)?.kind;
        return kind === 'forum' || (input.what.kind === 'wipe' && kind !== 'voice');
      });
      return ok({
        channels: targets.map((id) => ({ id, name: channels?.get(id)?.name ?? '', selfRoleMessages: countSelfRoles(actor.guildId, id) })),
        warnings: [...(later ? (['laterChannelsIncluded'] as const) : []), ...(threads ? (['threadsDeleted'] as const) : []), ...(input.keepPinned ? [] : (['pinsLost'] as const))],
      });
    },

    async update(actor, id, input) {
      const may = await acceptable(actor, input, id);
      if (!may.ok) return may;
      const now = discord.serverTime();
      const guildId = actor.guildId;
      const changed = saving((tx): Result<ScheduleView, ScheduleError> => {
        if (switchedOff(guildId)) return off;
        const row = tx.schedules.get(guildId, id);
        if (!row) return notFound;
        const targets = [...new Set(input.targets)];
        const newlyNamed = targets.filter((target) => !row.targets.includes(target));
        const sameTimes = JSON.stringify(row.repeat) === JSON.stringify(input.repeat);
        Object.assign(row, { targets, maxAgeMs: input.what.kind === 'wipe' ? null : input.what.ageMs, keepPinned: input.keepPinned, repeat: input.repeat });
        if (!sameTimes) {
          row.anchorAt = now;
          if (row.nextDueAt !== null) row.nextDueAt = nextRun(input.repeat, zoneOf(guildId), now, now);
        }
        tx.schedules.update(row);
        tx.schedules.addKnown(id, throughCategory(guildId, newlyNamed));
        log('info', 'schedule.changed', { scheduleId: id, guildId });
        return ok(viewOf(tx, row));
      });
      return changed.ok ? changed.value : changed;
    },

    create: (actor, input) => underway.during([actor.userId], async () => {
      // Asked again, because rights and channels change between a preview and its confirmation.
      const may = await acceptable(actor, input);
      if (!may.ok) return may;
      const now = discord.serverTime();
      const guildId = actor.guildId;
      const made = saving((tx): Result<ScheduleView, ScheduleError> => {
        // Nothing may wait between these and the saving.
        if (switchedOff(guildId)) return off;
        if (tx.schedules.list(guildId).length >= mostSchedules) return tooMany;
        const row: ScheduleRow = {
          id: newEntityId(now), guildId, maxAgeMs: input.what.kind === 'wipe' ? null : input.what.ageMs, keepPinned: input.keepPinned, repeat: input.repeat,
          anchorAt: now, heldByAdmin: false, heldFeatureOff: false, heldBotRemoved: false, nextDueAt: nextRun(input.repeat, zoneOf(guildId), now, now),
          createdBy: actor.userId, targets: [...new Set(input.targets)],
        };
        tx.guilds.ensure(guildId, now);
        tx.schedules.insert(row);
        tx.schedules.addKnown(row.id, throughCategory(guildId, row.targets));
        log('info', 'schedule.created', { scheduleId: row.id, guildId });
        return ok(viewOf(tx, row));
      });
      return made.ok ? made.value : made;
    }),


    async setPaused(actor, id, paused) {
      const found = saving((tx) => tx.schedules.get(actor.guildId, id));
      if (!found.ok) return found;
      const channels = discord.guild(actor.guildId)?.channels;
      // Pausing needs only Manage Server. A channel that is gone cannot be asked about and must not keep the schedule paused.
      const targets = paused ? [] : (found.value?.targets.filter((channel) => channels?.has(channel)) ?? []);
      const may = await allowed(actor, targets, found.value?.maxAgeMs === null);
      if (!may.ok) return may;
      const now = discord.serverTime();
      const changed = saving((tx): Result<ScheduleView, ScheduleError> => {
        const row = tx.schedules.get(actor.guildId, id);
        if (!row) return notFound;
        row.heldByAdmin = paused;
        if (paused) row.nextDueAt = null;
        else {
          row.heldBotRemoved = false;
          release(row, now);
        }
        tx.schedules.saveDue(row);
        log('info', paused ? 'schedule.paused' : 'schedule.resumed', { scheduleId: id, guildId: actor.guildId });
        return ok(viewOf(tx, row));
      });
      return changed.ok ? changed.value : changed;
    },

    async remove(actor, id) {
      const may = await access.check(actor, 'manageSettings');
      if (!may.ok) return may;
      const removed = saving((tx) => tx.schedules.remove(actor.guildId, id));
      if (!removed.ok) return removed;
      if (!removed.value) return notFound;
      log('info', 'schedule.removed', { scheduleId: id, guildId: actor.guildId });
      return ok(undefined);
    },

    async list(actor) {
      const may = await access.check(actor, 'manageSettings');
      if (!may.ok) return may;
      return ok(store.read((tx) => tx.schedules.list(actor.guildId).map((row) => viewOf(tx, row))));
    },

    tick(now) {
      try {
        for (const row of store.read((tx) => tx.schedules.due(now))) {
          if (discord.guild(row.guildId)?.available) start(row.guildId, row.id, now);
        }
      } catch (problem) {
        // What could not be saved stays due.
        if (!isNotWritable(problem)) throw problem;
      }
    },

    health: (now) => store.read((tx) => tx.schedules.health(now, (now - lateAfter) as Millis)),

    holdAll(tx, guild, why) {
      for (const row of tx.schedules.list(guild)) {
        if (why === 'featureOff') row.heldFeatureOff = true;
        else row.heldBotRemoved = true;
        row.nextDueAt = null;
        tx.schedules.saveDue(row);
      }
    },

    liftFeatureHold(tx, guild, now) {
      for (const row of tx.schedules.list(guild)) {
        if (!row.heldFeatureOff) continue;
        row.heldFeatureOff = false;
        release(row, now);
        tx.schedules.saveDue(row);
      }
    },

    eraseMember(tx, user, guild) {
      tx.schedules.forgetCreator(user, guild);
    },
    settling: (user) => underway.settling(user),

    channelReplaced(tx, guild, from, to) {
      tx.schedules.replaceChannel(guild, from, to);
    },
  };
}

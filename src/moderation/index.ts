import type { Access, AccessError, Capability } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, type UserId } from '../core/index.ts';
import type { DiscordClient, DiscordError, DiscordRequests } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Settings } from '../settings/index.ts';
import { type ActionKind, type ActionRow, type ActionState, isNotWritable, type Store, type StoredAction } from '../store/index.ts';

export type { ActionKind, ActionState } from '../store/index.ts';

export interface ActionView {
  id: EntityId; member: UserId; actor: UserId | null; automatic: boolean; kind: ActionKind; reason: string; durationMs: number | null;
  state: ActionState; causedBy: EntityId | null; at: Millis; voided: { at: Millis; by: UserId | null } | null;
}
/** `punishment` is what the warning led to; nothing does yet. */
export interface WarnOutcome { warning: ActionView; activeWarnings: number; punishment: ActionView | null }
export type ModerationError = { module: 'moderation' } & (
  | { code: 'featureOff' }
  | { code: 'invalidDuration' }
  | { code: 'reasonTooLong' }
  | { code: 'notTimedOut' }
  | { code: 'notWarning' }
  | { code: 'unsupportedChannel' }
  | { code: 'notFound' }
  /** `actionId` is null for slow mode, which has no record. */
  | { code: 'notApplied'; actionId: EntityId | null; cause: DiscordError }
  | { code: 'notWritable' });

type Answer<T> = Promise<Result<T, AccessError | ModerationError>>;
export interface Moderation {
  warn(actor: Actor, member: UserId, reason: string): Answer<WarnOutcome>;
  /** The record stays, marked, and no longer counts. Voiding it again changes nothing. */
  voidWarning(actor: Actor, id: EntityId): Answer<ActionView>;
  /** Warnings and actions, newest first. */
  history(actor: Actor, filter: { member?: UserId }, page: PageRequest): Promise<Result<Page<ActionView>, AccessError>>;
  timeout(actor: Actor, member: UserId, durationMs: number, reason: string): Answer<ActionView>;
  /** Fails with `notTimedOut`, and sends nothing, when no timeout is running. */
  removeTimeout(actor: Actor, member: UserId, reason: string): Answer<ActionView>;
  kick(actor: Actor, member: UserId, reason: string): Answer<ActionView>;
  /** 0 turns it off. */
  setSlowMode(actor: Actor, channel: ChannelId, seconds: number): Answer<{ channelId: ChannelId; seconds: number }>;
  /** At startup: what was being asked when the program stopped may or may not have happened, and is not asked again. */
  reconcile(): Promise<void>;
}

export interface ModerationParts {
  access: Pick<Access, 'check' | 'checkBot' | 'checkRank'>; discord: Pick<DiscordClient, 'guild' | 'fetchMember' | 'requests' | 'serverTime'>;
  settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log;
}

const day = 86_400_000;
export const longestTimeoutMs = 28 * day;
/** Discord refuses an end that is more than 28 days off by its own clock, so the longest is asked for a little short. */
const spare = 5000;
export const longestReason = 400;
export const longestSlowModeSeconds = 21_600;

const units = [['day', day], ['hour', 3_600_000], ['minute', 60_000], ['second', 1000]] as const;
/** "1 day 2 hours". */
export function durationText(ms: number): string {
  let left = ms;
  const parts = units.flatMap(([name, size]) => {
    const count = Math.floor(left / size);
    left %= size;
    return count === 0 ? [] : [`${count} ${name}${count === 1 ? '' : 's'}`];
  });
  return parts.join(' ') || '0 seconds';
}

/** What the log says of an action, by what came of asking for it. */
const summaries: Record<'timeout' | 'untimeout' | 'kick', Record<'applied' | 'failed' | 'uncertain', string>> = {
  timeout: { applied: 'A member was timed out', failed: 'A member could not be timed out', uncertain: 'A member may not have been timed out' },
  untimeout: { applied: 'A timeout was ended', failed: 'A timeout could not be ended', uncertain: 'A timeout may not have been ended' },
  kick: { applied: 'A member was kicked', failed: 'A member could not be kicked', uncertain: 'A member may not have been kicked' },
};

const viewOf = (row: StoredAction): ActionView => ({
  id: row.id, member: row.memberId, actor: row.actorId, automatic: row.automatic, kind: row.kind, reason: row.reason, durationMs: row.durationMs,
  state: row.state, causedBy: row.causedBy, at: row.createdAt, voided: row.voidedAt === null ? null : { at: row.voidedAt, by: row.voidedBy },
});

export function createModeration({ access, discord, settings, journal, store, log }: ModerationParts): Moderation {
  const refused = <C extends Exclude<ModerationError['code'], 'notApplied'>>(code: C) => fail({ module: 'moderation', code } as const);
  const switchedOff = (guild: GuildId): boolean => !settings.read(guild, 'moderation').enabled;

  /** Whether the switch could be saved; a failure that is not about saving is a bug and is thrown. */
  function save(work: Parameters<Store['transaction']>[0]): boolean {
    try {
      store.transaction(work);
      return true;
    } catch (problem) {
      if (!isNotWritable(problem)) throw problem;
      log('error', 'moderation.notSaved', { problem: String(problem) });
      return false;
    }
  }

  function settle(row: ActionRow, state: 'applied' | 'failed' | 'uncertain'): boolean {
    const kind = row.kind as keyof typeof summaries;
    return save((tx) => {
      tx.moderation.settle(row.id, state);
      journal.add(tx, row.guildId, {
        kind: 'moderation', summary: summaries[kind][state],
        details: {
          actor: row.actorId, member: row.memberId, reason: row.reason || null,
          ...(row.durationMs === null ? {} : { duration: durationText(row.durationMs) }),
        },
      });
    });
  }

  /** The feature is on, and both the person and the bot are allowed. */
  async function allowed(actor: Actor, cap: Capability, channel?: ChannelId): Promise<Result<void, AccessError | ModerationError>> {
    const may = await access.check(actor, cap, channel);
    if (!may.ok) return may;
    // Only someone who could use it is told that it is off.
    return switchedOff(actor.guildId) ? refused('featureOff') : access.checkBot(actor.guildId, cap, channel);
  }

  interface Wanted {
    kind: keyof typeof summaries; cap: Capability; durationMs: number | null;
    /** What is wrong with the request as it stands, given the member as Discord has them now. */
    refuse?(timedOutUntil: Millis | null): 'notTimedOut' | null;
    send(requests: DiscordRequests, member: UserId, reason: string): Promise<Result<void, DiscordError>>;
  }

  async function act(actor: Actor, member: UserId, given: string, { kind, cap, durationMs, refuse, send }: Wanted): Answer<ActionView> {
    // Half a character cannot be sent in the header that carries the reason.
    const reason = given.toWellFormed();
    const may = await allowed(actor, cap);
    if (!may.ok) return may;
    const ranked = await access.checkRank(actor, member);
    if (!ranked.ok) return ranked;
    if ([...reason].length > longestReason) return refused('reasonTooLong');
    if (durationMs !== null && !(Number.isInteger(durationMs) && durationMs > 0 && durationMs <= longestTimeoutMs)) return refused('invalidDuration');
    const found = await discord.fetchMember(actor.guildId, member);
    if (!found.ok) return found.error.code === 'notFound' ? refused('notFound') : fail({ module: 'access', code: 'cannotCheck' } as const);
    const wrong = refuse?.(found.value.timedOutUntil);
    if (wrong) return refused(wrong);

    const now = discord.serverTime();
    const row: ActionRow = {
      id: newEntityId(now), guildId: actor.guildId, memberId: member, actorId: actor.userId, automatic: false, kind, reason, durationMs,
      state: 'requested', causedBy: null, createdAt: now,
    };
    // Saved before it is asked for, so that nothing is done that there is no record of.
    const saved = save((tx) => {
      tx.guilds.ensure(actor.guildId, now);
      tx.moderation.insert(row);
    });
    if (!saved) return refused('notWritable');

    const sent = await send(discord.requests(actor.guildId, 'interactive', 'moderation'), member, reason || 'No reason given');
    const state = sent.ok ? 'applied' : sent.error.code === 'unavailable' && sent.error.mayHaveHappened ? 'uncertain' : 'failed';
    // A record that cannot be saved now stays `requested`, and the next start marks it uncertain.
    settle(row, state);
    if (!sent.ok) return fail({ module: 'moderation', code: 'notApplied', actionId: row.id, cause: sent.error } as const);
    return ok({ id: row.id, member, actor: actor.userId, automatic: false, kind, reason, durationMs, state, causedBy: null, at: now, voided: null });
  }

  return {
    async warn(actor, member, given) {
      const reason = given.toWellFormed();
      const may = await allowed(actor, 'warn');
      if (!may.ok) return may;
      const ranked = await access.checkRank(actor, member);
      if (!ranked.ok) return ranked;
      if ([...reason].length > longestReason) return refused('reasonTooLong');
      const found = await discord.fetchMember(actor.guildId, member);
      if (!found.ok) return found.error.code === 'notFound' ? refused('notFound') : fail({ module: 'access', code: 'cannotCheck' } as const);

      const now = discord.serverTime();
      // Nothing is asked of Discord, so it is done once it is saved.
      const row: ActionRow = {
        id: newEntityId(now), guildId: actor.guildId, memberId: member, actorId: actor.userId, automatic: false, kind: 'warn', reason, durationMs: null,
        state: 'applied', causedBy: null, createdAt: now,
      };
      let activeWarnings = 0;
      const saved = save((tx) => {
        tx.guilds.ensure(actor.guildId, now);
        tx.moderation.insert(row);
        activeWarnings = tx.moderation.activeWarnings(actor.guildId, member);
        journal.add(tx, actor.guildId, { kind: 'moderation', summary: 'A member was warned', details: { actor: actor.userId, member, reason: reason || null } });
      });
      if (!saved) return refused('notWritable');
      return ok({ warning: viewOf({ ...row, voidedAt: null, voidedBy: null }), activeWarnings, punishment: null });
    },

    async voidWarning(actor, id) {
      const may = await access.check(actor, 'warn');
      if (!may.ok) return may;
      if (switchedOff(actor.guildId)) return refused('featureOff');
      const read = (): StoredAction | undefined => store.read((tx) => tx.moderation.get(actor.guildId, id));
      const found = read();
      if (!found) return refused('notFound');
      if (found.kind !== 'warn') return refused('notWarning');
      const ranked = await access.checkRank(actor, found.memberId, 'actor');
      if (!ranked.ok) return ranked;
      const now = discord.serverTime();
      const saved = save((tx) => {
        if (!tx.moderation.voidWarning(actor.guildId, id, now, actor.userId)) return;
        journal.add(tx, actor.guildId, {
          kind: 'moderation', summary: 'A warning was voided', details: { actor: actor.userId, member: found.memberId, reason: found.reason || null },
        });
      });
      if (!saved) return refused('notWritable');
      const after = read();
      return after ? ok(viewOf(after)) : refused('notFound');
    },

    async history(actor, { member }, { after, limit }) {
      const may = await access.check(actor, 'viewHistory');
      if (!may.ok) return may;
      if (after !== undefined && !/^[0-9a-z]+$/.test(after)) return ok({ items: [], next: null });
      const size = Math.min(Math.max(Math.trunc(limit ?? 50) || 50, 1), 100);
      const rows = store.read((tx) => tx.moderation.list(actor.guildId, { member: member ?? null, before: after ?? null, limit: size + 1 }));
      const items = rows.slice(0, size).map(viewOf);
      return ok({ items, next: rows.length > size ? items.at(-1)?.id ?? null : null });
    },

    timeout: (actor, member, durationMs, reason) => act(actor, member, reason, {
      kind: 'timeout', cap: 'timeout', durationMs,
      send: (requests, user, why) => requests.setTimeout(user, (discord.serverTime() + Math.min(durationMs, longestTimeoutMs - spare)) as Millis, why),
    }),

    removeTimeout: (actor, member, reason) => act(actor, member, reason, {
      kind: 'untimeout', cap: 'timeout', durationMs: null,
      refuse: (until) => (until === null || until <= discord.serverTime() ? 'notTimedOut' : null),
      send: (requests, user, why) => requests.clearTimeout(user, why),
    }),

    kick: (actor, member, reason) => act(actor, member, reason, {
      kind: 'kick', cap: 'kick', durationMs: null,
      send: (requests, user, why) => requests.kick(user, why),
    }),

    async setSlowMode(actor, channel, seconds) {
      const guild = discord.guild(actor.guildId);
      // A thread is not among the channels, and nothing is allowed in what is not: asked about the server, it is told what it is.
      const may = await allowed(actor, 'slowMode', guild && !guild.channels.has(channel) ? undefined : channel);
      if (!may.ok) return may;
      const known = guild?.channels.get(channel);
      if (known?.slowModeSeconds === null || known === undefined) return refused('unsupportedChannel');
      if (!(Number.isInteger(seconds) && seconds >= 0 && seconds <= longestSlowModeSeconds)) return refused('invalidDuration');
      if (!store.writable()) return refused('notWritable');
      const sent = await discord.requests(actor.guildId, 'interactive', 'moderation').setSlowMode(channel, seconds, 'Slow mode set');
      if (!sent.ok) return fail({ module: 'moderation', code: 'notApplied', actionId: null, cause: sent.error } as const);
      save((tx) => {
        journal.add(tx, actor.guildId, { kind: 'moderation', summary: 'Slow mode was set', details: { actor: actor.userId, channel, seconds } });
      });
      return ok({ channelId: channel, seconds });
    },

    async reconcile() {
      for (const row of store.read((tx) => tx.moderation.requested())) settle(row, 'uncertain');
    },
  };
}

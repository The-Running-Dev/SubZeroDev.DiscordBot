import type { Access, AccessError, Capability } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, type UserId } from '../core/index.ts';
import type { DiscordClient, DiscordError, DiscordRequests } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Settings } from '../settings/index.ts';
import { type ActionKind, type ActionRow, type ActionState, isNotWritable, type PendingUnban, type Store, type StoredAction, type Tx } from '../store/index.ts';

export type { ActionKind, ActionState } from '../store/index.ts';

export interface ActionView {
  id: EntityId; member: UserId; actor: UserId | null; automatic: boolean; kind: ActionKind; reason: string; durationMs: number | null;
  state: ActionState; causedBy: EntityId | null; at: Millis; voided: { at: Millis; by: UserId | null } | null;
}
/** `standing`: the bot's ban was already there, so nothing was sent and Discord goes on showing its first reason and end. */
export type BanView = ActionView & { standing: boolean };
/** `punishment` is what the warning led to; nothing does yet. */
export interface WarnOutcome { warning: ActionView; activeWarnings: number; punishment: ActionView | null }
export type ModerationError = { module: 'moderation' } & (
  | { code: 'featureOff' }
  | { code: 'invalidDuration' }
  | { code: 'reasonTooLong' }
  | { code: 'notTimedOut' }
  | { code: 'notWarning' }
  | { code: 'unsupportedChannel' }
  /** Someone else's ban is in place, and the bot would later lift what is not its own. */
  | { code: 'alreadyBanned' }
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
  /** `durationMs` null bans for good. A ban of the bot's own gets the new end and nothing is sent. */
  ban(actor: Actor, member: UserId, durationMs: number | null, reason: string): Answer<BanView>;
  /** Lifts the bot's own bans whose end has passed, and finds out what became of bans asked for when the program stopped. */
  /** No further ban is started on once `halt` is aborted. */
  tick(now: Millis, halt?: AbortSignal): Promise<void>;
  /** 0 turns it off. */
  setSlowMode(actor: Actor, channel: ChannelId, seconds: number): Answer<{ channelId: ChannelId; seconds: number }>;
  /**
   * At startup: what was being asked when the program stopped may or may not have happened, and is not asked again.
   * Discord can be asked about a ban, so those wait for `tick`.
   */
  reconcile(): Promise<void>;
}

export interface ModerationParts {
  access: Pick<Access, 'check' | 'checkBot' | 'checkRank'>; discord: Pick<DiscordClient, 'guild' | 'fetchMember' | 'requests' | 'serverTime'>;
  settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log;
}

const day = 86_400_000;
export const longestTimeoutMs = 28 * day;
export const shortestBanMs = 60_000;
/** 5 years, with a leap day. */
export const longestBanMs = 1826 * day;
/** How long after a lift that failed it is tried again, and how often a failure is logged after the first: daily. */
const retryMs = 3_600_000;
const failuresPerLog = 24;
const refLength = 10;
/** What a ban's reason carries, to tell the bot's own bans from anyone else's. */
const refIn = (reason: string | null): string | undefined => reason?.match(/\(ref ([0-9a-z]{10})\)/g)?.at(-1)?.slice(5, -1);
/** "2026-12-28 12:00 UTC". */
const minuteText = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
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
const summaries: Record<Exclude<ActionKind, 'warn'>, Record<'applied' | 'failed' | 'uncertain', string>> = {
  timeout: { applied: 'A member was timed out', failed: 'A member could not be timed out', uncertain: 'A member may not have been timed out' },
  untimeout: { applied: 'A timeout was ended', failed: 'A timeout could not be ended', uncertain: 'A timeout may not have been ended' },
  kick: { applied: 'A member was kicked', failed: 'A member could not be kicked', uncertain: 'A member may not have been kicked' },
  ban: { applied: 'A member was banned', failed: 'A member could not be banned', uncertain: 'A member may not have been banned' },
  unban: { applied: 'A temporary ban was lifted', failed: 'A temporary ban could not be lifted', uncertain: 'A temporary ban may not have been lifted' },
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

  const last = new Map<string, Promise<unknown>>();
  /** One thing at a time for each member: what a ban finds must still be so when it acts on it. */
  function alone<T>(guild: GuildId, member: UserId, work: () => Promise<T>): Promise<T> {
    const key = `${guild}:${member}`;
    const done = (last.get(key) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => {});
    last.set(key, settled);
    void settled.then(() => {
      if (last.get(key) === settled) last.delete(key);
    });
    return done;
  }

  /** `also` is saved with it, or not at all. */
  function settle(row: ActionRow, state: 'applied' | 'failed' | 'uncertain', also?: (tx: Tx) => void): boolean {
    const kind = row.kind as keyof typeof summaries;
    return save((tx) => {
      also?.(tx);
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

  async function ban(actor: Actor, member: UserId, durationMs: number | null, given: string): Answer<BanView> {
    const reason = given.toWellFormed();
    const may = await allowed(actor, 'ban');
    if (!may.ok) return may;
    // Someone who is not in the server has no rank, and can be banned.
    const ranked = await access.checkRank(actor, member);
    if (!ranked.ok) return ranked;
    if ([...reason].length > longestReason) return refused('reasonTooLong');
    if (durationMs !== null && !(Number.isInteger(durationMs) && durationMs >= shortestBanMs && durationMs <= longestBanMs)) return refused('invalidDuration');
    const guild = actor.guildId;
    return alone(guild, member, async () => {
      const requests = discord.requests(guild, 'interactive', 'moderation');
      const asked = await requests.getBan(member);
      if (!asked.ok) return fail({ module: 'access', code: 'cannotCheck', ...(asked.error.code === 'refusalsPaused' ? { until: asked.error.until } : {}) } as const);

      const now = discord.serverTime();
      const row: ActionRow = {
        id: newEntityId(now), guildId: guild, memberId: member, actorId: actor.userId, automatic: false, kind: 'ban', reason, durationMs,
        state: 'requested', causedBy: null, createdAt: now,
      };
      const unbanAt = durationMs === null ? null : (now + durationMs) as Millis;
      const pendingFor = (banRef: string): PendingUnban | null =>
        unbanAt === null ? null : { guildId: guild, memberId: member, actionId: row.id, banRef, dueAt: unbanAt, attempts: 0, nextAttemptAt: unbanAt };
      const view = (state: ActionState, standing: boolean): BanView =>
        ({ id: row.id, member, actor: actor.userId, automatic: false, kind: 'ban', reason, durationMs, state, causedBy: null, at: now, voided: null, standing });
      /** Saves the record with the end that now holds: the new one, or none. */
      const record = (tx: Tx, pending: PendingUnban | null): void => {
        tx.guilds.ensure(guild, now);
        tx.moderation.insert(row);
        if (pending) tx.moderation.putPendingUnban(pending);
        else tx.moderation.deletePendingUnban(guild, member);
      };

      if (asked.value !== null) {
        const ref = refIn(asked.value.reason);
        const ours = ref !== undefined
          && store.read((tx) => tx.moderation.placedBan(guild, member, ref) || tx.moderation.pendingUnban(guild, member)?.banRef === ref);
        if (!ours) return refused('alreadyBanned');
        // Nothing is sent, so there is no call that can fail halfway: the new end is saved, or the old one stays.
        const saved = save((tx) => {
          record(tx, pendingFor(ref));
          tx.moderation.settle(row.id, 'applied');
          journal.add(tx, guild, {
            kind: 'moderation', summary: durationMs === null ? 'A ban was made permanent' : 'The end of a ban was changed',
            details: { actor: actor.userId, member, reason: reason || null, ...(durationMs === null ? {} : { duration: durationText(durationMs) }) },
          });
        });
        return saved ? ok(view('applied', true)) : refused('notWritable');
      }

      const ref = row.id.slice(-refLength);
      // The end is saved before the ban is asked for, so that no ban can be left without one.
      if (!save((tx) => record(tx, pendingFor(ref)))) return refused('notWritable');
      const until = unbanAt === null ? '' : `, until ${minuteText(unbanAt)}`;
      // At most 400 characters are given, so this stays within the 512 that Discord takes.
      const sent = await requests.ban(member, `${reason || 'No reason given'}${until} (ref ${ref})`);
      const state = sent.ok ? 'applied' : sent.error.code === 'unavailable' && sent.error.mayHaveHappened ? 'uncertain' : 'failed';
      // What may be in place keeps its end; lifting looks before it acts.
      settle(row, state, state === 'failed' ? (tx) => tx.moderation.deletePendingUnban(guild, member) : undefined);
      if (!sent.ok) return fail({ module: 'moderation', code: 'notApplied', actionId: row.id, cause: sent.error } as const);
      return ok(view(state, false));
    });
  }

  /** Bans that were being asked for when the program stopped. */
  const unknownBans = new Map<EntityId, ActionRow>();

  async function lookAt(row: ActionRow): Promise<void> {
    const { guildId: guild, memberId: member } = row;
    const asked = await discord.requests(guild, 'events', 'moderation').getBan(member);
    // Asked again at the next tick.
    if (!asked.ok && ['unavailable', 'tooBusy', 'refusalsPaused'].includes(asked.error.code)) return;
    const placed = asked.ok && asked.value?.reason?.includes(`(ref ${row.id.slice(-refLength)})`);
    const done = settle(row, placed ? 'applied' : 'uncertain', (tx) => {
      // No ban: it never happened, or has been lifted since. Either way there is nothing to lift.
      if (asked.ok && asked.value === null && tx.moderation.pendingUnban(guild, member)?.actionId === row.id) tx.moderation.deletePendingUnban(guild, member);
    });
    if (done) unknownBans.delete(row.id);
  }

  /** Ends the bot's own ban of one member, if its time has come and the ban is still the bot's. */
  async function lift(pending: PendingUnban, now: Millis): Promise<void> {
    const { guildId: guild, memberId: member } = pending;
    const current = store.read((tx) => tx.moderation.pendingUnban(guild, member));
    if (!current || current.nextAttemptAt > now) return;
    const requests = discord.requests(guild, 'events', 'moderation');
    const drop = (tx: Tx): void => tx.moderation.deletePendingUnban(guild, member);
    const later = (cause: DiscordError, also?: (tx: Tx) => void, summary = summaries.unban.failed): void => {
      save((tx) => {
        also?.(tx);
        tx.moderation.putPendingUnban({ ...current, attempts: current.attempts + 1, nextAttemptAt: (now + retryMs) as Millis });
        if (current.attempts % failuresPerLog !== 0) return;
        journal.add(tx, guild, { kind: 'moderation', summary, details: { member, cause: cause.code, next: 'Tried again every hour' } });
      });
    };

    const asked = await requests.getBan(member);
    if (!asked.ok) return later(asked.error);
    if (asked.value === null) {
      save(drop);
      return;
    }
    if (!asked.value.reason?.includes(`(ref ${current.banRef})`)) {
      save((tx) => {
        drop(tx);
        journal.add(tx, guild, { kind: 'moderation', summary: 'A ban that someone else placed was left in place', details: { member } });
      });
      return;
    }
    const row: ActionRow = {
      id: newEntityId(now), guildId: guild, memberId: member, actorId: null, automatic: true, kind: 'unban', reason: '', durationMs: null,
      state: 'requested', causedBy: current.actionId, createdAt: now,
    };
    if (!save((tx) => tx.moderation.insert(row))) return;
    const sent = await requests.unban(member, 'The ban has ended');
    // Gone already counts as done.
    if (sent.ok || sent.error.code === 'notFound') {
      settle(row, 'applied', drop);
    } else if (sent.error.code === 'unavailable' && sent.error.mayHaveHappened) {
      // The record is kept, and the log hears of it as of a refusal: the first time and then daily.
      later(sent.error, (tx) => tx.moderation.settle(row.id, 'uncertain'), summaries.unban.uncertain);
    } else {
      // Nothing happened, and it will be tried again: the record would only say so once an hour.
      later(sent.error, (tx) => tx.moderation.forget(row.id));
    }
  }

  return {
    ban,

    async tick(now, halt) {
      for (const row of unknownBans.values()) {
        if (halt?.aborted) return;
        if (!discord.guild(row.guildId)) continue;
        await alone(row.guildId, row.memberId, async () => {
          if (unknownBans.has(row.id)) await lookAt(row);
        });
      }
      for (const pending of store.read((tx) => tx.moderation.pendingUnbans(now))) {
        // A server the bot is not in can lift nothing; its bans wait.
        if (halt?.aborted) return;
        if (!discord.guild(pending.guildId)) continue;
        await alone(pending.guildId, pending.memberId, () => lift(pending, now));
      }
    },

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
      for (const row of store.read((tx) => tx.moderation.requested())) {
        if (row.kind === 'ban') unknownBans.set(row.id, row);
        else settle(row, 'uncertain');
      }
    },
  };
}

import { isDeepStrictEqual } from 'node:util';
import type { Access, AccessError, Capability } from '../access/index.ts';
import { inFlight, type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, type UserId } from '../core/index.ts';
import type { DiscordClient, DiscordError, DiscordRequests } from '../discord/index.ts';
import type { Journal, LogDetails } from '../journal/index.ts';
import { longestBanMs, longestTimeoutMs, type Punishment, type Settings, shortestBanMs, type WarningRule } from '../settings/index.ts';
import { type ActionKind, type ActionRow, type ActionState, isNotWritable, type PendingUnban, type Store, type StoredAction, type Tx } from '../store/index.ts';

export type { ActionKind, ActionState } from '../store/index.ts';

export interface ActionView {
  id: EntityId; member: UserId; actor: UserId | null; automatic: boolean; kind: ActionKind; reason: string; durationMs: number | null;
  state: ActionState; causedBy: EntityId | null; at: Millis; voided: { at: Millis; by: UserId | null } | null;
}
/** `standing`: the bot's ban was already there, so nothing was sent and Discord goes on showing its first reason and end. */
export type BanView = ActionView & { standing: boolean };
/** `punishment` is what the warning called for: given, not given, or waiting. Null when the rule called for nothing. */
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
  | { code: 'notDue' }
  | { code: 'notWritable' });

type Answer<T> = Promise<Result<T, AccessError | ModerationError>>;
type PunishmentKind = Punishment['kind'];
/** Who could give one directly, as Discord calls the permission. */
const rightFor: Record<PunishmentKind, string> = { timeout: 'Timeout Members', kick: 'Kick Members', ban: 'Ban Members' };
export interface Moderation {
  warn(actor: Actor, member: UserId, reason: string): Answer<WarnOutcome>;
  /** The record stays, marked, and no longer counts; a punishment it leaves uncalled for is withdrawn. Voiding it again changes nothing. */
  voidWarning(actor: Actor, id: EntityId): Answer<ActionView>;
  /** Gives a punishment that was waiting, as the person who asks. Checked like giving it directly. */
  applyDue(actor: Actor, id: EntityId): Answer<ActionView>;
  /** Withdraws it without giving it. */
  dismissDue(actor: Actor, id: EntityId): Answer<ActionView>;
  /** Warnings and actions, newest first. */
  history(actor: Actor, filter: { member?: UserId }, page: PageRequest): Promise<Result<Page<ActionView>, AccessError>>;
  timeout(actor: Actor, member: UserId, durationMs: number, reason: string): Answer<ActionView>;
  /** Fails with `notTimedOut`, and sends nothing, when no timeout is running. */
  removeTimeout(actor: Actor, member: UserId, reason: string): Answer<ActionView>;
  kick(actor: Actor, member: UserId, reason: string): Answer<ActionView>;
  /** `durationMs` null bans for good. A ban of the bot's own gets the new end and nothing is sent. */
  ban(actor: Actor, member: UserId, durationMs: number | null, reason: string): Answer<BanView>;
  /**
   * Lifts the bot's own bans whose end has passed, and finds out what became of bans asked for when the program stopped.
   * No further ban is started on once `halt` is aborted.
   */
  tick(now: Millis, halt?: AbortSignal): Promise<void>;
  /** 0 turns it off. */
  setSlowMode(actor: Actor, channel: ChannelId, seconds: number): Answer<{ channelId: ChannelId; seconds: number }>;
  /**
   * At startup: what was being asked when the program stopped may or may not have happened, and is not asked again.
   * Discord can be asked about a ban, so those wait for `tick`.
   */
  reconcile(): Promise<void>;
  /** Deletes a person's records and takes their ID off the ones they acted on. Pending unbans stay. */
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
  /** What is under way that would save something about this person; null for nothing. */
  settling(user: UserId): Promise<unknown> | null;
}

export interface ModerationParts {
  access: Pick<Access, 'check' | 'checkBot' | 'checkRank'>; discord: Pick<DiscordClient, 'guild' | 'fetchMember' | 'requests' | 'serverTime'>;
  settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log;
}

const day = 86_400_000;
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

  const underway = inFlight();
  /** A deletion of anyone's data waits for what is under way about them. */
  const tracked = <A extends [Actor, ...unknown[]], T>(work: (...given: A) => Promise<T>, member: (given: A) => UserId | undefined) =>
    (...given: A): Promise<T> => underway.during([given[0].userId, member(given)], () => work(...given));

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

    return ask(row, send);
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
    return alone(guild, member, () => {
      const now = discord.serverTime();
      const row: ActionRow = {
        id: newEntityId(now), guildId: guild, memberId: member, actorId: actor.userId, automatic: false, kind: 'ban', reason, durationMs,
        state: 'requested', causedBy: null, createdAt: now,
      };
      return placeBan(row, now, (tx) => {
        tx.guilds.ensure(guild, now);
        tx.moderation.insert(row);
      });
    });
  }

  /**
   * Asks for the ban a record says, from `now`, and saves what came of it. Only inside `alone`.
   * `record` puts the record in place, in the transaction that saves the end.
   */
  async function placeBan(row: ActionRow, now: Millis, record: (tx: Tx) => void): Answer<BanView> {
    const { guildId: guild, memberId: member, actorId, durationMs, reason } = row;
    const requests = discord.requests(guild, 'interactive', 'moderation');
    const asked = await requests.getBan(member);
    if (!asked.ok) return fail({ module: 'access', code: 'cannotCheck', ...(asked.error.code === 'refusalsPaused' ? { until: asked.error.until } : {}) } as const);

    const unbanAt = durationMs === null ? null : (now + durationMs) as Millis;
    const pendingFor = (banRef: string): PendingUnban | null =>
      unbanAt === null ? null : { guildId: guild, memberId: member, actionId: row.id, banRef, dueAt: unbanAt, attempts: 0, nextAttemptAt: unbanAt };
    const view = (state: ActionState, standing: boolean): BanView => ({
      id: row.id, member, actor: actorId, automatic: row.automatic, kind: 'ban', reason, durationMs, state, causedBy: row.causedBy,
      at: row.createdAt, voided: null, standing,
    });
    /** Saves the record with the end that now holds: the new one, or none. */
    const withEnd = (tx: Tx, pending: PendingUnban | null): void => {
      record(tx);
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
        const current = tx.moderation.pendingUnban(guild, member);
        const end = current?.banRef === ref ? current.dueAt : null;
        // Nobody asks for a ban to end by giving a warning, so what warnings call for never brings an end forward.
        const kept = row.causedBy !== null && (end === null || (unbanAt !== null && end >= unbanAt));
        if (kept) record(tx);
        else withEnd(tx, pendingFor(ref));
        tx.moderation.settle(row.id, 'applied');
        const summary = kept ? 'A ban was already in place, and its end was left as it was'
          : durationMs === null ? 'A ban was made permanent' : 'The end of a ban was changed';
        journal.add(tx, guild, {
          kind: 'moderation', summary,
          details: { actor: actorId, member, reason: reason || null, ...(durationMs === null ? {} : { duration: durationText(durationMs) }) },
        });
      });
      return saved ? ok(view('applied', true)) : refused('notWritable');
    }

    const ref = row.id.slice(-refLength);
    // The end is saved before the ban is asked for, so that no ban can be left without one.
    if (!save((tx) => withEnd(tx, pendingFor(ref)))) return refused('notWritable');
    const until = unbanAt === null ? '' : `, until ${minuteText(unbanAt)}`;
    // At most 400 characters are given, so this stays within the 512 that Discord takes.
    const sent = await requests.ban(member, `${reason || 'No reason given'}${until} (ref ${ref})`);
    const state = sent.ok ? 'applied' : sent.error.code === 'unavailable' && sent.error.mayHaveHappened ? 'uncertain' : 'failed';
    // What may be in place keeps its end; lifting looks before it acts.
    settle(row, state, state === 'failed' ? (tx) => tx.moderation.deletePendingUnban(guild, member) : undefined);
    if (!sent.ok) return fail({ module: 'moderation', code: 'notApplied', actionId: row.id, cause: sent.error } as const);
    return ok(view(state, false));
  }

  /** Asks Discord to time out or kick as a record says, and saves what came of it. */
  async function ask(row: ActionRow, send: (requests: DiscordRequests, member: UserId, reason: string) => Promise<Result<void, DiscordError>>): Answer<ActionView> {
    const sent = await send(discord.requests(row.guildId, 'interactive', 'moderation'), row.memberId, row.reason || 'No reason given');
    const state = sent.ok ? 'applied' : sent.error.code === 'unavailable' && sent.error.mayHaveHappened ? 'uncertain' : 'failed';
    // A record that cannot be saved now stays `requested`, and the next start marks it uncertain.
    settle(row, state);
    if (!sent.ok) return fail({ module: 'moderation', code: 'notApplied', actionId: row.id, cause: sent.error } as const);
    return ok(viewOf({ ...row, state, voidedAt: null, voidedBy: null }));
  }

  /** A little short of 28 days, which Discord would refuse by its own clock. */
  const timeoutFor = (durationMs: number) => (requests: DiscordRequests, member: UserId, why: string) =>
    requests.setTimeout(member, (discord.serverTime() + Math.min(durationMs, longestTimeoutMs - spare)) as Millis, why);
  const kickOut = (requests: DiscordRequests, member: UserId, why: string) => requests.kick(member, why);

  /** Gives the punishment of a record that is already saved as asked for. Only inside `alone`. */
  async function punish(row: ActionRow, record: (tx: Tx) => void, now: Millis): Answer<ActionView> {
    if (row.kind === 'ban') return placeBan(row, now, record);
    if (!save(record)) return refused('notWritable');
    return ask(row, row.kind === 'kick' ? kickOut : timeoutFor(row.durationMs ?? 0));
  }

  const ruleOf = (guild: GuildId): WarningRule | null => settings.read(guild, 'moderation').config.rule;
  const recorded = (guild: GuildId, id: EntityId): StoredAction | undefined => store.read((tx) => tx.moderation.get(guild, id));

  /**
   * The punishment `id` names, when it waits and this person may decide about it, handed to `work` while nothing else is done to the member.
   * The bot's own rights and rank matter only for giving it.
   */
  async function decide(actor: Actor, id: EntityId, giving: boolean, work: (row: ActionRow) => Answer<ActionView>): Answer<ActionView> {
    const may = await access.check(actor, 'viewHistory');
    if (!may.ok) return may;
    if (switchedOff(actor.guildId)) return refused('featureOff');
    const found = recorded(actor.guildId, id);
    if (found?.state !== 'due') return refused('notDue');
    const kind = found.kind as PunishmentKind;
    const right = giving ? await allowed(actor, kind) : await access.check(actor, kind);
    if (!right.ok) return right;
    const ranked = await access.checkRank(actor, found.memberId, giving ? 'both' : 'actor');
    if (!ranked.ok) return ranked;
    return alone(actor.guildId, found.memberId, async () => {
      const row = recorded(actor.guildId, id);
      return row?.state === 'due' ? work(row) : refused('notDue');
    });
  }

  /** Bans that were being asked for when the program stopped. */
  const unknownBans = new Map<EntityId, ActionRow>();

  async function lookAt(row: ActionRow): Promise<void> {
    const { guildId: guild, memberId: member } = row;
    // Deleted with the member's data since the program started: nothing more is said of it.
    if (!recorded(guild, row.id)) {
      unknownBans.delete(row.id);
      return;
    }
    const asked = await discord.requests(guild, 'events', 'moderation').getBan(member);
    // Asked again at the next tick.
    if (!asked.ok && ['unavailable', 'tooBusy', 'refusalsPaused'].includes(asked.error.code)) return;
    const placed = asked.ok && asked.value?.reason?.includes(`(ref ${row.id.slice(-refLength)})`);
    // Read again: a deletion of the moderator's data may have taken their ID from it while Discord was asked.
    const current = recorded(guild, row.id);
    if (!current) {
      unknownBans.delete(row.id);
      return;
    }
    const done = settle(current, placed ? 'applied' : 'uncertain', (tx) => {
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
    // A ban whose record went with the member's data still ends on time, and nothing new names them.
    const named = current.actionId !== null;
    const about: LogDetails = named ? { member } : {};
    const later = (cause: DiscordError, also?: (tx: Tx) => void, summary = summaries.unban.failed): void => {
      save((tx) => {
        also?.(tx);
        tx.moderation.putPendingUnban({ ...current, attempts: current.attempts + 1, nextAttemptAt: (now + retryMs) as Millis });
        if (current.attempts % failuresPerLog !== 0) return;
        journal.add(tx, guild, { kind: 'moderation', summary, details: { ...about, cause: cause.code, next: 'Tried again every hour' } });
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
        journal.add(tx, guild, { kind: 'moderation', summary: 'A ban that someone else placed was left in place', details: about });
      });
      return;
    }
    if (!named) {
      const lifted = await requests.unban(member, 'The ban has ended');
      if (lifted.ok || lifted.error.code === 'notFound') {
        save((tx) => {
          drop(tx);
          journal.add(tx, guild, { kind: 'moderation', summary: summaries.unban.applied, details: {} });
        });
      } else {
        later(lifted.error, undefined, lifted.error.code === 'unavailable' && lifted.error.mayHaveHappened ? summaries.unban.uncertain : summaries.unban.failed);
      }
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

  const service: Omit<Moderation, 'eraseMember' | 'settling'> = {
    ban,

    async tick(now, halt) {
      for (const row of unknownBans.values()) {
        if (halt?.aborted) return;
        if (!discord.guild(row.guildId)) continue;
        await underway.during([row.memberId], () => alone(row.guildId, row.memberId, async () => {
          if (unknownBans.has(row.id)) await lookAt(row);
        }));
      }
      for (const pending of store.read((tx) => tx.moderation.pendingUnbans(now))) {
        if (halt?.aborted) return;
        // A server the bot is not in can lift nothing; its bans wait.
        if (!discord.guild(pending.guildId)) continue;
        await underway.during([pending.memberId], () => alone(pending.guildId, pending.memberId, () => lift(pending, now)));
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

      const guild = actor.guildId;
      return alone(guild, member, async () => {
        // Whether the person could give the rule's punishment is judged before anything is saved, for the rule that then holds.
        // Only someone who could dismiss the one that waits takes it out of the way by warning.
        const before = store.read((tx) => tx.moderation.due(guild, member));
        const mayDrop = before !== undefined && (await access.check(actor, before.kind as PunishmentKind)).ok;
        let rule: WarningRule | null;
        let direct: Result<void, AccessError> | null;
        do {
          rule = ruleOf(guild);
          direct = rule === null ? null : await access.check(actor, rule.punishment.kind);
        } while (!isDeepStrictEqual(rule, ruleOf(guild)));
        if (direct && !direct.ok && direct.error.code !== 'actorMissing') return direct;

        const now = discord.serverTime();
        // Nothing is asked of Discord for the warning itself, so it is done once it is saved.
        const row: ActionRow = {
          id: newEntityId(now), guildId: guild, memberId: member, actorId: actor.userId, automatic: false, kind: 'warn', reason, durationMs: null,
          state: 'applied', causedBy: null, createdAt: now,
        };
        let activeWarnings = 0;
        let punishment: ActionRow | null = null;
        /** Whether it is to be asked for now; otherwise it waits for someone who may give it. */
        let giving = false;
        // The warning, the count and what the count calls for are saved together, or not at all.
        const saved = save((tx) => {
          tx.guilds.ensure(guild, now);
          tx.moderation.insert(row);
          activeWarnings = tx.moderation.activeWarnings(guild, member);
          journal.add(tx, guild, { kind: 'moderation', summary: 'A member was warned', details: { actor: actor.userId, member, reason: reason || null } });
          if (rule === null || activeWarnings < rule.warnings) return;
          const { kind } = rule.punishment;
          const durationMs = rule.punishment.kind === 'kick' ? null : rule.punishment.durationMs;
          const waiting = tx.moderation.due(guild, member);
          giving = direct?.ok === true;
          if (!giving && waiting) {
            punishment = waiting;
            return;
          }
          // One that is given now takes the place of one that was waiting.
          if (waiting && mayDrop) {
            tx.moderation.takeUp(waiting.id, 'withdrawn', null);
            journal.add(tx, guild, { kind: 'moderation', summary: 'A waiting punishment was withdrawn', details: { member, punishment: waiting.kind } });
          }
          punishment = {
            id: newEntityId(now), guildId: guild, memberId: member, actorId: null, automatic: giving, kind, durationMs,
            reason: `${activeWarnings} active warning${activeWarnings === 1 ? '' : 's'}`, state: giving ? 'requested' : 'due', causedBy: row.id, createdAt: now,
          };
          tx.moderation.insert(punishment);
          if (giving) return;
          journal.add(tx, guild, {
            kind: 'moderation', summary: 'A punishment is waiting for someone who may give it',
            details: {
              member, punishment: `${kind}${durationMs === null ? '' : ` for ${durationText(durationMs)}`}`,
              needs: `${rightFor[kind]}, to apply or dismiss it from /history or the dashboard`,
            },
          });
        });
        if (!saved) return refused('notWritable');
        const warning = viewOf({ ...row, voidedAt: null, voidedBy: null });
        const made = punishment as ActionRow | null;
        if (made === null) return ok({ warning, activeWarnings, punishment: null });
        if (giving) {
          const given = await punish(made, () => {}, now);
          // What Discord did not do is saved by the asking; what stopped it before is saved here.
          if (!given.ok && given.error.code !== 'notApplied') settle(made, 'failed');
        }
        const after = recorded(guild, made.id);
        return ok({ warning, activeWarnings, punishment: after ? viewOf(after) : null });
      });
    },

    async voidWarning(actor, id) {
      const may = await access.check(actor, 'warn');
      if (!may.ok) return may;
      const guild = actor.guildId;
      if (switchedOff(guild)) return refused('featureOff');
      const found = recorded(guild, id);
      if (!found) return refused('notFound');
      if (found.kind !== 'warn') return refused('notWarning');
      const ranked = await access.checkRank(actor, found.memberId, 'actor');
      if (!ranked.ok) return ranked;
      return alone(guild, found.memberId, async () => {
        const now = discord.serverTime();
        const saved = save((tx) => {
          if (!tx.moderation.voidWarning(guild, id, now, actor.userId)) return;
          journal.add(tx, guild, {
            kind: 'moderation', summary: 'A warning was voided', details: { actor: actor.userId, member: found.memberId, reason: found.reason || null },
          });
          const waiting = tx.moderation.due(guild, found.memberId);
          const rule = ruleOf(guild);
          if (!waiting || (rule !== null && tx.moderation.activeWarnings(guild, found.memberId) >= rule.warnings)) return;
          tx.moderation.takeUp(waiting.id, 'withdrawn', null);
          journal.add(tx, guild, { kind: 'moderation', summary: 'A waiting punishment was withdrawn', details: { member: found.memberId, punishment: waiting.kind } });
        });
        if (!saved) return refused('notWritable');
        const after = recorded(guild, id);
        return after ? ok(viewOf(after)) : refused('notFound');
      });
    },

    applyDue: (actor, id) => decide(actor, id, true, async (row) => {
      // A kick or a timeout needs the member; a ban does not.
      if (row.kind !== 'ban') {
        const found = await discord.fetchMember(row.guildId, row.memberId);
        if (!found.ok) return found.error.code === 'notFound' ? refused('notFound') : fail({ module: 'access', code: 'cannotCheck' } as const);
      }
      const asked: ActionRow = { ...row, actorId: actor.userId, state: 'requested' };
      return punish(asked, (tx) => {
        tx.moderation.takeUp(row.id, 'requested', actor.userId);
      }, discord.serverTime());
    }),

    dismissDue: (actor, id) => decide(actor, id, false, async (row) => {
      const saved = save((tx) => {
        tx.moderation.takeUp(row.id, 'withdrawn', actor.userId);
        journal.add(tx, row.guildId, {
          kind: 'moderation', summary: 'A waiting punishment was dismissed', details: { actor: actor.userId, member: row.memberId, punishment: row.kind },
        });
      });
      const after = saved ? recorded(row.guildId, row.id) : undefined;
      return after ? ok(viewOf(after)) : refused('notWritable');
    }),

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
      send: timeoutFor(durationMs),
    }),

    removeTimeout: (actor, member, reason) => act(actor, member, reason, {
      kind: 'untimeout', cap: 'timeout', durationMs: null,
      refuse: (until) => (until === null || until <= discord.serverTime() ? 'notTimedOut' : null),
      send: (requests, user, why) => requests.clearTimeout(user, why),
    }),

    kick: (actor, member, reason) => act(actor, member, reason, {
      kind: 'kick', cap: 'kick', durationMs: null,
      send: kickOut,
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

  const named = (given: [Actor, UserId, ...unknown[]]): UserId => given[1];
  const onRecord = (given: [Actor, EntityId]): UserId | undefined => recorded(given[0].guildId, given[1])?.memberId;
  return {
    ...service,
    ban: tracked(service.ban, named),
    warn: tracked(service.warn, named),
    timeout: tracked(service.timeout, named),
    removeTimeout: tracked(service.removeTimeout, named),
    kick: tracked(service.kick, named),
    voidWarning: tracked(service.voidWarning, onRecord),
    applyDue: tracked(service.applyDue, onRecord),
    dismissDue: tracked(service.dismissDue, onRecord),
    setSlowMode: tracked(service.setSlowMode, () => undefined),
    eraseMember(tx, user, guild) {
      tx.moderation.eraseMember(user, guild);
    },
    settling: (user) => underway.settling(user),
  };
}

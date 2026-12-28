import { type Access, type AccessError, cannotGive } from '../access/index.ts';
import { type Actor, type ChannelId, fail, type GuildId, type Log, type Millis, ok, type Page, type PageRequest, type Result, type RoleId, type UserId } from '../core/index.ts';
import type { DiscordClient, DiscordError, DiscordEvents } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { LevelReward, Settings } from '../settings/index.ts';
import { isNotWritable, type Store, type XpRow } from '../store/index.ts';

/** `xpIntoLevel` of the `xpForNextLevel` that the next level costs have been earned. */
export interface RankView { userId: UserId; xp: number; level: number; rank: number; xpIntoLevel: number; xpForNextLevel: number }
export type LevelsError = { module: 'levels' } & (
  | { code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'notWritable' });

export interface Levels {
  /** Credits the XP of one message, unless the sender is a bot, the channel is excluded or the last credit is too recent. */
  onMessage(e: DiscordEvents['messagePosted']): Promise<void>;
  /** Notes who is in which voice channel, for `tick`. */
  onVoicePresence(e: DiscordEvents['voicePresence']): void;
  /** Gives back the reward roles of the levels a returning member had reached. */
  onMemberJoined(guild: GuildId, user: UserId): Promise<void>;
  /**
   * Once in each minute of Discord's clock, credits everyone who is in a voice channel with someone else. Call it more often
   * than that: after a minute that no call saw, nothing is credited.
   */
  tick(now: Millis): Promise<void>;
  /** Null for a member who has earned nothing. */
  rank(actor: Actor, user: UserId): Promise<Result<RankView | null, AccessError | LevelsError>>;
  leaderboard(actor: Actor, page: PageRequest): Promise<Result<Page<RankView>, AccessError | LevelsError>>;
}

/** What it costs to get from a level to the next one. */
const costOf = (level: number): number => 5 * level * level + 50 * level + 100;

function progress(xp: number): { level: number; xpIntoLevel: number; xpForNextLevel: number } {
  let level = 0;
  let rest = xp;
  while (rest >= costOf(level)) rest -= costOf(level++);
  return { level, xpIntoLevel: rest, xpForNextLevel: costOf(level) };
}

/** A level is always worked out from the total XP and never stored. */
export const levelForXp = (xp: number): number => progress(xp).level;

const view = ({ userId, xp, rank }: XpRow): RankView => ({ userId, xp, rank, ...progress(xp) });

const minute = 60_000;
const anHour = 3_600_000;

/** The rewards of the levels that lie above the one of `before` XP and are reached with `after`. */
function crossed(rewards: LevelReward[], before: number, after: number): LevelReward[] {
  const [from, to] = [levelForXp(before), levelForXp(after)];
  return rewards.filter((reward) => reward.level > from && reward.level <= to);
}

export function createLevels({ access, discord, settings, journal, store, log }: {
  access: Pick<Access, 'botCanGrant' | 'check'>; discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime'>; settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log;
}): Levels {
  /** Who is in which voice channel, by server, as Discord last told it. */
  const present = new Map<GuildId, Map<UserId, ChannelId>>();
  /** The last minute of Discord's clock that a tick saw. */
  let seen: number | null = null;
  /** When a reward that failed was last put in each server's log. */
  const noted = new Map<GuildId, number>();

  function notSaved(guildId: GuildId, problem: unknown): void {
    if (!isNotWritable(problem)) throw problem;
    log('error', 'levels.notSaved', { guildId, problem: String(problem) });
  }

  function failed(guildId: GuildId, userId: UserId, roleId: RoleId, error: AccessError | DiscordError): void {
    const now = discord.serverTime();
    if (now - (noted.get(guildId) ?? -anHour) < anHour) return;
    const details = { member: userId, role: discord.guild(guildId)?.roles.get(roleId)?.name ?? null, cause: cannotGive(error) };
    try {
      store.transaction((tx) => journal.add(tx, guildId, { kind: 'problem', summary: 'A reward role for a level could not be given', details }));
      noted.set(guildId, now);
    } catch (problem) {
      notSaved(guildId, problem);
    }
  }

  /** Gives the roles of these rewards. None is ever taken away, and one that fails is not tried again. */
  async function give(guildId: GuildId, userId: UserId, rewards: LevelReward[]): Promise<void> {
    for (const roleId of new Set(rewards.map((reward) => reward.roleId))) {
      // Asked first of what the bot remembers, because Discord counts what it refuses.
      const may = access.botCanGrant(guildId, roleId);
      if (!may.ok) {
        failed(guildId, userId, roleId, may.error);
        continue;
      }
      const given = await discord.requests(guildId, 'events', 'levels').addRole(userId, roleId, 'Reward for reaching a level');
      if (!given.ok) failed(guildId, userId, roleId, given.error);
    }
  }

  /** Credits one minute to everyone in this server who has company, and answers who reached a reward with it. */
  function creditVoice(guildId: GuildId, people: Map<UserId, ChannelId>, now: Millis): [UserId, LevelReward[]][] {
    const guild = discord.guild(guildId);
    const { enabled, config } = settings.read(guildId, 'levels');
    if (!guild || !enabled || config.xpPerVoiceMinute === 0) return [];
    const rooms = Map.groupBy(people, ([, channel]) => channel);
    const counted = [...rooms].filter(([channel, there]) => there.length > 1 && channel !== guild.afkChannelId && !config.excludedChannelIds.includes(channel))
      .flatMap(([, there]) => there.map(([user]) => user));
    if (counted.length === 0) return [];
    try {
      return store.transaction((tx) => {
        tx.guilds.ensure(guildId, now);
        return counted.map((user): [UserId, LevelReward[]] => {
          const xp = tx.levels.creditVoice(guildId, user, config.xpPerVoiceMinute);
          return [user, crossed(config.rewards, xp - config.xpPerVoiceMinute, xp)];
        });
      });
    } catch (problem) {
      notSaved(guildId, problem);
      return [];
    }
  }

  async function mayView(actor: Actor): Promise<Result<void, AccessError | LevelsError>> {
    const allowed = await access.check(actor, 'viewServer');
    if (!allowed.ok) return allowed;
    return settings.read(actor.guildId, 'levels').enabled ? ok(undefined) : fail({ module: 'levels', code: 'featureOff' });
  }

  return {
    async onMessage({ guildId, channelId, parentId, authorId, isBot, at }) {
      if (isBot) return;
      const { enabled, config } = settings.read(guildId, 'levels');
      if (!enabled || config.xpPerMessage === 0) return;
      if (config.excludedChannelIds.some((excluded) => excluded === channelId || excluded === parentId)) return;
      let xp: number | null;
      try {
        xp = store.transaction((tx) => {
          tx.guilds.ensure(guildId, at);
          return tx.levels.creditMessage(guildId, authorId, config.xpPerMessage, at, config.cooldownSeconds * 1000);
        });
      } catch (problem) {
        notSaved(guildId, problem);
        return;
      }
      if (xp !== null) await give(guildId, authorId, crossed(config.rewards, xp - config.xpPerMessage, xp));
    },
    onVoicePresence({ guildId, userId, channelId }) {
      const here = present.get(guildId) ?? new Map<UserId, ChannelId>();
      if (channelId === null) here.delete(userId);
      else here.set(userId, channelId);
      if (here.size === 0) present.delete(guildId);
      else present.set(guildId, here);
    },
    async onMemberJoined(guildId, userId) {
      const { enabled, config } = settings.read(guildId, 'levels');
      if (!enabled) return;
      const level = levelForXp(store.read((tx) => tx.levels.xp(guildId, userId)));
      await give(guildId, userId, config.rewards.filter((reward) => reward.level <= level));
    },
    async tick(now) {
      const current = Math.floor(now / minute);
      // A clock that is set right a little can step back over the start of a minute, which was seen already.
      if (seen !== null && (current === seen || current === seen - 1)) return;
      const follows = seen !== null && current === seen + 1;
      seen = current;
      if (!follows) return;
      const earned = [...present].flatMap(([guildId, people]) => creditVoice(guildId, people, now).map(([user, rewards]) => [guildId, user, rewards] as const));
      await Promise.all(earned.map(([guildId, user, rewards]) => give(guildId, user, rewards)));
    },
    async rank(actor, user) {
      const may = await mayView(actor);
      if (!may.ok) return may;
      const found = store.read((tx) => tx.levels.standing(actor.guildId, user));
      return ok(found ? view(found) : null);
    },
    async leaderboard(actor, { after, limit = 50 }) {
      const may = await mayView(actor);
      if (!may.ok) return may;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail({ module: 'levels', code: 'invalid', field: 'limit', problem: 'must be 1 to 100' });
      if (after !== undefined && !/^\d{1,15}$/.test(after)) return fail({ module: 'levels', code: 'invalid', field: 'after', problem: 'is not a place in the list' });
      // One more than asked for tells whether there is a further page.
      const rows = store.read((tx) => tx.levels.ranking(actor.guildId, Number(after ?? 0), limit + 1));
      const items = rows.slice(0, limit).map(view);
      return ok({ items, next: rows.length > limit ? String(items.at(-1)!.rank) : null });
    },
  };
}

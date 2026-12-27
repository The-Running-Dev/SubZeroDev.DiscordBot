import { type Actor, type ChannelId, fail, type GuildId, ok, type Result } from '../core/index.ts';
import type { ChannelView, DiscordClient, DiscordError, GuildView, MemberView } from '../discord/index.ts';

export type Capability = 'clearInPlace' | 'deleteThreads' | 'manageSettings';
export type DiscordPermission = 'viewChannel' | 'readMessageHistory' | 'manageMessages' | 'manageThreads' | 'connect' | 'manageServer';
export type AccessError = { module: 'access' } & (
  | { code: 'actorMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'botMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'notInServer' }
  /** Discord could not be asked, so the answer is not known. */
  | { code: 'cannotCheck' });

export interface Access {
  /** Asks Discord for the person's roles during the call. */
  check(actor: Actor, cap: Capability, channel?: ChannelId): Promise<Result<void, AccessError>>;
  checkBot(guild: GuildId, cap: Capability, channel?: ChannelId): Result<void, AccessError>;
  botLacks(guild: GuildId, cap: Capability, channel?: ChannelId): DiscordPermission[];
  /** Asks Discord, because what the bot remembers can be a moment behind. */
  checkBotFresh(guild: GuildId, cap: Capability, channel: ChannelId): Promise<Result<void, AccessError>>;
}

const administrator = 1n << 3n;
const bits: Record<DiscordPermission, bigint> = {
  manageServer: 1n << 5n, viewChannel: 1n << 10n, manageMessages: 1n << 13n, readMessageHistory: 1n << 16n, connect: 1n << 20n, manageThreads: 1n << 34n,
};
const everything = ~0n;

const needs: Record<Capability, readonly DiscordPermission[]> = {
  clearInPlace: ['manageMessages', 'viewChannel', 'readMessageHistory'],
  deleteThreads: ['manageThreads'],
  manageSettings: ['manageServer'],
};
/** The chat of a voice channel is closed to those who may not connect. Clearing a forum means deleting threads. */
export const needed = (cap: Capability, kind?: ChannelView['kind']): DiscordPermission[] =>
  [...needs[cap], ...(cap !== 'clearInPlace' ? [] : kind === 'voice' ? (['connect'] as const) : kind === 'forum' ? (['manageThreads'] as const) : [])];

/** The permissions a command needs before Discord shows it to someone. */
export const manageMessages = bits.manageMessages;

/** Follows the order Discord documents: server roles, then the channel's rules for everyone, for roles, for the member. */
export function permissionsOf(guild: Pick<GuildView, 'id' | 'ownerId' | 'roles'>, member: MemberView, channel: ChannelView | null, now: number): bigint {
  if (member.userId === guild.ownerId) return everything;
  let held = guild.roles.get(guild.id)?.permissions ?? 0n;
  for (const role of member.roleIds) held |= guild.roles.get(role)?.permissions ?? 0n;
  if (held & administrator) return everything;
  if (channel) {
    const everyone = channel.overwrites.find((o) => o.id === guild.id);
    if (everyone) held = (held & ~everyone.deny) | everyone.allow;
    let allow = 0n;
    let deny = 0n;
    for (const o of channel.overwrites) {
      if (o.subject !== 'role' || o.id === guild.id || !member.roleIds.includes(o.id)) continue;
      allow |= o.allow;
      deny |= o.deny;
    }
    held = (held & ~deny) | allow;
    const own = channel.overwrites.find((o) => o.subject === 'member' && o.id === member.userId);
    if (own) held = (held & ~own.deny) | own.allow;
  }
  if (member.timedOutUntil !== null && member.timedOutUntil > now) held &= bits.viewChannel | bits.readMessageHistory;
  return held;
}

export function createAccess(discord: Pick<DiscordClient, 'guild' | 'fetchMember' | 'freshChannel' | 'serverTime'>): Access {
  const missing = (cap: Capability, channel: ChannelView | null, held: bigint): DiscordPermission[] => needed(cap, channel?.kind).filter((p) => (held & bits[p]) === 0n);

  /** A channel that is not in the picture is treated as one where nothing is allowed. */
  function lacks(guild: GuildView, member: MemberView, cap: Capability, channelId: ChannelId | undefined): DiscordPermission[] {
    const channel = channelId === undefined ? null : guild.channels.get(channelId);
    if (channel === undefined) return needed(cap);
    return missing(cap, channel, permissionsOf(guild, member, channel, discord.serverTime()));
  }
  const asked = new Map<string, Promise<Result<MemberView, DiscordError>>>();
  /** Checks made at the same moment, as for a list of channels, share one question to Discord. */
  function memberNow({ guildId, userId }: Actor): Promise<Result<MemberView, DiscordError>> {
    const key = `${guildId}:${userId}`;
    const known = asked.get(key);
    if (known) return known;
    const answer = discord.fetchMember(guildId, userId);
    asked.set(key, answer);
    setImmediate(() => asked.delete(key));
    return answer;
  }

  const access: Access = {
    async check(actor, cap, channelId) {
      const member = await memberNow(actor);
      if (!member.ok) return fail({ module: 'access', code: member.error.code === 'notFound' ? 'notInServer' : 'cannotCheck' });
      // Read after the wait, so a role changed meanwhile is seen.
      const guild = discord.guild(actor.guildId);
      if (!guild?.available) return fail({ module: 'access', code: 'cannotCheck' });
      if (lacks(guild, member.value, cap, channelId).length === 0) return ok(undefined);
      return fail({ module: 'access', code: 'actorMissing', capability: cap, ...(channelId === undefined ? {} : { channelId }) });
    },
    checkBot(guildId, cap, channelId) {
      if (!discord.guild(guildId)?.available) return fail({ module: 'access', code: 'cannotCheck' });
      if (access.botLacks(guildId, cap, channelId).length === 0) return ok(undefined);
      return fail({ module: 'access', code: 'botMissing', capability: cap, ...(channelId === undefined ? {} : { channelId }) });
    },
    botLacks(guildId, cap, channelId) {
      const guild = discord.guild(guildId);
      return guild ? lacks(guild, guild.self, cap, channelId) : needed(cap);
    },
    async checkBotFresh(guildId, cap, channelId) {
      const fresh = await discord.freshChannel(guildId, channelId);
      const botMissing = fail({ module: 'access', code: 'botMissing', capability: cap, channelId } as const);
      if (!fresh.ok) return fresh.error.code === 'forbidden' ? botMissing : fail({ module: 'access', code: 'cannotCheck' });
      const guild = discord.guild(guildId);
      if (!guild?.available) return fail({ module: 'access', code: 'cannotCheck' });
      const { channel, roles, self } = fresh.value;
      const held = permissionsOf({ id: guildId, ownerId: guild.ownerId, roles }, self, channel, discord.serverTime());
      return missing(cap, channel, held).length === 0 ? ok(undefined) : botMissing;
    },
  };
  return access;
}

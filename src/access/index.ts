import { type Actor, type ChannelId, fail, type GuildId, type Millis, ok, type Result, type RoleId, type UserId } from '../core/index.ts';
import type { ChannelView, DiscordClient, DiscordError, GuildView, Lane, MemberView } from '../discord/index.ts';

/** `viewServer` is being a member; for a channel, being able to see it. */
export type Capability = 'clearInPlace' | 'deleteThreads' | 'recreateChannel' | 'manageSettings' | 'viewHistory' | 'viewServer' | 'warn' | 'timeout' | 'kick' | 'ban' | 'slowMode' | 'grantRoles' | 'post' | 'react';
export type DiscordPermission = 'viewChannel' | 'readMessageHistory' | 'manageMessages' | 'manageThreads' | 'manageChannels' | 'connect' | 'manageServer' | 'timeoutMembers' | 'kickMembers' | 'banMembers' | 'manageRoles' | 'addReactions' | 'sendMessages' | 'attachFiles';
export type AccessError = { module: 'access' } & (
  | { code: 'actorMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'botMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'notInServer' }
  /** The person acted on ranks as high as, or higher than, the one acting. */
  | { code: 'actorOutranked' }
  | { code: 'botOutranked' }
  /** The role is gone, is the one everyone has, or is managed by an integration. */
  | { code: 'roleNotGrantable'; roleId: RoleId }
  /** The server owner, the bot, or the one acting. */
  | { code: 'protectedMember' }
  /** Discord could not be asked, so the answer is not known. Before `until`, asking again does not help. */
  | { code: 'cannotCheck'; until?: Millis });

export interface Access {
  /** Asks Discord for the person's roles during the call. Work that nobody is waiting for gives its own `lane`. */
  check(actor: Actor, cap: Capability, channel?: ChannelId, lane?: Lane): Promise<Result<void, AccessError>>;
  checkBot(guild: GuildId, cap: Capability, channel?: ChannelId): Result<void, AccessError>;
  botLacks(guild: GuildId, cap: Capability, channel?: ChannelId): DiscordPermission[];
  /** Whether this person, and the bot, may act on that one. Someone who is not in the server passes. */
  /** `actor` leaves the bot's own rank out, for what asks nothing of Discord. Someone not in the server passes. */
  checkRank(actor: Actor, member: UserId, side?: 'both' | 'actor'): Promise<Result<void, AccessError>>;
  /** Whether this person may have these roles given to others: each ranks below them and below the bot, and no integration manages it. */
  checkGrantable(actor: Actor, roles: RoleId[]): Promise<Result<void, AccessError>>;
  /** Whether the bot can give this role now, from memory. */
  botCanGrant(guild: GuildId, role: RoleId): Result<void, AccessError>;
  /**
   * Whether the bot could give a new channel the same rules as this one. Discord lets a bot set only permissions it has itself in the whole server, and
   * Manage Permissions only as an administrator.
   */
  canCopyRules(guild: GuildId, channel: ChannelId): 'yes' | 'lacksPermissions' | 'needsAdministrator';
  /** Asks Discord, because what the bot remembers can be a moment behind. */
  checkBotFresh(guild: GuildId, cap: Capability, channel: ChannelId, lane?: Lane): Promise<Result<void, AccessError>>;
  /** Those of the candidates where the bot is and the person is a member, as far as Discord can be asked. */
  visibleGuilds(user: UserId, candidates: GuildId[]): Promise<GuildId[]>;
}

/** Everything the bot asks to be allowed when it is invited: what clearing needs, sending messages and files, Timeout, Kick and Ban Members, Manage Roles, and Add Reactions. */
export const invitePermissions = 1116961090646n;

const administrator = 1n << 3n;
/** For a whole server, the same permission is called Manage Roles. */
const managePermissions = 1n << 28n;
const bits: Record<DiscordPermission, bigint> = {
  manageChannels: 1n << 4n, manageServer: 1n << 5n, viewChannel: 1n << 10n, manageMessages: 1n << 13n, readMessageHistory: 1n << 16n, connect: 1n << 20n, manageThreads: 1n << 34n,
  timeoutMembers: 1n << 40n, kickMembers: 1n << 1n, banMembers: 1n << 2n,
  manageRoles: managePermissions, addReactions: 1n << 6n,
  sendMessages: 1n << 11n, attachFiles: 1n << 15n,
};
const everything = ~0n;
/** Timeout, Kick and Ban Members. Any one of them is enough to read what the bot has done. */
const moderates = (1n << 40n) | (1n << 1n) | (1n << 2n);

const needs: Record<Capability, readonly DiscordPermission[]> = {
  clearInPlace: ['manageMessages', 'viewChannel', 'readMessageHistory'],
  deleteThreads: ['manageThreads'],
  recreateChannel: ['viewChannel', 'manageChannels'],
  manageSettings: ['manageServer'],
  /** Or a permission to moderate members: see `moderates`. */
  viewHistory: ['manageServer'],
  viewServer: [],
  warn: ['timeoutMembers'],
  timeout: ['timeoutMembers'],
  kick: ['kickMembers'],
  ban: ['banMembers'],
  slowMode: ['viewChannel', 'manageChannels'],
  grantRoles: ['manageRoles'],
  /** Only ever asked of the bot, as `react` is. */
  post: ['viewChannel', 'sendMessages', 'attachFiles'],
  react: ['viewChannel', 'readMessageHistory', 'addReactions'],
};
/** Discord closes a voice channel to those who may not connect: its chat, and managing it. Clearing a forum means deleting threads. */
export const needed = (cap: Capability, kind?: ChannelView['kind']): DiscordPermission[] =>
  [
    ...needs[cap],
    ...(kind !== undefined && cap === 'viewServer' ? (['viewChannel'] as const) : []),
    ...(kind === 'voice' && (cap === 'clearInPlace' || cap === 'recreateChannel' || cap === 'slowMode' || cap === 'post' || cap === 'react') ? (['connect'] as const) : kind === 'forum' && cap === 'clearInPlace' ? (['manageThreads'] as const) : []),
  ];

/** The permissions a command needs before Discord shows it to someone. */
export const manageMessages = bits.manageMessages;
export const manageServer = bits.manageServer;
export const manageChannels = bits.manageChannels;
export const timeoutMembers = bits.timeoutMembers;
export const kickMembers = bits.kickMembers;
export const banMembers = bits.banMembers;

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

/** Why a role was not given, as a server's log says it. */
export function cannotGive(error: AccessError | DiscordError): string {
  if (error.code === 'botMissing') return 'I do not have Manage Roles';
  if (error.code === 'botOutranked') return 'The role ranks equal to or above mine';
  if (error.code === 'roleNotGrantable') return 'The role is gone or is managed by an integration';
  if (error.code === 'forbidden') return 'Discord says I may not give it';
  return error.code === 'notFound' ? 'The member or the role is gone' : 'Discord did not take it';
}

/** A role the bot could not give for its rank, whatever permissions it has. One that is gone or managed is another matter. */
export const outranksBot = (guild: GuildView, role: RoleId): boolean => !ungivable(guild, role) && guild.roles.get(role)!.position >= rankOf(guild, guild.self);

const cannotCheck = (error?: DiscordError) => fail({ module: 'access', code: 'cannotCheck', ...(error?.code === 'refusalsPaused' ? { until: error.until } : {}) } as const);

/** The position of the highest role the member has. */
const rankOf = (guild: Pick<GuildView, 'roles'>, member: MemberView): number => Math.max(0, ...member.roleIds.map((role) => guild.roles.get(role)?.position ?? 0));

/** A role nobody can give: one that is gone, the one everyone has, or one an integration manages. */
function ungivable(guild: GuildView, role: RoleId): boolean {
  const found = guild.roles.get(role);
  return found === undefined || found.managed || role === (guild.id as string);
}
const notGrantable = (roleId: RoleId) => fail({ module: 'access', code: 'roleNotGrantable', roleId } as const);
const botOutranked = () => fail({ module: 'access', code: 'botOutranked' } as const);

export function createAccess(discord: Pick<DiscordClient, 'guild' | 'fetchMember' | 'freshChannel' | 'serverTime'>): Access {
  const missing = (cap: Capability, channel: ChannelView | null, held: bigint): DiscordPermission[] =>
    cap === 'viewHistory' && (held & moderates) !== 0n ? [] : needed(cap, channel?.kind).filter((p) => (held & bits[p]) === 0n);

  /** A channel that is not in the picture is treated as one where nothing is allowed. */
  function lacks(guild: GuildView, member: MemberView, cap: Capability, channelId: ChannelId | undefined): DiscordPermission[] {
    const channel = channelId === undefined ? null : guild.channels.get(channelId);
    if (channel === undefined) return needed(cap, 'other');
    return missing(cap, channel, permissionsOf(guild, member, channel, discord.serverTime()));
  }
  const asked = new Map<string, Promise<Result<MemberView, DiscordError>>>();
  /** Checks made at the same moment, as for a list of channels, share one question to Discord. */
  function memberNow({ guildId, userId }: Actor, lane: Lane | undefined): Promise<Result<MemberView, DiscordError>> {
    const key = `${guildId}:${userId}:${lane}`;
    const known = asked.get(key);
    if (known) return known;
    const answer = discord.fetchMember(guildId, userId, lane);
    asked.set(key, answer);
    setImmediate(() => asked.delete(key));
    return answer;
  }

  const access: Access = {
    async visibleGuilds(userId, candidates) {
      const member = await Promise.all(candidates.map(async (guildId) => discord.guild(guildId) !== null && (await access.check({ guildId, userId, via: 'dashboard' }, 'viewServer')).ok));
      return candidates.filter((_, at) => member[at]);
    },
    async check(actor, cap, channelId, lane) {
      const member = await memberNow(actor, lane);
      if (!member.ok) return member.error.code === 'notFound' ? fail({ module: 'access', code: 'notInServer' }) : cannotCheck(member.error);
      // Read after the wait, so a role changed meanwhile is seen.
      const guild = discord.guild(actor.guildId);
      if (!guild?.available) return cannotCheck();
      if (lacks(guild, member.value, cap, channelId).length === 0) return ok(undefined);
      return fail({ module: 'access', code: 'actorMissing', capability: cap, ...(channelId === undefined ? {} : { channelId }) });
    },
    checkBot(guildId, cap, channelId) {
      if (!discord.guild(guildId)?.available) return cannotCheck();
      if (access.botLacks(guildId, cap, channelId).length === 0) return ok(undefined);
      return fail({ module: 'access', code: 'botMissing', capability: cap, ...(channelId === undefined ? {} : { channelId }) });
    },
    botLacks(guildId, cap, channelId) {
      const guild = discord.guild(guildId);
      return guild ? lacks(guild, guild.self, cap, channelId) : needed(cap);
    },
    async checkRank(actor, target, side = 'both') {
      const picture = discord.guild(actor.guildId);
      if (!picture?.available) return cannotCheck();
      if (target === actor.userId || target === picture.self.userId || target === picture.ownerId) return fail({ module: 'access', code: 'protectedMember' } as const);
      const [mine, theirs] = await Promise.all([memberNow(actor, undefined), discord.fetchMember(actor.guildId, target)]);
      if (!mine.ok) return mine.error.code === 'notFound' ? fail({ module: 'access', code: 'notInServer' } as const) : cannotCheck(mine.error);
      if (!theirs.ok) return theirs.error.code === 'notFound' ? ok(undefined) : cannotCheck(theirs.error);
      const guild = discord.guild(actor.guildId);
      if (!guild?.available) return cannotCheck();
      const rank = (member: MemberView): number => rankOf(guild, member);
      if (actor.userId !== guild.ownerId && rank(theirs.value) >= rank(mine.value)) return fail({ module: 'access', code: 'actorOutranked' } as const);
      return side === 'both' && rank(theirs.value) >= rank(guild.self) ? fail({ module: 'access', code: 'botOutranked' } as const) : ok(undefined);
    },
    async checkGrantable(actor, roles) {
      const allowed = await access.check(actor, 'grantRoles');
      if (!allowed.ok) return allowed;
      const bot = access.checkBot(actor.guildId, 'grantRoles');
      if (!bot.ok) return bot;
      const mine = await memberNow(actor, undefined);
      if (!mine.ok) return mine.error.code === 'notFound' ? fail({ module: 'access', code: 'notInServer' } as const) : cannotCheck(mine.error);
      const guild = discord.guild(actor.guildId);
      if (!guild?.available) return cannotCheck();
      for (const role of roles) {
        if (ungivable(guild, role)) return notGrantable(role);
        const position = guild.roles.get(role)!.position;
        if (actor.userId !== guild.ownerId && position >= rankOf(guild, mine.value)) return fail({ module: 'access', code: 'actorOutranked' } as const);
        if (position >= rankOf(guild, guild.self)) return botOutranked();
      }
      return ok(undefined);
    },
    botCanGrant(guildId, role) {
      const bot = access.checkBot(guildId, 'grantRoles');
      if (!bot.ok) return bot;
      const guild = discord.guild(guildId)!;
      if (ungivable(guild, role)) return notGrantable(role);
      return guild.roles.get(role)!.position >= rankOf(guild, guild.self) ? botOutranked() : ok(undefined);
    },
    canCopyRules(guildId, channelId) {
      const guild = discord.guild(guildId);
      const channel = guild?.channels.get(channelId);
      if (!guild || !channel) return 'lacksPermissions';
      const named = channel.overwrites.reduce((all, o) => all | o.allow | o.deny, 0n);
      const held = permissionsOf(guild, guild.self, null, discord.serverTime());
      if (held === everything) return 'yes';
      if (named & managePermissions) return 'needsAdministrator';
      return (named & ~held) === 0n ? 'yes' : 'lacksPermissions';
    },
    async checkBotFresh(guildId, cap, channelId, lane) {
      const fresh = await discord.freshChannel(guildId, channelId, lane);
      const botMissing = fail({ module: 'access', code: 'botMissing', capability: cap, channelId } as const);
      if (!fresh.ok) return fresh.error.code === 'forbidden' ? botMissing : cannotCheck(fresh.error);
      const guild = discord.guild(guildId);
      if (!guild?.available) return cannotCheck();
      const { channel, roles, self } = fresh.value;
      const held = permissionsOf({ id: guildId, ownerId: guild.ownerId, roles }, self, channel, discord.serverTime());
      return missing(cap, channel, held).length === 0 ? ok(undefined) : botMissing;
    },
  };
  return access;
}

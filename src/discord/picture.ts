import {
  type APIChannel, type APIGuild, type APIGuildMember, type APIOverwrite, type APIRole, type APIUser, ChannelType, GatewayDispatchEvents, type GatewayDispatchPayload,
  type GatewayGuildCreateDispatchData, GuildFeature, OverwriteType,
} from 'discord-api-types/v10';
import type { ChannelId, GuildId, Millis, RoleId, Snowflake, UserId } from '../core/index.ts';
import type { ChannelView, GuildView, MemberView, OverwriteView, RoleView, VoicePresence } from './views.ts';

interface GuildState extends GuildView { memberCount: number; channels: Map<ChannelId, ChannelView>; roles: Map<RoleId, RoleView>; /** Each active thread and the channel it is in. */ threads: Map<ChannelId, ChannelId> }

const kinds: Partial<Record<ChannelType, ChannelView['kind']>> = {
  [ChannelType.GuildText]: 'text', [ChannelType.GuildAnnouncement]: 'announcement', [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildVoice]: 'voice', [ChannelType.GuildCategory]: 'category',
};

const overwriteView = (o: APIOverwrite): OverwriteView => ({
  id: o.id as Snowflake, subject: o.type === OverwriteType.Role ? 'role' : 'member', allow: BigInt(o.allow), deny: BigInt(o.deny),
});
const roleView = (r: APIRole): RoleView => ({ id: r.id as RoleId, name: r.name, position: r.position, permissions: BigInt(r.permissions), managed: r.managed });
export const rolesView = (roles: APIRole[]): Map<RoleId, RoleView> => new Map(roles.map((r) => [r.id as RoleId, roleView(r)]));

/** Text, voice, stage, forum and media channels. */
const slowModeKinds = new Set([0, 2, 13, 15, 16]);

export function channelView(c: APIChannel): ChannelView {
  return {
    id: c.id as ChannelId, name: c.name ?? '', kind: kinds[c.type] ?? 'other',
    parentId: ('parent_id' in c ? (c.parent_id ?? null) : null) as ChannelId | null,
    position: 'position' in c ? c.position : 0,
    overwrites: 'permission_overwrites' in c ? (c.permission_overwrites ?? []).map(overwriteView) : [],
    slowModeSeconds: slowModeKinds.has(c.type) ? ('rate_limit_per_user' in c ? (c.rate_limit_per_user ?? 0) : 0) : null,
  };
}

type NamedChannels = Pick<GuildView, 'afkChannelId' | 'systemChannelId' | 'rulesChannelId' | 'updatesChannelId'>;
function namedChannels(g: Pick<APIGuild, 'features' | 'afk_channel_id' | 'system_channel_id' | 'rules_channel_id' | 'public_updates_channel_id'>): NamedChannels {
  const community = g.features.includes(GuildFeature.Community);
  return {
    afkChannelId: g.afk_channel_id as ChannelId | null, systemChannelId: g.system_channel_id as ChannelId | null,
    rulesChannelId: community ? (g.rules_channel_id as ChannelId | null) : null, updatesChannelId: community ? (g.public_updates_channel_id as ChannelId | null) : null,
  };
}

/** The name a person shows where a server's nickname is not known. */
export const userName = (user: Pick<APIUser, 'username' | 'global_name'>): string => user.global_name ?? user.username;

type MemberData = Pick<APIGuildMember, 'roles' | 'communication_disabled_until' | 'pending'> & { nick?: string | null; user?: APIUser };
export function memberView(userId: UserId, m: MemberData): MemberView {
  const until = m.communication_disabled_until;
  return {
    userId, displayName: m.nick ?? (m.user ? userName(m.user) : ''), isBot: m.user?.bot === true,
    roleIds: m.roles as RoleId[], pendingScreening: m.pending === true, timedOutUntil: until ? (Date.parse(until) as Millis) : null,
  };
}

/** What Discord has told the bot about its servers, kept current by events. */
export class Picture {
  readonly #guilds = new Map<GuildId, GuildState>();
  /** Which people are in which voice channel, by server. Bots are left out. */
  readonly #voice = new Map<GuildId, Map<UserId, ChannelId>>();
  #self = '0' as UserId;

  guild(id: GuildId): GuildView | null {
    return this.#guilds.get(id) ?? null;
  }

  /** Null for what is not a thread the bot was told of. */
  threadParent(id: GuildId, channel: ChannelId): ChannelId | null {
    return this.#guilds.get(id)?.threads.get(channel) ?? null;
  }

  #thread(guild: string | undefined, thread: APIChannel): void {
    const parent = 'parent_id' in thread ? thread.parent_id : null;
    if (parent) this.#guilds.get(guild as GuildId)?.threads.set(thread.id as ChannelId, parent as ChannelId);
  }

  #move(guildId: GuildId, userId: UserId, channelId: ChannelId | null): VoicePresence[] {
    const here = this.#voice.get(guildId) ?? new Map<UserId, ChannelId>();
    if ((here.get(userId) ?? null) === channelId) return [];
    this.#voice.set(guildId, here);
    if (channelId === null) here.delete(userId);
    else here.set(userId, channelId);
    return [{ guildId, userId, channelId }];
  }

  /** Puts these in place of who was known to be in the server's voice channels. */
  #moveAll(guildId: GuildId, now: Map<UserId, ChannelId>): VoicePresence[] {
    const gone = [...(this.#voice.get(guildId)?.keys() ?? [])].filter((user) => !now.has(user));
    return [...gone.flatMap((user) => this.#move(guildId, user, null)), ...[...now].flatMap(([user, channel]) => this.#move(guildId, user, channel))];
  }

  #voiceChanges(event: GatewayDispatchPayload): VoicePresence[] {
    switch (event.t) {
      // What a fresh session no longer knows of has to be told as left.
      case GatewayDispatchEvents.Ready:
        return [...this.#voice.keys()].flatMap((guild) => this.#moveAll(guild, new Map()));
      case GatewayDispatchEvents.GuildCreate: {
        if (event.d.unavailable) return [];
        // Discord sends the members who are in voice channels along with their places.
        const people = new Set(event.d.members.filter((m) => m.user.bot !== true).map((m) => m.user.id));
        const now = event.d.voice_states.flatMap((v) => (v.channel_id && people.has(v.user_id) ? [[v.user_id as UserId, v.channel_id as ChannelId] as const] : []));
        return this.#moveAll(event.d.id as GuildId, new Map(now));
      }
      case GatewayDispatchEvents.GuildDelete:
        return this.#moveAll(event.d.id as GuildId, new Map());
      case GatewayDispatchEvents.VoiceStateUpdate: {
        const { guild_id: guild, user_id: user, channel_id: channel, member } = event.d;
        if (guild === undefined || member?.user.bot === true) return [];
        return this.#move(guild as GuildId, user as UserId, channel as ChannelId | null);
      }
      default:
        return [];
    }
  }

  #add(data: GatewayGuildCreateDispatchData): void {
    const id = data.id as GuildId;
    const self = data.members.find((m) => m.user.id === this.#self);
    this.#guilds.set(id, {
      id, name: data.name, ownerId: data.owner_id as UserId, memberCount: data.member_count, available: true, ...namedChannels(data),
      channels: new Map(data.channels.map((c) => [c.id as ChannelId, channelView(c)])),
      roles: rolesView(data.roles),
      threads: new Map(data.threads.flatMap((t) => ('parent_id' in t && t.parent_id ? [[t.id as ChannelId, t.parent_id as ChannelId] as const] : []))),
      self: memberView(this.#self, self ?? { roles: [] }),
    });
  }

  /** Takes in an event and tells who has thereby moved between voice channels. */
  apply(event: GatewayDispatchPayload): VoicePresence[] {
    const moved = this.#voiceChanges(event);
    this.#update(event);
    return moved;
  }

  #update(event: GatewayDispatchPayload): void {
    switch (event.t) {
      case GatewayDispatchEvents.Ready:
        // A fresh session sends every server again; anything kept from before may be out of date.
        this.#guilds.clear();
        this.#self = event.d.user.id as UserId;
        return;
      case GatewayDispatchEvents.GuildCreate:
        if (!event.d.unavailable) this.#add(event.d);
        return;
      case GatewayDispatchEvents.GuildUpdate: {
        const guild = this.#guilds.get(event.d.id as GuildId);
        if (!guild) return;
        guild.name = event.d.name;
        guild.ownerId = event.d.owner_id as UserId;
        guild.roles = rolesView(event.d.roles);
        Object.assign(guild, namedChannels(event.d));
        return;
      }
      case GatewayDispatchEvents.GuildDelete: {
        const id = event.d.id as GuildId;
        const guild = this.#guilds.get(id);
        if (!event.d.unavailable) this.#guilds.delete(id);
        else if (guild) guild.available = false;
        return;
      }
      case GatewayDispatchEvents.ChannelCreate:
      case GatewayDispatchEvents.ChannelUpdate:
        this.#guilds.get(event.d.guild_id as GuildId)?.channels.set(event.d.id as ChannelId, channelView(event.d));
        return;
      case GatewayDispatchEvents.ChannelDelete:
        this.#guilds.get(event.d.guild_id as GuildId)?.channels.delete(event.d.id as ChannelId);
        return;
      case GatewayDispatchEvents.ThreadCreate:
      case GatewayDispatchEvents.ThreadUpdate:
        this.#thread(event.d.guild_id, event.d);
        return;
      case GatewayDispatchEvents.ThreadListSync:
        for (const thread of event.d.threads) this.#thread(event.d.guild_id, thread);
        return;
      case GatewayDispatchEvents.ThreadDelete:
        this.#guilds.get(event.d.guild_id as GuildId)?.threads.delete(event.d.id as ChannelId);
        return;
      case GatewayDispatchEvents.GuildRoleCreate:
      case GatewayDispatchEvents.GuildRoleUpdate:
        this.#guilds.get(event.d.guild_id as GuildId)?.roles.set(event.d.role.id as RoleId, roleView(event.d.role));
        return;
      case GatewayDispatchEvents.GuildRoleDelete:
        this.#guilds.get(event.d.guild_id as GuildId)?.roles.delete(event.d.role_id as RoleId);
        return;
      case GatewayDispatchEvents.GuildMemberAdd:
      case GatewayDispatchEvents.GuildMemberRemove: {
        const guild = this.#guilds.get(event.d.guild_id as GuildId);
        if (guild) guild.memberCount += event.t === GatewayDispatchEvents.GuildMemberAdd ? 1 : -1;
        return;
      }
      case GatewayDispatchEvents.GuildMemberUpdate: {
        const guild = this.#guilds.get(event.d.guild_id as GuildId);
        if (guild && event.d.user.id === this.#self) guild.self = memberView(this.#self, event.d);
        return;
      }
      default:
    }
  }
}

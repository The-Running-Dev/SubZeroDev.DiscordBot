import {
  type APIChannel, type APIGuildMember, type APIOverwrite, type APIRole, ChannelType, type GatewayDispatchPayload, GatewayDispatchEvents,
  type GatewayGuildCreateDispatchData, OverwriteType,
} from 'discord-api-types/v10';
import type { ChannelId, GuildId, Millis, RoleId, Snowflake, UserId } from '../core/index.ts';
import type { ChannelView, GuildView, MemberView, OverwriteView, RoleView } from './views.ts';

interface GuildState extends GuildView { channels: Map<ChannelId, ChannelView>; roles: Map<RoleId, RoleView> }

const kinds: Partial<Record<ChannelType, ChannelView['kind']>> = {
  [ChannelType.GuildText]: 'text', [ChannelType.GuildAnnouncement]: 'announcement', [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildVoice]: 'voice', [ChannelType.GuildCategory]: 'category',
};

const overwriteView = (o: APIOverwrite): OverwriteView => ({
  id: o.id as Snowflake, subject: o.type === OverwriteType.Role ? 'role' : 'member', allow: BigInt(o.allow), deny: BigInt(o.deny),
});
const roleView = (r: APIRole): RoleView => ({ id: r.id as RoleId, name: r.name, position: r.position, permissions: BigInt(r.permissions), managed: r.managed });
export const rolesView = (roles: APIRole[]): Map<RoleId, RoleView> => new Map(roles.map((r) => [r.id as RoleId, roleView(r)]));

export function channelView(c: APIChannel): ChannelView {
  return {
    id: c.id as ChannelId, name: c.name ?? '', kind: kinds[c.type] ?? 'other',
    parentId: ('parent_id' in c ? (c.parent_id ?? null) : null) as ChannelId | null,
    position: 'position' in c ? c.position : 0,
    overwrites: 'permission_overwrites' in c ? (c.permission_overwrites ?? []).map(overwriteView) : [],
  };
}

export function memberView(userId: UserId, m: Pick<APIGuildMember, 'roles' | 'communication_disabled_until'>): MemberView {
  const until = m.communication_disabled_until;
  return { userId, roleIds: m.roles as RoleId[], timedOutUntil: until ? (Date.parse(until) as Millis) : null };
}

/** What Discord has told the bot about its servers, kept current by events. */
export class Picture {
  readonly #guilds = new Map<GuildId, GuildState>();
  #self = '0' as UserId;

  guild(id: GuildId): GuildView | null {
    return this.#guilds.get(id) ?? null;
  }

  #add(data: GatewayGuildCreateDispatchData): void {
    const id = data.id as GuildId;
    const self = data.members.find((m) => m.user.id === this.#self);
    this.#guilds.set(id, {
      id, ownerId: data.owner_id as UserId, available: true,
      channels: new Map(data.channels.map((c) => [c.id as ChannelId, channelView(c)])),
      roles: rolesView(data.roles),
      self: memberView(this.#self, self ?? { roles: [] }),
    });
  }

  apply(event: GatewayDispatchPayload): void {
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
        guild.ownerId = event.d.owner_id as UserId;
        guild.roles = rolesView(event.d.roles);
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
      case GatewayDispatchEvents.GuildRoleCreate:
      case GatewayDispatchEvents.GuildRoleUpdate:
        this.#guilds.get(event.d.guild_id as GuildId)?.roles.set(event.d.role.id as RoleId, roleView(event.d.role));
        return;
      case GatewayDispatchEvents.GuildRoleDelete:
        this.#guilds.get(event.d.guild_id as GuildId)?.roles.delete(event.d.role_id as RoleId);
        return;
      case GatewayDispatchEvents.GuildMemberUpdate: {
        const guild = this.#guilds.get(event.d.guild_id as GuildId);
        if (guild && event.d.user.id === this.#self) guild.self = memberView(this.#self, event.d);
        return;
      }
      default:
    }
  }
}

import { type Access, type AccessError, type Capability, type DiscordPermission, outranksBot } from '../access/index.ts';
import { type Actor, type ChannelId, fail, ok, type Result, type RoleId } from '../core/index.ts';
import type { ChannelView, DiscordClient, GuildView } from '../discord/index.ts';
import type { Roles } from '../roles/index.ts';
import type { Feature, Settings } from '../settings/index.ts';

/** Something a feature that is on cannot do. */
export interface PermissionGap {
  feature: Feature;
  capability: Capability;
  missing: DiscordPermission[];
  /** Empty, with none hidden, when it is missing for the whole server. */
  channelIds: ChannelId[];
  /** How many more channels, ones the reader cannot see. */
  hiddenChannels: number;
  /** Roles set up for members that rank above the bot. */
  roleIds: RoleId[];
}

export interface ReportParts {
  access: Pick<Access, 'check' | 'botLacks'>;
  discord: Pick<DiscordClient, 'guild'>;
  settings: Pick<Settings, 'read'>;
  roles: Pick<Roles, 'listSelfRoles'>;
}

const clearable: ChannelView['kind'][] = ['text', 'announcement', 'forum', 'voice'];
const threaded: ChannelView['kind'][] = ['text', 'announcement', 'forum'];

export function createPermissionReport({ access, discord, settings, roles }: ReportParts): (actor: Actor) => Promise<Result<PermissionGap[], AccessError>> {
  return async (actor) => {
    const may = await access.check(actor, 'manageSettings');
    if (!may.ok) return may;
    const selfRoles = await roles.listSelfRoles(actor);
    if (!selfRoles.ok) return selfRoles;
    const guild = discord.guild(actor.guildId);
    if (!guild) return fail({ module: 'access', code: 'cannotCheck' } as const);
    const gaps = collect(guild, selfRoles.value);
    const named = [...new Set(gaps.flatMap((gap) => gap.channelIds))];
    const seen = await Promise.all(named.map((channel) => access.check(actor, 'viewServer', channel)));
    const visible = new Set(named.filter((_, at) => seen[at]?.ok));
    return ok(gaps.map((gap) => {
      const channelIds = gap.channelIds.filter((channel) => visible.has(channel));
      return { ...gap, channelIds, hiddenChannels: gap.channelIds.length - channelIds.length };
    }));
  };

  /** Everything that is missing, with every channel still named. */
  function collect(guild: GuildView, selfRoles: { channelId: ChannelId; style: string; onePick: boolean; options: { roleId: RoleId }[] }[]): PermissionGap[] {
    const gaps: PermissionGap[] = [];
    const gap = (feature: Feature, capability: Capability, missing: DiscordPermission[], channelIds: ChannelId[] = [], roleIds: RoleId[] = []) =>
      gaps.push({ feature, capability, missing, channelIds, hiddenChannels: 0, roleIds });
    const read = <F extends Feature>(feature: F) => settings.read(guild.id, feature);
    const channels = [...guild.channels.values()].sort((a, b) => a.position - b.position);
    const of = (kinds: ChannelView['kind'][]) => channels.filter((channel) => kinds.includes(channel.kind)).map((channel) => channel.id);

    /**
     * What is missing in these channels, those lacking the same put together. With `everywhere`, a permission that
     * every one of them lacks, and the server as a whole does not give, is missing for the whole server.
     */
    function inChannels(feature: Feature, capability: Capability, ids: ChannelId[], everywhere = false, only?: DiscordPermission[]): void {
      const lacking = new Map<DiscordPermission, ChannelId[]>();
      for (const id of new Set(ids)) {
        // One that has been deleted is not a matter of permissions.
        if (!guild.channels.has(id)) continue;
        for (const permission of access.botLacks(guild.id, capability, id)) {
          if (only && !only.includes(permission)) continue;
          lacking.set(permission, [...(lacking.get(permission) ?? []), id]);
        }
      }
      const inServer = everywhere ? access.botLacks(guild.id, capability) : [];
      const together = new Map<string, { missing: DiscordPermission[]; channelIds: ChannelId[] }>();
      for (const [permission, found] of lacking) {
        const whole = inServer.includes(permission) && found.length === ids.length;
        const channelIds = whole ? [] : found;
        const key = channelIds.join();
        const entry = together.get(key) ?? { missing: [], channelIds };
        entry.missing.push(permission);
        together.set(key, entry);
      }
      for (const { missing, channelIds } of together.values()) gap(feature, capability, missing, channelIds);
    }

    function inServer(feature: Feature, capability: Capability): void {
      const missing = access.botLacks(guild.id, capability);
      if (missing.length > 0) gap(feature, capability, missing);
    }

    /** Roles a feature gives to members. */
    function giving(feature: Feature, roleIds: RoleId[]): void {
      if (roleIds.length === 0) return;
      inServer(feature, 'grantRoles');
      // Asked of the ranks alone: whether the bot holds Manage Roles is said by the line above.
      const above = [...new Set(roleIds)].filter((role) => outranksBot(guild, role));
      if (above.length > 0) gap(feature, 'grantRoles', [], [], above);
    }

    const { logChannelId } = read('general').config;
    if (logChannelId !== null) inChannels('general', 'post', [logChannelId]);

    if (read('clearing').enabled) {
      inChannels('clearing', 'clearInPlace', of(clearable), true);
      inChannels('clearing', 'deleteThreads', of(threaded), true);
      inChannels('clearing', 'recreateChannel', of(clearable), true);
    }

    if (read('moderation').enabled) {
      for (const action of ['warn', 'timeout', 'kick', 'ban'] as const) inServer('moderation', action);
      const slowable = channels.filter((channel) => channel.slowModeSeconds !== null).map((channel) => channel.id);
      inChannels('moderation', 'slowMode', slowable, true);
    }

    for (const feature of ['welcome', 'goodbye'] as const) {
      const { enabled, config } = read(feature);
      if (enabled && config.channelId !== null) inChannels(feature, 'post', [config.channelId]);
    }

    const autoRoles = read('autoRoles');
    if (autoRoles.enabled) giving('autoRoles', autoRoles.config.roleIds);

    if (read('selfRoles').enabled) {
      const reactions = selfRoles.filter((one) => one.style === 'reactions');
      // A self-role message never carries a file.
      inChannels('selfRoles', 'post', selfRoles.map((one) => one.channelId), false, ['viewChannel', 'sendMessages', 'connect']);
      inChannels('selfRoles', 'react', reactions.map((one) => one.channelId));
      // To allow one pick, the bot takes the other reaction away.
      inChannels('selfRoles', 'clearInPlace', reactions.filter((one) => one.onePick).map((one) => one.channelId), false, ['manageMessages']);
      giving('selfRoles', selfRoles.flatMap((one) => one.options.map((option) => option.roleId)));
    }

    const levels = read('levels');
    if (levels.enabled) giving('levels', levels.config.rewards.map((reward) => reward.roleId));

    return gaps;
  }
}

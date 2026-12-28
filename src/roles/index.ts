import { type Access, type AccessError, cannotGive } from '../access/index.ts';
import { type GuildId, inFlight, type Log, type UserId } from '../core/index.ts';
import { type DiscordClient, type DiscordError, type DiscordEvents, fitMessage, type GuildView, type MemberView, type OutgoingMessage } from '../discord/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Settings } from '../settings/index.ts';
import { isNotWritable, type Store } from '../store/index.ts';
import { createSelfRoles, type SelfRoles } from './self-roles.ts';

export { longestLabel, longestSelfRoleText, mostSelfRoleMessages, mostSelfRoleOptions, type RolesError, type SelfRoleInput, type SelfRoles, type SelfRoleView } from './self-roles.ts';

export interface Roles extends SelfRoles {
  /** The welcome, and the roles unless the server's rules are still to be agreed to. */
  onMemberJoined(guild: GuildId, member: MemberView): Promise<void>;
  /** The goodbye. */
  onMemberLeft(left: DiscordEvents['memberLeft']): Promise<void>;
  onScreeningPassed(guild: GuildId, member: MemberView): Promise<void>;
  /** Null when nothing is under way that would put them in a server's log. */
  settling(user: UserId): Promise<unknown> | null;
}

type Greeting = 'welcome' | 'goodbye';
type Feature = Greeting | 'autoRoles' | 'selfRoles';
type Details = Parameters<Journal['add']>[2]['details'];

const anHour = 3_600_000;
const summaries: Record<Feature, string> = {
  welcome: 'A welcome could not be posted', goodbye: 'A goodbye could not be posted', autoRoles: 'An automatic role could not be given',
  selfRoles: 'A role a member chose could not be changed',
};

/** Filled in at once, so that nothing in a name is taken for a placeholder. */
const fill = (text: string, values: Record<string, string>): string => text.replace(/\{(member|server|count)\}/g, (_, name: string) => values[name]!);
/** A name as Discord shows it, with nothing in it read as formatting, a link or a mention. */
const asWritten = (name: string): string => name.replace(/[\\`*_~|<>[\]#]/g, '\\$&')
  // An invisible break before each slash keeps an address or an invite from becoming a link.
  .replace(/\//g, '\u200b/');

function cannotPost(error: DiscordError): string {
  if (error.code === 'forbidden') return 'I may not post in that channel';
  return error.code === 'notFound' ? 'The channel is gone' : 'Discord did not take it';
}

export function createRoles({ access, discord, settings, journal, store, log }: {
  access: Pick<Access, 'botCanGrant' | 'botLacks' | 'check' | 'checkGrantable'>; discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime' | 'fetchMember' | 'applicationId'>; settings: Pick<Settings, 'read'>; journal: Pick<Journal, 'add'>; store: Store; log: Log;
}): Roles {
  /** When a problem of each feature was last put in each server's log. */
  const noted = new Map<string, number>();

  /** Nothing is tried again, and a server's log gets one entry an hour for each feature. */
  function problem(guild: GuildId, feature: Feature, details: Details): void {
    const key = `${guild} ${feature}`;
    const now = discord.serverTime();
    if (now - (noted.get(key) ?? -anHour) < anHour) return;
    try {
      store.transaction((tx) => journal.add(tx, guild, { kind: 'problem', summary: summaries[feature], details }));
      noted.set(key, now);
    } catch (error) {
      if (!isNotWritable(error)) throw error;
      log('error', 'roles.notSaved', { problem: String(error) });
    }
  }

  async function greet(guild: GuildView, feature: Greeting, values: Record<string, string>, extra: Partial<OutgoingMessage>): Promise<void> {
    const { enabled, config } = settings.read(guild.id, feature);
    if (!enabled || config.channelId === null) return;
    const text = fill(config.text, { ...values, server: guild.name, count: String(guild.memberCount) });
    const posted = await discord.requests(guild.id, 'events', feature).post(config.channelId, { ...fitMessage(text), ...extra });
    if (!posted.ok) problem(guild.id, feature, { channel: config.channelId, cause: cannotPost(posted.error) });
  }

  const underway = inFlight();

  const give = (guild: GuildView, member: MemberView): Promise<void> => underway.during([member.userId], () => giveAll(guild, member));

  async function giveAll(guild: GuildView, member: MemberView): Promise<void> {
    const { enabled, config } = settings.read(guild.id, 'autoRoles');
    if (!enabled) return;
    for (const role of config.roleIds) {
      if (member.roleIds.includes(role)) continue;
      const failed = (error: AccessError | DiscordError): void =>
        problem(guild.id, 'autoRoles', { member: member.userId, role: guild.roles.get(role)?.name ?? null, cause: cannotGive(error) });
      // Asked first of what the bot remembers, because Discord counts what it refuses.
      const may = access.botCanGrant(guild.id, role);
      if (!may.ok) {
        failed(may.error);
        continue;
      }
      const given = await discord.requests(guild.id, 'events', 'autoRoles').addRole(member.userId, role, 'Automatic role for new members');
      if (!given.ok) failed(given.error);
    }
  }

  const selfRoles = createSelfRoles({
      access, discord, settings, store, log,
      failed: (guild, member, role, error) => problem(guild, 'selfRoles', { member, role: discord.guild(guild)?.roles.get(role)?.name ?? null, cause: cannotGive(error) }),
  });

  return {
    ...selfRoles,
    onChoice: (guild, user, message, options) => underway.during([user], () => selfRoles.onChoice(guild, user, message, options)),
    onReaction: (e) => underway.during([e.userId], () => selfRoles.onReaction(e)),
    settling: (user) => underway.settling(user),
    async onMemberJoined(guildId, member) {
      const guild = discord.guild(guildId);
      if (!guild) return;
      // Neither waits for the other, and a failure of one leaves the other as it is.
      await Promise.all([
        greet(guild, 'welcome', { member: `<@${member.userId}>` }, { mention: member.userId }),
        member.pendingScreening ? undefined : give(guild, member),
      ]);
    },
    async onMemberLeft({ guildId, displayName }) {
      const guild = discord.guild(guildId);
      if (guild) await greet(guild, 'goodbye', { member: asWritten(displayName) }, {});
    },
    async onScreeningPassed(guildId, member) {
      const guild = discord.guild(guildId);
      if (guild) await give(guild, member);
    },
  };
}

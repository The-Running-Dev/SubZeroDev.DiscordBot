import type { ChannelId, GuildId, MessageId, Millis, RoleId, Snowflake, UserId } from '../core/index.ts';

export type ClearableKind = 'text' | 'announcement' | 'forum' | 'voice';
export interface OverwriteView { id: Snowflake; subject: 'role' | 'member'; allow: bigint; deny: bigint }
export interface ChannelView { id: ChannelId; name: string; kind: ClearableKind | 'category' | 'other'; parentId: ChannelId | null; position: number; overwrites: OverwriteView[];
  /** Null: this kind of channel has no slow mode. */
  slowModeSeconds: number | null;
}
/** What a new channel needs to be like this one. `properties` are Discord's own fields for this kind of channel, such as the topic and the slow mode. */
export interface ChannelSnapshot { name: string; kind: ClearableKind; parentId: ChannelId | null; position: number; overwrites: OverwriteView[]; properties: Record<string, unknown> }
export interface RoleView { id: RoleId; name: string; position: number; permissions: bigint; managed: boolean }
export interface MemberView {
  userId: UserId;
  /** The nickname in this server, or else the name the person shows everywhere. */
  displayName: string;
  isBot: boolean; roleIds: RoleId[];
  /** Has not yet agreed to the server's rules where it asks for that. */
  pendingScreening: boolean;
  timedOutUntil: Millis | null;
}
/** `starter` is the line at the top of a thread that shows the message it began with. */
export interface MessageView {
  id: MessageId; pinned: boolean; deletable: boolean; starter: boolean;
  /** For a webhook, the webhook's ID. */
  authorId: UserId;
  /** A bot account, an app or a webhook. */
  fromBot: boolean;
}
export interface ThreadView {
  id: ChannelId; parentId: ChannelId; ownerId: UserId; createdAt: Millis; archived: boolean; locked: boolean;
  /** Only a post in a forum can be. */
  pinned: boolean;
  /** Discord may name a message here that was deleted since. */
  newestMessageId: MessageId | null;
}
export interface GuildView {
  id: GuildId; name: string; ownerId: UserId; memberCount: number; available: boolean;
  channels: ReadonlyMap<ChannelId, ChannelView>; roles: ReadonlyMap<RoleId, RoleView>; self: MemberView;
  /** Where people who fall silent in a voice channel are moved, and where Discord posts its own messages. */
  afkChannelId: ChannelId | null; systemChannelId: ChannelId | null;
  /** Only a Community server has these, and it cannot do without them. */
  rulesChannelId: ChannelId | null; updatesChannelId: ChannelId | null;
}

/** One channel and what decides the bot's rights there, as Discord has it now. */
export interface FreshChannel { channel: ChannelView; roles: ReadonlyMap<RoleId, RoleView>; self: MemberView }

export type DiscordError = { module: 'discord' } & (
  /** No usable answer. `mayHaveHappened` is true when the request may still have taken effect. */
  | { code: 'unavailable'; mayHaveHappened: boolean }
  /** The bot lacks a permission. */
  | { code: 'forbidden' }
  /** Something in the address is gone; Discord's own number says what, such as the message or its channel. */
  | { code: 'notFound'; discordCode: number }
  /** Discord refused for another reason; its own number says which. */
  | { code: 'rejected'; discordCode: number }
  | { code: 'badToken' }
  /** Discord refused so much that nothing is sent for this server, or for this kind of work, until then. */
  | { code: 'refusalsPaused'; until: Millis }
  /** Too much automatic work is waiting for this server already. */
  | { code: 'tooBusy' }
  /** An access that has to be switched on for the application is off. */
  | { code: 'accessNotEnabled'; which: 'serverMembers' });

/** Nothing is wrong with the request itself, so waiting can help. */
export const isPassing = ({ code }: DiscordError): boolean => code === 'unavailable' || code === 'badToken' || code === 'refusalsPaused' || code === 'tooBusy';

/**
 * At most 25 choices. The file is a text file. `needsFile` is on a choice that nobody can make without having seen the file:
 * where Discord refuses the file, the choice is left out and this text says why.
 */
export interface OutgoingMessage { text: string; /** The one person the message may notify; without it, nobody. */ mention?: UserId; file?: { name: string; text: string }; choices?: { id: string; label: string; danger?: boolean; needsFile?: string; /** A character, or a server's own as `<:name:id>`. */ emoji?: string }[];
  /** Offers the choices as a list to pick from instead of as buttons: the values picked are their IDs. */
  menu?: { id: string; one: boolean } }

/** The targets with each category replaced by what is in it, in the order Discord shows them. */
export function channelsOf(channels: ReadonlyMap<ChannelId, ChannelView> | undefined, targets: ChannelId[]): ChannelId[] {
  return [...new Set(targets.flatMap((id) => (channels?.get(id)?.kind !== 'category' ? id : [...channels.values()]
    .filter((c) => c.parentId === id)
    .sort((a, b) => Number(a.kind === 'voice') - Number(b.kind === 'voice') || a.position - b.position)
    .map((c) => c.id))))];
}

/** Where a person is now, or that they are in no voice channel. Never a bot. */
export interface VoicePresence { guildId: GuildId; userId: UserId; channelId: ChannelId | null }

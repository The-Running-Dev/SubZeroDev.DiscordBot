import type { ChannelId, GuildId, MessageId, Millis, RoleId, Snowflake, UserId } from '../core/index.ts';

export type ClearableKind = 'text' | 'announcement' | 'forum' | 'voice';
export interface OverwriteView { id: Snowflake; subject: 'role' | 'member'; allow: bigint; deny: bigint }
export interface ChannelView { id: ChannelId; name: string; kind: ClearableKind | 'category' | 'other'; parentId: ChannelId | null; position: number; overwrites: OverwriteView[] }
export interface RoleView { id: RoleId; name: string; position: number; permissions: bigint; managed: boolean }
export interface MemberView { userId: UserId; roleIds: RoleId[]; timedOutUntil: Millis | null }
export interface MessageView { id: MessageId; deletable: boolean }
export interface GuildView {
  id: GuildId; ownerId: UserId; available: boolean;
  channels: ReadonlyMap<ChannelId, ChannelView>; roles: ReadonlyMap<RoleId, RoleView>; self: MemberView;
}

export type DiscordError = { module: 'discord' } & (
  /** No usable answer. `mayHaveHappened` is true when the request may still have taken effect. */
  | { code: 'unavailable'; mayHaveHappened: boolean }
  /** The bot lacks a permission. */
  | { code: 'forbidden' }
  | { code: 'notFound' }
  /** Discord refused for another reason; its own number says which. */
  | { code: 'rejected'; discordCode: number }
  | { code: 'badToken' });

export interface OutgoingMessage { text: string; choices?: { id: string; label: string; danger?: boolean }[] }

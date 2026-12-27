import { type APIChannel, type APIGuildForumTag, ChannelFlags, ChannelType, OverwriteType } from 'discord-api-types/v10';
import { channelView } from './picture.ts';
import type { ChannelSnapshot, ClearableKind } from './views.ts';

const slowMode = 'rate_limit_per_user';
const threads = ['default_auto_archive_duration', 'default_thread_rate_limit_per_user'];
/** What Discord keeps for each kind, apart from its name, place and permissions, under the names it uses itself. */
const fields: Record<ClearableKind, readonly string[]> = {
  text: ['topic', 'nsfw', slowMode, ...threads],
  announcement: ['topic', 'nsfw', ...threads],
  forum: ['topic', 'nsfw', slowMode, ...threads, 'available_tags', 'default_reaction_emoji', 'default_sort_order', 'default_forum_layout', 'flags'],
  voice: ['nsfw', slowMode, 'bitrate', 'user_limit', 'rtc_region', 'video_quality_mode'],
};
const types: Record<ClearableKind, ChannelType> = {
  text: ChannelType.GuildText, announcement: ChannelType.GuildAnnouncement, forum: ChannelType.GuildForum, voice: ChannelType.GuildVoice,
};

/** Of the flags, only this one can be set. */
const ownFlags = (flags: unknown): number => Number(flags) & ChannelFlags.RequireTag;
/** Tags of a new forum get new IDs. */
const newTags = (tags: unknown): unknown => (tags as APIGuildForumTag[]).map(({ id: _, ...tag }) => tag);

export function snapshotOf(channel: APIChannel): ChannelSnapshot {
  const { name, kind, parentId, position, overwrites } = channelView(channel);
  if (kind === 'category' || kind === 'other') throw new Error('only a channel that can be cleared can be replaced');
  // Left out where Discord has no value, because it does not take back every empty one.
  const given = Object.entries(channel).filter(([key, value]) => fields[kind].includes(key) && value !== null && value !== undefined);
  const properties = Object.fromEntries(given.map(([key, value]): [string, unknown] => [key, key === 'flags' ? ownFlags(value) : key === 'available_tags' ? newTags(value) : value]));
  return { name, kind, parentId, position, overwrites, properties };
}

/** What to send to Discord for a new channel like the one in the snapshot. */
export const bodyOf = (like: ChannelSnapshot, name: string): Record<string, unknown> => ({
  ...like.properties, name, type: types[like.kind], position: like.position, parent_id: like.parentId,
  permission_overwrites: like.overwrites.map((o) => ({
    id: o.id, type: o.subject === 'role' ? OverwriteType.Role : OverwriteType.Member, allow: o.allow.toString(), deny: o.deny.toString(),
  })),
});

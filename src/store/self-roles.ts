import type { DatabaseSync } from 'node:sqlite';
import { type ChannelId, type EntityId, type GuildId, type MessageId, parseSnowflake, type RoleId, type Snowflake } from '../core/index.ts';

export interface SelfRoleRow {
  id: EntityId; guildId: GuildId; channelId: ChannelId;
  /** Null until it is posted. */
  messageId: MessageId | null;
  text: string; style: 'buttons' | 'menu' | 'reactions'; onePick: boolean;
  /** The posted message is gone. */
  missing: boolean;
  /** In the order they are shown. */
  options: { roleId: RoleId; label: string; emoji: string | null }[];
}

/** Only `roles` uses these. */
export interface SelfRoleQueries {
  insert(selfRole: SelfRoleRow): void;
  /** Saves everything but which server it is of. */
  update(selfRole: SelfRoleRow): void;
  get(guild: GuildId, id: EntityId): SelfRoleRow | null;
  byMessage(guild: GuildId, message: MessageId): SelfRoleRow | null;
  /** Oldest first. */
  list(guild: GuildId): SelfRoleRow[];
  count(guild: GuildId): number;
  /** Those that are posted in this channel and not missing. */
  countIn(guild: GuildId, channel: ChannelId): number;
  remove(guild: GuildId, id: EntityId): void;
  markMissing(guild: GuildId, message: MessageId): void;
  /** Moves them to the new channel, where their messages are not. */
  replaceChannel(guild: GuildId, from: ChannelId, to: ChannelId): void;
}

function readId(value: unknown): Snowflake {
  const id = typeof value === 'string' ? parseSnowflake(value) : null;
  if (id === null) throw new Error('a stored Discord ID is not valid');
  return id;
}

export function selfRoleQueries(db: DatabaseSync): SelfRoleQueries {
  const insert = db.prepare(`INSERT INTO self_role_message (id, guild_id, channel_id, message_id, text, style, one_pick, missing)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare('UPDATE self_role_message SET channel_id = ?, message_id = ?, text = ?, style = ?, one_pick = ?, missing = ? WHERE id = ?');
  const dropOptions = db.prepare('DELETE FROM self_role_option WHERE self_role_id = ?');
  const insertOption = db.prepare('INSERT INTO self_role_option (self_role_id, position, role_id, label, emoji) VALUES (?, ?, ?, ?, ?)');
  const selectOne = db.prepare('SELECT * FROM self_role_message WHERE guild_id = ? AND id = ?');
  const selectByMessage = db.prepare('SELECT * FROM self_role_message WHERE guild_id = ? AND message_id = ?');
  const selectList = db.prepare('SELECT * FROM self_role_message WHERE guild_id = ? ORDER BY id');
  const selectOptions = db.prepare('SELECT role_id, label, emoji FROM self_role_option WHERE self_role_id = ? ORDER BY position');
  const count = db.prepare('SELECT COUNT(*) AS n FROM self_role_message WHERE guild_id = ?');
  const countIn = db.prepare('SELECT COUNT(*) AS n FROM self_role_message WHERE guild_id = ? AND channel_id = ? AND message_id IS NOT NULL AND missing = 0');
  const remove = db.prepare('DELETE FROM self_role_message WHERE guild_id = ? AND id = ?');
  const markMissing = db.prepare('UPDATE self_role_message SET missing = 1 WHERE guild_id = ? AND message_id = ?');
  const replace = db.prepare('UPDATE self_role_message SET channel_id = ?3, missing = 1 WHERE guild_id = ?1 AND channel_id = ?2');

  const read = (row: Record<string, unknown>): SelfRoleRow => ({
    id: row.id as EntityId, guildId: readId(row.guild_id), channelId: readId(row.channel_id),
    messageId: row.message_id === null ? null : readId(row.message_id),
    text: row.text as string, style: row.style as SelfRoleRow['style'], onePick: row.one_pick === 1, missing: row.missing === 1,
    options: selectOptions.all(row.id as string).map((option) => ({
      roleId: readId(option.role_id), label: option.label as string, emoji: option.emoji as string | null,
    })),
  });

  const writeOptions = (s: SelfRoleRow): void => {
    dropOptions.run(s.id);
    for (const [position, option] of s.options.entries()) insertOption.run(s.id, position, option.roleId, option.label, option.emoji);
  };

  return {
    insert(s) {
      insert.run(s.id, s.guildId, s.channelId, s.messageId, s.text, s.style, s.onePick ? 1 : 0, s.missing ? 1 : 0);
      writeOptions(s);
    },
    update(s) {
      update.run(s.channelId, s.messageId, s.text, s.style, s.onePick ? 1 : 0, s.missing ? 1 : 0, s.id);
      writeOptions(s);
    },
    get(guild, id) {
      const row = selectOne.get(guild, id);
      return row ? read(row) : null;
    },
    byMessage(guild, message) {
      const row = selectByMessage.get(guild, message);
      return row ? read(row) : null;
    },
    list: (guild) => selectList.all(guild).map(read),
    count: (guild) => count.get(guild)!.n as number,
    countIn: (guild, channel) => countIn.get(guild, channel)!.n as number,
    remove(guild, id) {
      remove.run(guild, id);
    },
    markMissing(guild, message) {
      markMissing.run(guild, message);
    },
    replaceChannel(guild, from, to) {
      replace.run(guild, from, to);
    },
  };
}

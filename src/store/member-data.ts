import type { DatabaseSync } from 'node:sqlite';
import type { GuildId, UserId } from '../core/index.ts';

/** What one server holds about a person. `mentions` counts the other places where their ID also appears. */
export interface HeldData { guildId: GuildId; xp: number; warnings: number; punishments: number; mentions: number }

export interface MemberDataQueries {
  /** Every server that holds something, those the bot was removed from among them. */
  held(user: UserId): HeldData[];
}

export function memberDataQueries(db: DatabaseSync): MemberDataQueries {
  const all = db.prepare(`SELECT guild_id, sum(xp) AS xp, sum(warnings) AS warnings, sum(punishments) AS punishments, sum(mentions) AS mentions FROM (
      SELECT guild_id, xp, 0 AS warnings, 0 AS punishments, 0 AS mentions FROM member_xp WHERE user_id = ?1
      UNION ALL SELECT guild_id, 0, kind = 'warn', kind <> 'warn', 0 FROM moderation_action WHERE member_id = ?1
      UNION ALL SELECT guild_id, 0, 0, 0, 1 FROM moderation_action WHERE actor_id = ?1 OR voided_by = ?1
      UNION ALL SELECT guild_id, 0, 0, 0, 1 FROM pending_unban WHERE member_id = ?1
      UNION ALL SELECT guild_id, 0, 0, 0, 1 FROM schedule WHERE created_by = ?1
      UNION ALL SELECT guild_id, 0, 0, 0, 1 FROM clear WHERE requested_by = ?1 OR json_extract(filter, '$.authorId') = ?1
      UNION ALL SELECT guild_id, 0, 0, 0, 1 FROM log_entry
        WHERE ?1 IN (json_extract(details, '$.member'), json_extract(details, '$.actor'), json_extract(details, '$.author'))
    ) GROUP BY guild_id ORDER BY guild_id`);
  return {
    held: (user) => all.all(user).map((row) => ({
      guildId: row.guild_id as GuildId, xp: Number(row.xp), warnings: Number(row.warnings), punishments: Number(row.punishments), mentions: Number(row.mentions),
    })),
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { type GuildId, type Millis, parseSnowflake, type UserId } from '../core/index.ts';

export interface XpRow { userId: UserId; xp: number; rank: number }

export interface LevelQueries {
  /** Adds the XP unless a message was credited less than `cooldownMs` before this one. One step, so that no credit is lost. */
  creditMessage(guild: GuildId, user: UserId, amount: number, at: Millis, cooldownMs: number): void;
  /** Null for someone who has no XP here. */
  standing(guild: GuildId, user: UserId): XpRow | null;
  /** Those with XP, most first and then by member ID, after the given rank. */
  ranking(guild: GuildId, after: number, limit: number): XpRow[];
}

/** IDs are numbers that are stored as text, so the shorter one is the smaller. */
const order = 'xp DESC, length(user_id), user_id';

function readRow(row: Record<string, unknown>): XpRow {
  const userId = parseSnowflake(row.user_id as string);
  if (userId === null) throw new Error('A stored member ID is not one.');
  return { userId: userId as UserId, xp: row.xp as number, rank: row.rank as number };
}

export function levelQueries(db: DatabaseSync): LevelQueries {
  // A message that is as old as the last credit, or older, is one that was already counted or came late.
  const credit = db.prepare(`INSERT INTO member_xp (guild_id, user_id, xp, last_message_credit_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = xp + excluded.xp, last_message_credit_at = excluded.last_message_credit_at
    WHERE last_message_credit_at IS NULL OR excluded.last_message_credit_at - last_message_credit_at >= max(?, 1)`);
  const ranked = `SELECT user_id, xp, row_number() OVER (ORDER BY ${order}) AS rank FROM member_xp WHERE guild_id = ? AND xp > 0`;
  const one = db.prepare(`SELECT * FROM (${ranked}) WHERE user_id = ?`);
  const page = db.prepare(`SELECT * FROM (${ranked}) WHERE rank > ? ORDER BY rank LIMIT ?`);
  return {
    creditMessage(guild, user, amount, at, cooldownMs) {
      credit.run(guild, user, amount, at, cooldownMs);
    },
    standing(guild, user) {
      const row = one.get(guild, user);
      return row ? readRow(row) : null;
    },
    ranking: (guild, after, limit) => page.all(guild, after, limit).map(readRow),
  };
}

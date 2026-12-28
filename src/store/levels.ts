import type { DatabaseSync } from 'node:sqlite';
import { type GuildId, type Millis, parseSnowflake, type UserId } from '../core/index.ts';

export interface XpRow { userId: UserId; xp: number; rank: number }

export interface LevelQueries {
  /**
   * Adds the XP unless a message was credited less than `cooldownMs` before this one. One step, so that no credit is lost.
   * Answers the member's XP afterwards, or null if nothing was added.
   */
  creditMessage(guild: GuildId, user: UserId, amount: number, at: Millis, cooldownMs: number): number | null;
  /** Adds the XP of voice time and answers the member's XP afterwards. */
  creditVoice(guild: GuildId, user: UserId, amount: number): number;
  /** What a member has earned here, 0 for nothing. */
  /** Adds the change to what the member has, stopping at zero, and answers the new total. */
  correct(guild: GuildId, user: UserId, change: number): number;
  xp(guild: GuildId, user: UserId): number;
  eraseMember(user: UserId, guild: GuildId | null): void;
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
    WHERE last_message_credit_at IS NULL OR excluded.last_message_credit_at - last_message_credit_at >= max(?, 1) RETURNING xp`);
  const voice = db.prepare(`INSERT INTO member_xp (guild_id, user_id, xp) VALUES (?, ?, ?)
    ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = xp + excluded.xp RETURNING xp`);
  const correction = db.prepare(`INSERT INTO member_xp (guild_id, user_id, xp) VALUES (?, ?, max(0, ?))
    ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = max(0, xp + ?) RETURNING xp`);
  const total = db.prepare('SELECT xp FROM member_xp WHERE guild_id = ? AND user_id = ?');
  const ranked = `SELECT user_id, xp, row_number() OVER (ORDER BY ${order}) AS rank FROM member_xp WHERE guild_id = ? AND xp > 0`;
  const one = db.prepare(`SELECT * FROM (${ranked}) WHERE user_id = ?`);
  const page = db.prepare(`SELECT * FROM (${ranked}) WHERE rank > ? ORDER BY rank LIMIT ?`);
  const forget = db.prepare('DELETE FROM member_xp WHERE user_id = ?1 AND (?2 IS NULL OR guild_id = ?2)');
  return {
    eraseMember(user, guild) {
      forget.run(user, guild);
    },
    creditMessage(guild, user, amount, at, cooldownMs) {
      const row = credit.get(guild, user, amount, at, cooldownMs);
      return row ? (row.xp as number) : null;
    },
    creditVoice: (guild, user, amount) => voice.get(guild, user, amount)!.xp as number,
    correct: (guild, user, change) => correction.get(guild, user, change, change)!.xp as number,
    xp: (guild, user) => (total.get(guild, user)?.xp as number | undefined) ?? 0,
    standing(guild, user) {
      const row = one.get(guild, user);
      return row ? readRow(row) : null;
    },
    ranking: (guild, after, limit) => page.all(guild, after, limit).map(readRow),
  };
}

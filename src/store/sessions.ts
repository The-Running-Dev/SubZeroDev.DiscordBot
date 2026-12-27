import type { DatabaseSync } from 'node:sqlite';
import { type GuildId, type Millis, parseSnowflake, type UserId } from '../core/index.ts';

/** A dashboard session. `guildIds` are the servers the person was in when they signed in. */
export interface SessionRow { userId: UserId; guildIds: GuildId[]; expiresAt: Millis }

export interface SessionQueries {
  /** `tokenHash` stands for the token, which is never saved. */
  add(tokenHash: string, row: SessionRow): void;
  /** Null when there is none, and when what is saved makes no sense. */
  find(tokenHash: string): SessionRow | null;
  remove(tokenHash: string): void;
  /** Removes those that ended at this moment or before it. */
  removeExpired(now: Millis): void;
  removeUser(user: UserId): void;
}

const isIds = (value: unknown): value is GuildId[] => Array.isArray(value) && value.every((id) => typeof id === 'string' && parseSnowflake(id) !== null);

export function sessionQueries(db: DatabaseSync): SessionQueries {
  const insert = db.prepare('INSERT INTO dashboard_session (token_hash, user_id, guild_ids, expires_at) VALUES (?, ?, ?, ?)');
  const select = db.prepare('SELECT user_id, guild_ids, expires_at FROM dashboard_session WHERE token_hash = ?');
  const remove = db.prepare('DELETE FROM dashboard_session WHERE token_hash = ?');
  const removeExpired = db.prepare('DELETE FROM dashboard_session WHERE expires_at <= ?');
  const removeUser = db.prepare('DELETE FROM dashboard_session WHERE user_id = ?');
  return {
    add(tokenHash, { userId, guildIds, expiresAt }) {
      if (!isIds(guildIds)) throw new Error('a session was given something that is not a list of server IDs');
      insert.run(tokenHash, userId, JSON.stringify(guildIds), expiresAt);
    },
    find(tokenHash) {
      const row = select.get(tokenHash);
      if (!row) return null;
      let guildIds: unknown;
      try {
        guildIds = JSON.parse(row.guild_ids as string);
      } catch {
        return null;
      }
      return isIds(guildIds) ? { userId: row.user_id as UserId, guildIds, expiresAt: row.expires_at as Millis } : null;
    },
    remove(tokenHash) {
      remove.run(tokenHash);
    },
    removeExpired(now) {
      removeExpired.run(now);
    },
    removeUser(user) {
      removeUser.run(user);
    },
  };
}

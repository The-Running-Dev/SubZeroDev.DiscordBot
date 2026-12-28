import type { DatabaseSync } from 'node:sqlite';
import type { EntityId, GuildId, Millis, UserId } from '../core/index.ts';

/** A log entry. `details` is JSON, which only the journal reads. It is waiting to be posted while `nextAttemptAt` is not null. */
export interface LogRow { id: EntityId; guildId: GuildId; kind: string; summary: string; details: string; createdAt: Millis; postedAt: Millis | null; attempts: number; nextAttemptAt: Millis | null }

export interface LogQueries {
  /** Takes a person's ID out of the details, so that no later post or view names them. */
  eraseMember(user: UserId, guild: GuildId | null): void;
  insert(row: LogRow): void;
  /** Newest first, those older than `before` when one is given. */
  list(guild: GuildId, before: EntityId | null, limit: number): LogRow[];
  /** The servers that have an entry waiting to be posted. */
  waitingGuilds(): GuildId[];
  /** Null when the server has no entry waiting. */
  oldestWaiting(guild: GuildId): LogRow | null;
  posted(id: EntityId, at: Millis): void;
  /** Another attempt is due at `next`. */
  retry(id: EntityId, next: Millis): void;
  /** Leaves the entry unposted for good. */
  giveUp(id: EntityId): void;
  /** Removes those made before this moment. */
  prune(madeBefore: Millis): void;
}

export function logQueries(db: DatabaseSync): LogQueries {
  const columns = 'id, guild_id, kind, summary, details, created_at, posted_at, attempts, next_attempt_at';
  const insert = db.prepare(`INSERT INTO log_entry (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const newest = db.prepare(`SELECT ${columns} FROM log_entry WHERE guild_id = ? ORDER BY id DESC LIMIT ?`);
  const older = db.prepare(`SELECT ${columns} FROM log_entry WHERE guild_id = ? AND id < ? ORDER BY id DESC LIMIT ?`);
  const guilds = db.prepare('SELECT DISTINCT guild_id FROM log_entry WHERE next_attempt_at IS NOT NULL');
  const oldest = db.prepare(`SELECT ${columns} FROM log_entry WHERE guild_id = ? AND next_attempt_at IS NOT NULL ORDER BY id LIMIT 1`);
  const posted = db.prepare('UPDATE log_entry SET posted_at = ?, attempts = attempts + 1, next_attempt_at = NULL WHERE id = ?');
  const retry = db.prepare('UPDATE log_entry SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?');
  const giveUp = db.prepare('UPDATE log_entry SET next_attempt_at = NULL WHERE id = ?');
  const prune = db.prepare('DELETE FROM log_entry WHERE created_at < ?');
  const read = (row: Record<string, unknown>): LogRow => ({
    id: row.id as EntityId, guildId: row.guild_id as GuildId, kind: String(row.kind), summary: String(row.summary), details: String(row.details), createdAt: Number(row.created_at) as Millis,
    postedAt: row.posted_at === null ? null : Number(row.posted_at) as Millis, attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at) as Millis,
  });
  const erase = ['member', 'actor', 'author'].map((key) => db.prepare(
    `UPDATE log_entry SET details = json_replace(details, '$.${key}', NULL) WHERE json_extract(details, '$.${key}') = ?1 AND (?2 IS NULL OR guild_id = ?2)`,
  ));
  return {
    eraseMember(user, guild) {
      for (const statement of erase) statement.run(user, guild);
    },
    insert(row) {
      insert.run(row.id, row.guildId, row.kind, row.summary, row.details, row.createdAt, row.postedAt, row.attempts, row.nextAttemptAt);
    },
    list: (guild, before, limit) => (before === null ? newest.all(guild, limit) : older.all(guild, before, limit)).map(read),
    waitingGuilds: () => guilds.all().map((row) => row.guild_id as GuildId),
    oldestWaiting(guild) {
      const row = oldest.get(guild);
      return row ? read(row) : null;
    },
    posted(id, at) {
      posted.run(at, id);
    },
    retry(id, next) {
      retry.run(next, id);
    },
    giveUp(id) {
      giveUp.run(id);
    },
    prune(madeBefore) {
      prune.run(madeBefore);
    },
  };
}

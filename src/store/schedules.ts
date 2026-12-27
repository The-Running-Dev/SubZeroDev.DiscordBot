import type { DatabaseSync } from 'node:sqlite';
import { type ChannelId, type EntityId, type GuildId, type Millis, parseSnowflake, type Snowflake, type UserId } from '../core/index.ts';

/** How often, as `schedules` defines it: every so many hours, or chosen weekdays at a time. */
export type StoredRepeat = { kind: 'everyHours'; hours: number } | { kind: 'weekly'; days: number[]; time: string };

export interface ScheduleRow {
  id: EntityId; guildId: GuildId;
  /** Null for a wipe. */
  maxAgeMs: number | null; keepPinned: boolean; repeat: StoredRepeat;
  /** What "every so many hours" counts from. */
  anchorAt: Millis;
  heldByAdmin: boolean; heldFeatureOff: boolean; heldBotRemoved: boolean;
  /** Null exactly while something holds it. */
  nextDueAt: Millis | null; createdBy: UserId | null;
  /** In the order they were named. */
  targets: ChannelId[];
}

/** Only `schedules` uses these. */
export interface ScheduleQueries {
  insert(schedule: ScheduleRow): void;
  /** Saves what it clears, how, and when. */
  update(schedule: ScheduleRow): void;
  /** The channels it has known, of those that are in a category it names. */
  known(id: EntityId): Set<ChannelId>;
  addKnown(id: EntityId, channels: ChannelId[]): void;
  get(guild: GuildId, id: EntityId): ScheduleRow | null;
  /** Oldest first. */
  list(guild: GuildId): ScheduleRow[];
  /** The holds and the due time, which change together. */
  saveDue(schedule: ScheduleRow): void;
  remove(guild: GuildId, id: EntityId): boolean;
  /** Those due at this moment or before it, the longest waiting first. */
  due(now: Millis): ScheduleRow[];
  replaceChannel(guild: GuildId, from: ChannelId, to: ChannelId): void;
  /** Keeps the schedules and forgets who made them, in one server or in all. */
  forgetCreator(user: UserId, guild: GuildId | null): void;
  /** The latest clear a schedule started, while it is still recorded. */
  lastClear(id: EntityId): EntityId | null;
  /** `latestByMs` is how long ago the one that has waited longest was due, and 0 when none is past `lateBefore`. */
  health(now: Millis, lateBefore: Millis): { active: number; held: number; late: number; latestByMs: number };
}

function readRepeat(text: string): StoredRepeat {
  const value = JSON.parse(text) as Partial<{ kind: string; hours: unknown; days: unknown; time: unknown }> | null;
  const hours = value?.kind === 'everyHours' && Number.isInteger(value.hours) && (value.hours as number) >= 1;
  const weekly = value?.kind === 'weekly' && typeof value.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    && Array.isArray(value.days) && value.days.length > 0 && value.days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6);
  if (!hours && !weekly) throw new Error('schedule.repeat does not match its schema');
  return value as StoredRepeat;
}

function readId(value: unknown): Snowflake {
  const id = typeof value === 'string' ? parseSnowflake(value) : null;
  if (id === null) throw new Error('a stored Discord ID is not valid');
  return id;
}

export function scheduleQueries(db: DatabaseSync): ScheduleQueries {
  const insert = db.prepare(`INSERT INTO schedule (id, guild_id, max_age_ms, keep_pinned, repeat, anchor_at, held_by_admin, held_feature_off, held_bot_removed,
    next_due_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTarget = db.prepare('INSERT INTO schedule_target (schedule_id, channel_id) VALUES (?, ?)');
  const updateInput = db.prepare('UPDATE schedule SET max_age_ms = ?, keep_pinned = ?, repeat = ? WHERE id = ?');
  const dropTargets = db.prepare('DELETE FROM schedule_target WHERE schedule_id = ?');
  const selectKnown = db.prepare('SELECT channel_id FROM schedule_known WHERE schedule_id = ?');
  const insertKnown = db.prepare('INSERT OR IGNORE INTO schedule_known (schedule_id, channel_id) VALUES (?, ?)');
  // The channel a clear made in another's place is not one somebody added.
  const replaceKnown = db.prepare('UPDATE OR IGNORE schedule_known SET channel_id = ?3 WHERE channel_id = ?2 AND schedule_id IN (SELECT id FROM schedule WHERE guild_id = ?1)');
  const selectOne = db.prepare('SELECT * FROM schedule WHERE guild_id = ? AND id = ?');
  const selectList = db.prepare('SELECT * FROM schedule WHERE guild_id = ? ORDER BY id');
  const selectDue = db.prepare('SELECT * FROM schedule WHERE next_due_at <= ? ORDER BY next_due_at, id');
  const selectTargets = db.prepare('SELECT channel_id FROM schedule_target WHERE schedule_id = ? ORDER BY rowid');
  const updateDue = db.prepare('UPDATE schedule SET anchor_at = ?, held_by_admin = ?, held_feature_off = ?, held_bot_removed = ?, next_due_at = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM schedule WHERE guild_id = ? AND id = ?');
  // A schedule that already names the new channel keeps the one entry.
  const replace = db.prepare('UPDATE OR IGNORE schedule_target SET channel_id = ?3 WHERE channel_id = ?2 AND schedule_id IN (SELECT id FROM schedule WHERE guild_id = ?1)');
  const dropOld = db.prepare('DELETE FROM schedule_target WHERE channel_id = ?2 AND schedule_id IN (SELECT id FROM schedule WHERE guild_id = ?1)');
  const forget = db.prepare('UPDATE schedule SET created_by = NULL WHERE created_by = ?1 AND (?2 IS NULL OR guild_id = ?2)');
  const lastClear = db.prepare('SELECT id FROM clear WHERE schedule_id = ? ORDER BY id DESC LIMIT 1');
  const counts = db.prepare(`SELECT COUNT(next_due_at) AS active, COUNT(*) - COUNT(next_due_at) AS held,
    COUNT(CASE WHEN next_due_at < ?1 THEN 1 END) AS late, MIN(CASE WHEN next_due_at < ?1 THEN next_due_at END) AS oldest FROM schedule`);

  const read = (row: Record<string, unknown>): ScheduleRow => ({
    id: row.id as EntityId, guildId: readId(row.guild_id), maxAgeMs: row.max_age_ms as number | null, keepPinned: row.keep_pinned === 1,
    repeat: readRepeat(row.repeat as string), anchorAt: row.anchor_at as Millis,
    heldByAdmin: row.held_by_admin === 1, heldFeatureOff: row.held_feature_off === 1, heldBotRemoved: row.held_bot_removed === 1,
    nextDueAt: row.next_due_at as Millis | null, createdBy: row.created_by === null ? null : readId(row.created_by),
    targets: selectTargets.all(row.id as string).map((target) => readId(target.channel_id)),
  });

  const repeatOf = (s: ScheduleRow): string => {
    const repeat = JSON.stringify(s.repeat);
    readRepeat(repeat);
    return repeat;
  };

  return {
    insert(s) {
      const repeat = repeatOf(s);
      insert.run(s.id, s.guildId, s.maxAgeMs, s.keepPinned ? 1 : 0, repeat, s.anchorAt, s.heldByAdmin ? 1 : 0, s.heldFeatureOff ? 1 : 0, s.heldBotRemoved ? 1 : 0,
        s.nextDueAt, s.createdBy);
      for (const channel of s.targets) insertTarget.run(s.id, channel);
    },
    update(s) {
      updateInput.run(s.maxAgeMs, s.keepPinned ? 1 : 0, repeatOf(s), s.id);
      updateDue.run(s.anchorAt, s.heldByAdmin ? 1 : 0, s.heldFeatureOff ? 1 : 0, s.heldBotRemoved ? 1 : 0, s.nextDueAt, s.id);
      dropTargets.run(s.id);
      for (const channel of s.targets) insertTarget.run(s.id, channel);
    },
    known: (id) => new Set(selectKnown.all(id).map((row) => readId(row.channel_id))),
    addKnown(id, channels) {
      for (const channel of channels) insertKnown.run(id, channel);
    },
    get(guild, id) {
      const row = selectOne.get(guild, id);
      return row ? read(row) : null;
    },
    list: (guild) => selectList.all(guild).map(read),
    saveDue(s) {
      updateDue.run(s.anchorAt, s.heldByAdmin ? 1 : 0, s.heldFeatureOff ? 1 : 0, s.heldBotRemoved ? 1 : 0, s.nextDueAt, s.id);
    },
    remove: (guild, id) => remove.run(guild, id).changes > 0,
    due: (now) => selectDue.all(now).map(read),
    replaceChannel(guild, from, to) {
      replace.run(guild, from, to);
      dropOld.run(guild, from);
      replaceKnown.run(guild, from, to);
    },
    forgetCreator(user, guild) {
      forget.run(user, guild);
    },
    lastClear: (id) => (lastClear.get(id)?.id as EntityId | undefined) ?? null,
    health(now, lateBefore) {
      const row = counts.get(lateBefore) as Record<'active' | 'held' | 'late', number> & { oldest: number | null };
      return { active: row.active, held: row.held, late: row.late, latestByMs: row.oldest === null ? 0 : now - row.oldest };
    },
  };
}

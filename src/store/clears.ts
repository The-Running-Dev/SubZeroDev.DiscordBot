import type { DatabaseSync } from 'node:sqlite';
import { type ChannelId, type EntityId, type GuildId, type MessageId, type Millis, parseSnowflake, type Snowflake, type UserId } from '../core/index.ts';

export interface StoredFilter { keepPinned: boolean }
export type StoredFailure = { code: 'forbidden'; capability: 'clearInPlace' } | { code: 'rejected'; discordCode: number };
export type ClearStatus = 'queued' | 'running' | 'finished' | 'cancelled';
export type TargetState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface ClearRow {
  id: EntityId; guildId: GuildId; requestedBy: UserId | null; source: 'command' | 'dashboard' | 'schedule';
  method: 'inPlace' | 'recreate'; filter: StoredFilter; cutoffId: Snowflake; confirmation: 'confirmed' | 'skipped' | null;
  status: ClearStatus; createdAt: Millis; finishedAt: Millis | null;
}
export interface TargetRow {
  clearId: EntityId; position: number; channelId: ChannelId; channelName: string; kind: 'text' | 'announcement' | 'forum' | 'voice';
  state: TargetState; cursorId: MessageId | null; deleted: number; undeletable: number; countIsMinimum: boolean; failure: StoredFailure | null;
}

/** Only `clearing` uses these. */
export interface ClearQueries {
  insert(clear: ClearRow, targets: TargetRow[]): void;
  get(id: EntityId): { clear: ClearRow; targets: TargetRow[] } | null;
  /** The unfinished clear that holds this channel. */
  holding(channel: ChannelId): EntityId | null;
  unfinished(): EntityId[];
  saveTarget(target: TargetRow): void;
  setStatus(id: EntityId, status: ClearStatus, finishedAt: Millis | null): void;
}

function readFilter(text: string): StoredFilter {
  const value: unknown = JSON.parse(text);
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 1 && 'keepPinned' in value && typeof value.keepPinned === 'boolean') {
    return { keepPinned: value.keepPinned };
  }
  throw new Error('clear.filter does not match its schema');
}

function readFailure(text: string): StoredFailure {
  const value: unknown = JSON.parse(text);
  if (typeof value === 'object' && value !== null && 'code' in value) {
    if (value.code === 'forbidden' && 'capability' in value && value.capability === 'clearInPlace') return { code: 'forbidden', capability: 'clearInPlace' };
    if (value.code === 'rejected' && 'discordCode' in value && Number.isSafeInteger(value.discordCode)) return { code: 'rejected', discordCode: value.discordCode as number };
  }
  throw new Error('clear_target.failure does not match its schema');
}

function readId(value: unknown): Snowflake {
  const id = typeof value === 'string' ? parseSnowflake(value) : null;
  if (id === null) throw new Error('a stored Discord ID is not valid');
  return id;
}

/** Writes JSON only if it reads back, so a bad value never reaches the database. */
function write<T>(value: T, read: (text: string) => T): string {
  const text = JSON.stringify(value);
  read(text);
  return text;
}

export function clearQueries(db: DatabaseSync): ClearQueries {
  const insertClear = db.prepare(`INSERT INTO clear (id, guild_id, requested_by, source, method, filter, cutoff_id, confirmation, status, created_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTarget = db.prepare(`INSERT INTO clear_target (clear_id, position, channel_id, channel_name, kind, state, include_threads, cursor_id, deleted, undeletable, count_is_minimum, failure)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`);
  const selectClear = db.prepare('SELECT * FROM clear WHERE id = ?');
  const selectTargets = db.prepare('SELECT * FROM clear_target WHERE clear_id = ? ORDER BY position');
  const selectHolding = db.prepare(`SELECT clear_id FROM clear_target WHERE channel_id = ? AND state IN ('pending','running')`);
  const selectUnfinished = db.prepare(`SELECT id FROM clear WHERE status IN ('queued','running') ORDER BY id`);
  const updateTarget = db.prepare(`UPDATE clear_target SET state = ?, cursor_id = ?, deleted = ?, undeletable = ?, count_is_minimum = ?, failure = ?
    WHERE clear_id = ? AND position = ?`);
  const updateStatus = db.prepare('UPDATE clear SET status = ?, finished_at = ? WHERE id = ?');
  const failureText = (failure: StoredFailure | null): string | null => (failure === null ? null : write(failure, readFailure));

  return {
    insert(clear, targets) {
      insertClear.run(clear.id, clear.guildId, clear.requestedBy, clear.source, clear.method, write(clear.filter, readFilter), clear.cutoffId,
        clear.confirmation, clear.status, clear.createdAt, clear.finishedAt);
      for (const t of targets) {
        insertTarget.run(t.clearId, t.position, t.channelId, t.channelName, t.kind, t.state, t.cursorId, t.deleted, t.undeletable, t.countIsMinimum ? 1 : 0, failureText(t.failure));
      }
    },
    get(id) {
      const row = selectClear.get(id);
      if (row === undefined) return null;
      const clear: ClearRow = {
        id, guildId: readId(row.guild_id), requestedBy: row.requested_by === null ? null : readId(row.requested_by),
        source: row.source as ClearRow['source'], method: row.method as ClearRow['method'], filter: readFilter(row.filter as string),
        cutoffId: readId(row.cutoff_id), confirmation: row.confirmation as ClearRow['confirmation'], status: row.status as ClearStatus,
        createdAt: row.created_at as Millis, finishedAt: row.finished_at as Millis | null,
      };
      const targets = selectTargets.all(id).map((t): TargetRow => ({
        clearId: id, position: t.position as number, channelId: readId(t.channel_id), channelName: t.channel_name as string, kind: t.kind as TargetRow['kind'],
        state: t.state as TargetState, cursorId: t.cursor_id === null ? null : readId(t.cursor_id), deleted: t.deleted as number,
        undeletable: t.undeletable as number, countIsMinimum: t.count_is_minimum === 1, failure: t.failure === null ? null : readFailure(t.failure as string),
      }));
      return { clear, targets };
    },
    holding: (channel) => (selectHolding.get(channel)?.clear_id as EntityId | undefined) ?? null,
    unfinished: () => selectUnfinished.all().map((row) => row.id as EntityId),
    saveTarget(t) {
      updateTarget.run(t.state, t.cursorId, t.deleted, t.undeletable, t.countIsMinimum ? 1 : 0, failureText(t.failure), t.clearId, t.position);
    },
    setStatus(id, status, finishedAt) {
      updateStatus.run(status, finishedAt, id);
    },
  };
}

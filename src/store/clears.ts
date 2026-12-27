import type { DatabaseSync } from 'node:sqlite';
import { type ChannelId, type EntityId, type GuildId, type MessageId, type Millis, parseSnowflake, type Snowflake, type UserId } from '../core/index.ts';

/** Only messages that match all that is given are deleted. `before` and `after` leave out a message sent at exactly that moment. */
export interface StoredFilter {
  /** The newest that match the rest. */
  lastN?: number;
  authorId?: UserId; authorKind?: 'bots' | 'people'; before?: Millis; after?: Millis; keepPinned: boolean;
}
export type StoredFailure =
  | { code: 'forbidden'; capability: 'clearInPlace' | 'deleteThreads' }
  | { code: 'rejected'; discordCode: number }
  /** Not started within the hour after confirming. */
  | { code: 'expired' }
  /** When its turn came, the person who asked was no longer allowed to clear this channel. */
  | { code: 'requesterNotAllowed' };
export type ClearStatus = 'queued' | 'running' | 'finished' | 'cancelled';
export type TargetState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface ClearRow {
  id: EntityId; guildId: GuildId; requestedBy: UserId | null; source: 'command' | 'dashboard' | 'schedule';
  method: 'inPlace' | 'recreate'; filter: StoredFilter; cutoffId: Snowflake; confirmation: 'confirmed' | 'skipped' | null;
  status: ClearStatus; createdAt: Millis; cancelRequestedAt: Millis | null; finishedAt: Millis | null;
  /** The ordinary message that shows progress once the private reply cannot. */
  progressChannelId: ChannelId | null; progressMessageId: MessageId | null;
}
export interface TargetRow {
  clearId: EntityId; position: number; channelId: ChannelId; channelName: string; kind: 'text' | 'announcement' | 'forum' | 'voice';
  state: TargetState; phase: 'floor' | 'threads' | 'messages'; includeThreads: boolean;
  /** For "the newest N": the oldest message that may be deleted. Null while it is not known yet, and for every other clear. */
  floorId: MessageId | null;
  /** In the phase `threads` without a `threadId`, the last thread that was dealt with. Otherwise the last message. */
  cursorId: Snowflake | null;
  /** The thread that stays and whose messages are being deleted. */
  threadId: ChannelId | null;
  /** The bot opened that thread and has to archive it again. */
  threadReopened: boolean;
  deleted: number; threadsDeleted: number; threadsKept: number; undeletable: number; countIsMinimum: boolean; failure: StoredFailure | null;
}

/** Only `clearing` uses these. */
export interface ClearQueries {
  insert(clear: ClearRow, targets: TargetRow[]): void;
  get(id: EntityId): { clear: ClearRow; targets: TargetRow[] } | null;
  /** The unfinished clear that holds this channel. */
  holding(channel: ChannelId): EntityId | null;
  unfinished(): EntityId[];
  /** Ended, but the progress message was not yet removed or brought up to date. */
  unreported(): EntityId[];
  /** One server's clears, newest first, starting below `before`. */
  list(guild: GuildId, finished: boolean, before: EntityId | null, limit: number): EntityId[];
  saveTarget(target: TargetRow): void;
  setStatus(id: EntityId, status: ClearStatus, finishedAt: Millis | null): void;
  setProgress(id: EntityId, channel: ChannelId, message: MessageId | null): void;
  requestCancel(id: EntityId, at: Millis): void;
}

const filterParts: Record<keyof StoredFilter, (value: unknown) => boolean> = {
  lastN: (value) => Number.isSafeInteger(value) && (value as number) >= 1,
  authorId: (value) => typeof value === 'string' && parseSnowflake(value) !== null,
  authorKind: (value) => value === 'bots' || value === 'people',
  before: Number.isSafeInteger, after: Number.isSafeInteger,
  keepPinned: (value) => typeof value === 'boolean',
};
/** Anything unknown is an error, because leaving it out would delete more than was asked for. */
function readFilter(text: string): StoredFilter {
  const value: unknown = JSON.parse(text);
  const valid = typeof value === 'object' && value !== null && 'keepPinned' in value
    && Object.entries(value).every(([key, part]) => Object.hasOwn(filterParts, key) && filterParts[key as keyof StoredFilter](part));
  if (!valid) throw new Error('clear.filter does not match its schema');
  return value as StoredFilter;
}

function readFailure(text: string): StoredFailure {
  const value: unknown = JSON.parse(text);
  if (typeof value === 'object' && value !== null && 'code' in value) {
    if (value.code === 'forbidden' && 'capability' in value && (value.capability === 'clearInPlace' || value.capability === 'deleteThreads')) {
      return { code: 'forbidden', capability: value.capability };
    }
    if (value.code === 'rejected' && 'discordCode' in value && Number.isSafeInteger(value.discordCode)) return { code: 'rejected', discordCode: value.discordCode as number };
    if (value.code === 'expired' || value.code === 'requesterNotAllowed') return { code: value.code };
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
  const insertClear = db.prepare(`INSERT INTO clear (id, guild_id, requested_by, source, method, filter, cutoff_id, confirmation, status, created_at, cancel_requested_at, finished_at,
    progress_channel_id, progress_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTarget = db.prepare(`INSERT INTO clear_target (clear_id, position, channel_id, channel_name, kind, include_threads, state) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const selectClear = db.prepare('SELECT * FROM clear WHERE id = ?');
  const selectTargets = db.prepare('SELECT * FROM clear_target WHERE clear_id = ? ORDER BY position');
  const selectHolding = db.prepare(`SELECT clear_id FROM clear_target WHERE channel_id = ? AND state IN ('pending','running')`);
  const selectUnfinished = db.prepare(`SELECT id FROM clear WHERE status IN ('queued','running') ORDER BY id`);
  const selectUnreported = db.prepare('SELECT id FROM clear WHERE finished_at IS NOT NULL AND progress_message_id IS NOT NULL ORDER BY id');
  const selectList = db.prepare('SELECT id FROM clear WHERE guild_id = ? AND (finished_at IS NOT NULL) = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?');
  const updateTarget = db.prepare(`UPDATE clear_target SET state = ?, phase = ?, floor_id = ?, cursor_id = ?, thread_id = ?, thread_reopened = ?, deleted = ?, threads_deleted = ?,
    threads_kept = ?, undeletable = ?, count_is_minimum = ?, failure = ? WHERE clear_id = ? AND position = ?`);
  const updateStatus = db.prepare('UPDATE clear SET status = ?, finished_at = ? WHERE id = ?');
  const updateProgress = db.prepare('UPDATE clear SET progress_channel_id = ?, progress_message_id = ? WHERE id = ?');
  const updateCancel = db.prepare('UPDATE clear SET cancel_requested_at = ? WHERE id = ? AND cancel_requested_at IS NULL');
  const failureText = (failure: StoredFailure | null): string | null => (failure === null ? null : write(failure, readFailure));

  const saveTarget = (t: TargetRow): void => {
    updateTarget.run(t.state, t.phase, t.floorId, t.cursorId, t.threadId, t.threadReopened ? 1 : 0, t.deleted, t.threadsDeleted, t.threadsKept, t.undeletable,
      t.countIsMinimum ? 1 : 0, failureText(t.failure), t.clearId, t.position);
  };

  return {
    saveTarget,
    insert(clear, targets) {
      insertClear.run(clear.id, clear.guildId, clear.requestedBy, clear.source, clear.method, write(clear.filter, readFilter), clear.cutoffId,
        clear.confirmation, clear.status, clear.createdAt, clear.cancelRequestedAt, clear.finishedAt,
        clear.progressChannelId, clear.progressMessageId);
      for (const t of targets) {
        insertTarget.run(t.clearId, t.position, t.channelId, t.channelName, t.kind, t.includeThreads ? 1 : 0, t.state);
        saveTarget(t);
      }
    },
    get(id) {
      const row = selectClear.get(id);
      if (row === undefined) return null;
      const clear: ClearRow = {
        id, guildId: readId(row.guild_id), requestedBy: row.requested_by === null ? null : readId(row.requested_by),
        source: row.source as ClearRow['source'], method: row.method as ClearRow['method'], filter: readFilter(row.filter as string),
        cutoffId: readId(row.cutoff_id), confirmation: row.confirmation as ClearRow['confirmation'], status: row.status as ClearStatus,
        createdAt: row.created_at as Millis, cancelRequestedAt: row.cancel_requested_at as Millis | null, finishedAt: row.finished_at as Millis | null,
        progressChannelId: row.progress_channel_id === null ? null : readId(row.progress_channel_id),
        progressMessageId: row.progress_message_id === null ? null : readId(row.progress_message_id),
      };
      const targets = selectTargets.all(id).map((t): TargetRow => ({
        clearId: id, position: t.position as number, channelId: readId(t.channel_id), channelName: t.channel_name as string, kind: t.kind as TargetRow['kind'],
        // Without a phase it was made by a version that left threads alone.
        state: t.state as TargetState, phase: (t.phase ?? 'messages') as TargetRow['phase'], includeThreads: t.include_threads === 1,
        floorId: t.floor_id === null ? null : readId(t.floor_id),
        cursorId: t.cursor_id === null ? null : readId(t.cursor_id), threadId: t.thread_id === null ? null : readId(t.thread_id),
        threadReopened: t.thread_reopened === 1, deleted: t.deleted as number, threadsDeleted: t.threads_deleted as number, threadsKept: t.threads_kept as number,
        undeletable: t.undeletable as number, countIsMinimum: t.count_is_minimum === 1, failure: t.failure === null ? null : readFailure(t.failure as string),
      }));
      return { clear, targets };
    },
    holding: (channel) => (selectHolding.get(channel)?.clear_id as EntityId | undefined) ?? null,
    unfinished: () => selectUnfinished.all().map((row) => row.id as EntityId),
    unreported: () => selectUnreported.all().map((row) => row.id as EntityId),
    list: (guild, finished, before, limit) => selectList.all(guild, finished ? 1 : 0, before, before, limit).map((row) => row.id as EntityId),
    setStatus(id, status, finishedAt) {
      updateStatus.run(status, finishedAt, id);
    },
    setProgress(id, channel, message) {
      updateProgress.run(channel, message, id);
    },
    requestCancel(id, at) {
      updateCancel.run(at, id);
    },
  };
}

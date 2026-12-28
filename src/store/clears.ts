import type { DatabaseSync } from 'node:sqlite';
import { type ChannelId, type EntityId, type GuildId, type MessageId, type Millis, parseSnowflake, type Snowflake, type UserId } from '../core/index.ts';

/** Only messages that match all that is given are deleted. `before` and `after` leave out a message sent at exactly that moment. */
export interface StoredFilter {
  /** The newest that match the rest. */
  lastN?: number;
  authorId?: UserId | 'erased'; authorKind?: 'bots' | 'people'; before?: Millis; after?: Millis; keepPinned: boolean;
}
export type StoredFailure =
  | { code: 'forbidden'; capability: (typeof capabilities)[number] }
  | { code: 'rejected'; discordCode: number }
  /** The server has as many channels as Discord allows, so the new one could not be made. */
  | { code: 'channelLimit' }
  /** A Community server needs this channel, so Discord does not let anyone delete it. */
  | { code: 'protectedChannel' }
  /** Nothing was cleared, and the new channel could not be removed again. */
  | { code: 'spareChannelLeft'; channelId: ChannelId }
  /** Cleared, but the new channel could not be given its name and place. */
  | { code: 'temporaryNameLeft'; channelId: ChannelId }
  /** Cleared, but someone deleted the new channel. */
  | { code: 'replacementGone' }
  /** Clearing was turned off before the channel was done. */
  | { code: 'featureOff' }
  /** More than one channel carries the temporary name, so none of them was touched. */
  | { code: 'severalReplacements'; channelIds: ChannelId[] }
  /** Not started within the hour after confirming. */
  | { code: 'expired' }
  /** When its turn came, the person who asked was no longer allowed to clear this channel. */
  | { code: 'requesterNotAllowed' }
  /** The bot was removed from the server. */
  | { code: 'botRemoved' };
const capabilities = ['clearInPlace', 'deleteThreads', 'recreateChannel'] as const;
/** What a channel was like before it was replaced. */
export interface StoredSnapshot {
  name: string; kind: TargetRow['kind']; parentId: ChannelId | null; position: number;
  overwrites: { id: Snowflake; subject: 'role' | 'member'; allow: bigint; deny: bigint }[];
  /** The rest, as Discord sends it and takes it back. */
  properties: Record<string, unknown>;
}
export type ClearStatus = 'queued' | 'running' | 'finished' | 'cancelled';
export type TargetState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface ClearRow {
  id: EntityId; guildId: GuildId; requestedBy: UserId | null; source: 'command' | 'dashboard' | 'schedule';
  method: 'inPlace' | 'recreate'; filter: StoredFilter; cutoffId: Snowflake; confirmation: 'confirmed' | 'skipped' | null;
  /** The schedule that started it, while that one is there. */
  scheduleId: EntityId | null;
  status: ClearStatus; createdAt: Millis; cancelRequestedAt: Millis | null; finishedAt: Millis | null;
  /** The ordinary message that shows progress once the private reply cannot. */
  progressChannelId: ChannelId | null; progressMessageId: MessageId | null;
}
export interface TargetRow {
  clearId: EntityId; position: number; channelId: ChannelId; channelName: string; kind: 'text' | 'announcement' | 'forum' | 'voice';
  /**
   * To replace the channel: `create` makes the new one, `deleteOld` is saved just before the old one is deleted and cannot be stopped, and `finish`
   * gives the new one its name and place.
   */
  state: TargetState; phase: 'floor' | 'threads' | 'messages' | 'create' | 'deleteOld' | 'finish'; includeThreads: boolean;
  /** For "the newest N": the oldest message that may be deleted. Null while it is not known yet, and for every other clear. */
  floorId: MessageId | null;
  /** In the phase `threads` without a `threadId`, the last thread that was dealt with. Otherwise the last message. */
  cursorId: Snowflake | null;
  /** The thread that stays and whose messages are being deleted. */
  threadId: ChannelId | null;
  /** The bot opened that thread and has to archive it again. */
  threadReopened: boolean;
  deleted: number; threadsDeleted: number; threadsKept: number; undeletable: number; countIsMinimum: boolean; failure: StoredFailure | null;
  /** Kept until the target ends. */
  snapshot: StoredSnapshot | null;
  /** Part of the new channel's first name. With `createAfter`, the moment before it was made, this finds the channel after a crash. */
  temporaryTag: string | null; createAfter: Millis | null;
  replacementId: ChannelId | null;
}

/** Only `clearing` uses these. */
export interface ClearQueries {
  /** Removes those that ended before this moment, with their channels. */
  prune(endedBefore: Millis): void;
  insert(clear: ClearRow, targets: TargetRow[]): void;
  get(id: EntityId): { clear: ClearRow; targets: TargetRow[] } | null;
  /** The unfinished clear that is about this channel, or is making it. */
  holding(channel: ChannelId): EntityId | null;
  unfinished(): EntityId[];
  /** Ended, but the progress message was not yet removed or brought up to date. */
  unreported(): EntityId[];
  /** One server's clears, newest first, starting below `before`. */
  list(guild: GuildId, finished: boolean, before: EntityId | null, limit: number): EntityId[];
  /** An end is final: a channel that has ended is never changed again, and neither is the status of a clear that has. */
  saveTarget(target: TargetRow): void;
  setStatus(id: EntityId, status: ClearStatus, finishedAt: Millis | null): void;
  /** A person's ID goes from the clears that have ended. An unfinished one notes it, and loses it when it ends. */
  eraseMember(user: UserId, guild: GuildId | null): void;
  /** Only in the transaction that ends the clear: takes out the IDs that were noted, and answers them. */
  finishErasures(id: EntityId): UserId[];
  setProgress(id: EntityId, channel: ChannelId, message: MessageId | null): void;
  requestCancel(id: EntityId, at: Millis): void;
}

const filterParts: Record<keyof StoredFilter, (value: unknown) => boolean> = {
  lastN: (value) => Number.isSafeInteger(value) && (value as number) >= 1,
  authorId: (value) => value === 'erased' || (typeof value === 'string' && parseSnowflake(value) !== null),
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
    if (value.code === 'forbidden' && 'capability' in value) {
      const capability = capabilities.find((known) => known === value.capability);
      if (capability !== undefined) return { code: 'forbidden', capability };
    }
    if (value.code === 'rejected' && 'discordCode' in value && Number.isSafeInteger(value.discordCode)) return { code: 'rejected', discordCode: value.discordCode as number };
    if (value.code === 'expired' || value.code === 'requesterNotAllowed' || value.code === 'botRemoved' || value.code === 'channelLimit' || value.code === 'protectedChannel' || value.code === 'replacementGone' || value.code === 'featureOff') {
      return { code: value.code };
    }
    if ((value.code === 'spareChannelLeft' || value.code === 'temporaryNameLeft') && 'channelId' in value) return { code: value.code, channelId: readId(value.channelId) };
    if (value.code === 'severalReplacements' && 'channelIds' in value && Array.isArray(value.channelIds) && value.channelIds.length > 1) {
      return { code: 'severalReplacements', channelIds: value.channelIds.map(readId) };
    }
  }
  throw new Error('clear_target.failure does not match its schema');
}

function readId(value: unknown): Snowflake {
  const id = typeof value === 'string' ? parseSnowflake(value) : null;
  if (id === null) throw new Error('a stored Discord ID is not valid');
  return id;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isBits = (value: unknown): value is string => typeof value === 'string' && /^\d{1,20}$/.test(value);
const snapshotKinds: readonly unknown[] = ['text', 'announcement', 'forum', 'voice'] satisfies TargetRow['kind'][];
/** Strict, because the new channel is made from this and the old one is then deleted. */
function readSnapshot(text: string): StoredSnapshot {
  const value: unknown = JSON.parse(text);
  if (isRecord(value) && typeof value.name === 'string' && value.name !== '' && snapshotKinds.includes(value.kind) && Number.isSafeInteger(value.position)
    && Array.isArray(value.overwrites) && isRecord(value.properties)) {
    const overwrites = value.overwrites.map((o: unknown): StoredSnapshot['overwrites'][number] => {
      if (!isRecord(o) || (o.subject !== 'role' && o.subject !== 'member') || !isBits(o.allow) || !isBits(o.deny)) throw new Error('clear_target.snapshot does not match its schema');
      return { id: readId(o.id), subject: o.subject, allow: BigInt(o.allow), deny: BigInt(o.deny) };
    });
    return {
      name: value.name, kind: value.kind as StoredSnapshot['kind'], parentId: value.parentId === null ? null : readId(value.parentId), position: value.position as number,
      overwrites, properties: value.properties,
    };
  }
  throw new Error('clear_target.snapshot does not match its schema');
}

/** Writes JSON only if it reads back, so a bad value never reaches the database. */
function write<T>(value: T, read: (text: string) => T): string {
  const text = JSON.stringify(value, (_, part: unknown) => (typeof part === 'bigint' ? part.toString() : part));
  read(text);
  return text;
}

export function clearQueries(db: DatabaseSync): ClearQueries {
  const prune = db.prepare('DELETE FROM clear WHERE finished_at IS NOT NULL AND finished_at < ?');
  const insertClear = db.prepare(`INSERT INTO clear (id, guild_id, requested_by, source, method, filter, cutoff_id, confirmation, status, created_at, cancel_requested_at, finished_at,
    progress_channel_id, progress_message_id, schedule_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTarget = db.prepare(`INSERT INTO clear_target (clear_id, position, channel_id, channel_name, kind, include_threads, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')`);
  const selectClear = db.prepare('SELECT * FROM clear WHERE id = ?');
  const selectTargets = db.prepare('SELECT * FROM clear_target WHERE clear_id = ? ORDER BY position');
  const selectHolding = db.prepare(`SELECT clear_id FROM clear_target WHERE (channel_id = ?1 OR replacement_id = ?1) AND state IN ('pending','running')`);
  const selectUnfinished = db.prepare(`SELECT id FROM clear WHERE status IN ('queued','running') ORDER BY id`);
  const selectUnreported = db.prepare('SELECT id FROM clear WHERE finished_at IS NOT NULL AND progress_message_id IS NOT NULL ORDER BY id');
  const selectList = db.prepare('SELECT id FROM clear WHERE guild_id = ? AND (finished_at IS NOT NULL) = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?');
  const updateTarget = db.prepare(`UPDATE clear_target SET state = ?, phase = ?, floor_id = ?, cursor_id = ?, thread_id = ?, thread_reopened = ?, deleted = ?, threads_deleted = ?,
    threads_kept = ?, undeletable = ?, count_is_minimum = ?, failure = ?, snapshot = ?, temporary_tag = ?, create_after = ?, replacement_id = ? WHERE clear_id = ? AND position = ?
    AND state IN ('pending','running')`);
  const updateStatus = db.prepare('UPDATE clear SET status = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL');
  const updateProgress = db.prepare('UPDATE clear SET progress_channel_id = ?, progress_message_id = ? WHERE id = ?');
  const updateCancel = db.prepare('UPDATE clear SET cancel_requested_at = ? WHERE id = ? AND cancel_requested_at IS NULL');
  const failureText = (failure: StoredFailure | null): string | null => (failure === null ? null : write(failure, readFailure));

  const saveTarget = (t: TargetRow): void => {
    updateTarget.run(t.state, t.phase, t.floorId, t.cursorId, t.threadId, t.threadReopened ? 1 : 0, t.deleted, t.threadsDeleted, t.threadsKept, t.undeletable,
      t.countIsMinimum ? 1 : 0, failureText(t.failure), t.snapshot === null ? null : write(t.snapshot, readSnapshot), t.temporaryTag, t.createAfter, t.replacementId,
      t.clearId, t.position);
  };

  const theirs = "(requested_by = ?1 OR json_extract(filter, '$.authorId') = ?1) AND (?2 IS NULL OR guild_id = ?2)";
  const noteErasure = db.prepare(`UPDATE clear SET erase_on_finish = json_insert(coalesce(erase_on_finish, '[]'), '$[#]', ?1)
    WHERE finished_at IS NULL AND ${theirs} AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(erase_on_finish, '[]')) WHERE value = ?1)`);
  const blankRequester = db.prepare('UPDATE clear SET requested_by = NULL WHERE requested_by = ?1 AND (?2 IS NULL OR guild_id = ?2) AND finished_at IS NOT NULL');
  // The filter keeps naming an author, one that matches nobody: without it, it would read as broader than what was asked.
  const blankAuthor = db.prepare(`UPDATE clear SET filter = json_set(filter, '$.authorId', 'erased')
    WHERE json_extract(filter, '$.authorId') = ?1 AND (?2 IS NULL OR guild_id = ?2) AND finished_at IS NOT NULL`);
  const noted = db.prepare('SELECT erase_on_finish FROM clear WHERE id = ?');
  const blankOne = [
    'UPDATE clear SET requested_by = NULL WHERE id = ?1 AND requested_by = ?2',
    "UPDATE clear SET filter = json_set(filter, '$.authorId', 'erased') WHERE id = ?1 AND json_extract(filter, '$.authorId') = ?2",
  ].map((sql) => db.prepare(sql));
  const allNoted = db.prepare('UPDATE clear SET erase_on_finish = NULL WHERE id = ?');
  return {
    eraseMember(user, guild) {
      noteErasure.run(user, guild);
      blankRequester.run(user, guild);
      blankAuthor.run(user, guild);
    },
    finishErasures(id) {
      const text = noted.get(id)?.erase_on_finish;
      if (typeof text !== 'string') return [];
      const list: unknown = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error('clear.erase_on_finish does not match its schema');
      const users = list.map((value) => readId(value) as string as UserId);
      for (const user of users) for (const statement of blankOne) statement.run(id, user);
      allNoted.run(id);
      return users;
    },
    saveTarget,
    prune(endedBefore) {
      prune.run(endedBefore);
    },
    insert(clear, targets) {
      insertClear.run(clear.id, clear.guildId, clear.requestedBy, clear.source, clear.method, write(clear.filter, readFilter), clear.cutoffId,
        clear.confirmation, clear.status, clear.createdAt, clear.cancelRequestedAt, clear.finishedAt,
        clear.progressChannelId, clear.progressMessageId, clear.scheduleId);
      for (const t of targets) {
        insertTarget.run(t.clearId, t.position, t.channelId, t.channelName, t.kind, t.includeThreads ? 1 : 0);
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
        scheduleId: row.schedule_id as EntityId | null,
      };
      const targets = selectTargets.all(id).map((t): TargetRow => ({
        clearId: id, position: t.position as number, channelId: readId(t.channel_id), channelName: t.channel_name as string, kind: t.kind as TargetRow['kind'],
        // Without a phase it was made by a version that left threads alone.
        state: t.state as TargetState, phase: (t.phase ?? 'messages') as TargetRow['phase'], includeThreads: t.include_threads === 1,
        floorId: t.floor_id === null ? null : readId(t.floor_id),
        cursorId: t.cursor_id === null ? null : readId(t.cursor_id), threadId: t.thread_id === null ? null : readId(t.thread_id),
        threadReopened: t.thread_reopened === 1, deleted: t.deleted as number, threadsDeleted: t.threads_deleted as number, threadsKept: t.threads_kept as number,
        undeletable: t.undeletable as number, countIsMinimum: t.count_is_minimum === 1, failure: t.failure === null ? null : readFailure(t.failure as string),
        snapshot: t.snapshot === null ? null : readSnapshot(t.snapshot as string), temporaryTag: t.temporary_tag as string | null, createAfter: t.create_after as Millis | null,
        replacementId: t.replacement_id === null ? null : readId(t.replacement_id),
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

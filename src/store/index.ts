import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fail, type GuildId, type Millis, ok, type Result } from '../core/index.ts';
import { type ClearQueries, clearQueries } from './clears.ts';
import { copyBeforeUpgrade, databaseFile, isDamaged, lockFolder, removeOldCopies, sqliteCode } from './copies.ts';
import { type LevelQueries, levelQueries } from './levels.ts';
import { type MemberDataQueries, memberDataQueries } from './member-data.ts';
import { type LogQueries, logQueries } from './log.ts';
import { type ModerationQueries, moderationQueries } from './moderation.ts';
import { type ScheduleQueries, scheduleQueries } from './schedules.ts';
import { type SelfRoleQueries, selfRoleQueries } from './self-roles.ts';
import { upgrades } from './schema.ts';
import { type SessionQueries, sessionQueries } from './sessions.ts';
import { type SettingQueries, settingQueries } from './settings.ts';

export type { ClearRow, ClearStatus, StoredFailure, StoredFilter, StoredSnapshot, TargetRow, TargetState } from './clears.ts';

export { type BackupError, backUp, newestCopy } from './copies.ts';
export type { XpRow } from './levels.ts';
export type { HeldData } from './member-data.ts';
export type { LogRow } from './log.ts';
export type { ActionKind, ActionRow, ActionState, PendingUnban, StoredAction } from './moderation.ts';
export type { ScheduleRow, StoredRepeat } from './schedules.ts';
export type { SelfRoleRow } from './self-roles.ts';
export type { SessionRow } from './sessions.ts';
export type { SettingRow } from './settings.ts';

export type StoreError = { module: 'store' } & (
  | { code: 'alreadyOpen' } | { code: 'newerSchema'; found: number; supported: number }
  | { code: 'damaged' } | { code: 'upgradeFailed'; copyAt: string } | { code: 'notWritable' });

export interface Tx {
  guilds: {
    /** Makes sure there is a row that others can refer to; changes nothing about one that is there. */
    ensure(id: GuildId, at: Millis): void;
    /** Records a server the bot is in. One that had been removed gets its data back. */
    joined(id: GuildId, at: Millis): void;
    /** Keeps the moment of an earlier removal. A server that is not recorded stays so. */
    markRemoved(id: GuildId, at: Millis): void;
    /** All that are recorded and not removed. */
    present(): GuildId[];
    /** Deletes the servers removed at this moment or before it, with everything that belongs to them. Answers which. */
    deleteRemoved(before: Millis): GuildId[];
  };
  clears: ClearQueries;
  sessions: SessionQueries;
  settings: SettingQueries;
  log: LogQueries;
  schedules: ScheduleQueries;
  moderation: ModerationQueries;
  selfRoles: SelfRoleQueries;
  levels: LevelQueries;
  members: MemberDataQueries;
}

export interface Store {
  /** All or nothing. `work` must not wait on anything, and must never call Discord. Throws when saving fails: see `isNotWritable`. */
  transaction<T>(work: (tx: Tx) => T): T;
  /** For what only reads, which works while nothing can be saved. */
  read<T>(work: (tx: Tx) => T): T;
  /** Tries a real save. */
  writable(): boolean;
  /** Of the copies saved before upgrades, keeps the newest, and that one for 30 days. */
  removeOldCopies(now: Millis): void;
  close(): void;
}

/** SQLite's codes for: locked, read-only, disk error, disk full, cannot open. */
const cannotSave = new Set([5, 8, 10, 13, 14]);

/** Whether a transaction failed because the database cannot be written now, which passes, and not because of a bug. */
export function isNotWritable(problem: unknown): boolean {
  return cannotSave.has(sqliteCode(problem) ?? 0);
}

/** The version of the database file, read without changing the file or what a crash left beside it; 0 when there is none. */
function savedVersion(file: string): number {
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('PRAGMA user_version').get()?.user_version as number;
  } finally {
    db.close();
  }
}

/** `released` is every upgrade this version knows, oldest first; only tests give another list. */
export function openStore(dataDirectory: string, released: readonly string[] = upgrades): Result<Store, StoreError> {
  const locked = lockFolder(dataDirectory);
  if (!locked.ok) return locked;
  const file = databaseFile(dataDirectory);
  let db: DatabaseSync | undefined;
  const refuse = (error: StoreError): Result<Store, StoreError> => {
    db?.close();
    locked.value.release();
    return fail(error);
  };
  let copyAt: string | undefined;
  try {
    const found = savedVersion(file);
    if (found > released.length) return refuse({ module: 'store', code: 'newerSchema', found, supported: released.length });
    db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    if (found < released.length) {
      if (found > 0) copyAt = copyBeforeUpgrade(db, dataDirectory, found);
      // All of them or none, so that a failure leaves the version that was there.
      db.exec(`BEGIN IMMEDIATE; ${released.slice(found).join('\n')} PRAGMA user_version = ${released.length}; COMMIT;`);
    }
  } catch (problem) {
    if (copyAt !== undefined) return refuse({ module: 'store', code: 'upgradeFailed', copyAt });
    if (isDamaged(problem)) return refuse({ module: 'store', code: 'damaged' });
    // Copying before an upgrade also uses ordinary file calls, which fail with a system error.
    if (isNotWritable(problem) || (problem instanceof Error && 'syscall' in problem)) return refuse({ module: 'store', code: 'notWritable' });
    refuse({ module: 'store', code: 'notWritable' });
    throw problem;
  }
  const database = db;

  const guildInsert = database.prepare('INSERT INTO guild (id, joined_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING');
  const guildReturn = database.prepare('UPDATE guild SET removed_at = NULL WHERE id = ? AND removed_at IS NOT NULL');
  const guildRemove = database.prepare('UPDATE guild SET removed_at = ? WHERE id = ? AND removed_at IS NULL');
  const guildsPresent = database.prepare('SELECT id FROM guild WHERE removed_at IS NULL');
  const guildsDelete = database.prepare('DELETE FROM guild WHERE removed_at <= ? RETURNING id');
  const tx: Tx = {
    guilds: {
      ensure(id, at) {
        guildInsert.run(id, at);
      },
      joined(id, at) {
        guildInsert.run(id, at);
        guildReturn.run(id);
      },
      markRemoved(id, at) {
        guildRemove.run(at, id);
      },
      present: () => guildsPresent.all().map((row) => row.id as GuildId),
      deleteRemoved: (before) => guildsDelete.all(before).map((row) => row.id as GuildId),
    },
    clears: clearQueries(database),
    sessions: sessionQueries(database),
    settings: settingQueries(database),
    log: logQueries(database),
    schedules: scheduleQueries(database),
    moderation: moderationQueries(database),
    selfRoles: selfRoleQueries(database),
    levels: levelQueries(database),
    members: memberDataQueries(database),
  };
  const transaction = <T>(work: () => T, begin = 'BEGIN IMMEDIATE'): T => {
    database.exec(begin);
    try {
      const value = work();
      database.exec('COMMIT');
      return value;
    } catch (problem) {
      if (database.isTransaction) database.exec('ROLLBACK');
      throw problem;
    }
  };
  return ok({
    transaction: (work) => transaction(() => work(tx)),
    // Inside a change that is being made, it reads what that change has so far.
    read: (work) => (database.isTransaction ? work(tx) : transaction(() => work(tx), 'BEGIN')),
    writable() {
      try {
        transaction(() => database.exec(`PRAGMA user_version = ${released.length}`));
        return true;
      } catch (problem) {
        if (isNotWritable(problem)) return false;
        throw problem;
      }
    },
    removeOldCopies(now) {
      removeOldCopies(dataDirectory, now);
    },
    close() {
      database.close();
      locked.value.release();
    },
  });
}

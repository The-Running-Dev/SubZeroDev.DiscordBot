import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fail, type Millis, ok, type Result } from '../core/index.ts';

export const databaseFile = (dataDirectory: string): string => join(dataDirectory, 'bot.sqlite');

const kept = 30 * 24 * 60 * 60 * 1000;
/** `bot.v<database version>.<time in UTC>.sqlite`, with `-` in the time because `:` is not allowed in every file name. */
const copyName = /^bot\.v\d+\.(\d{4}-\d\d-\d\dT)(\d\d)-(\d\d)-(\d\d)Z\.sqlite$/;

/** SQLite's own reason, without the detail in the higher bits. */
export function sqliteCode(problem: unknown): number | null {
  return problem instanceof Error && 'errcode' in problem && typeof problem.errcode === 'number' ? problem.errcode & 0xff : null;
}
export const isDamaged = (problem: unknown): boolean => [11, 26].includes(sqliteCode(problem) ?? 0);

/** One whole copy of the database as it is at this moment, also while the bot is writing. The file appears only once it is complete and on the disk. */
function copyTo(db: DatabaseSync, path: string): void {
  const part = `${path}.part`;
  rmSync(part, { force: true });
  try {
    db.prepare('VACUUM INTO ?').run(part);
    const file = openSync(part, 'r+');
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(part, path);
  } catch (problem) {
    rmSync(part, { force: true });
    throw problem;
  }
}

/** Saves the database as it is before an upgrade, and says where. */
export function copyBeforeUpgrade(db: DatabaseSync, dataDirectory: string, version: number): string {
  const time = `${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
  const path = join(dataDirectory, `bot.v${version}.${time}.sqlite`);
  copyTo(db, path);
  return path;
}

/** The copies saved before upgrades, newest first. */
function savedCopies(dataDirectory: string): { path: string; at: number }[] {
  return readdirSync(dataDirectory).flatMap((name) => {
    const [, date, hour, minute, second] = copyName.exec(name) ?? [];
    return date === undefined ? [] : [{ path: join(dataDirectory, name), at: Date.parse(`${date}${hour}:${minute}:${second}Z`) }];
  }).sort((one, other) => other.at - one.at);
}

/** The copy to go back to when this version cannot open the database; null when there is none. */
export function newestCopy(dataDirectory: string): string | null {
  return savedCopies(dataDirectory)[0]?.path ?? null;
}

export function removeOldCopies(dataDirectory: string, now: Millis): void {
  for (const [index, copy] of savedCopies(dataDirectory).entries()) {
    if (index > 0 || now - copy.at > kept) rmSync(copy.path, { force: true });
  }
}

export type BackupError = { module: 'store'; code: 'noDatabase' | 'fileExists' | 'damaged' | 'notWritable' };

/** Saves a copy of the database to a new file. Works from another program, whether the bot is running or not. */
export function backUp(dataDirectory: string, path: string): Result<void, BackupError> {
  if (!existsSync(databaseFile(dataDirectory))) return fail({ module: 'store', code: 'noDatabase' });
  if (existsSync(path)) return fail({ module: 'store', code: 'fileExists' });
  try {
    const db = new DatabaseSync(databaseFile(dataDirectory), { readOnly: true, timeout: 5000 });
    try {
      copyTo(db, path);
    } finally {
      db.close();
    }
    return ok(undefined);
  } catch (problem) {
    return fail({ module: 'store', code: isDamaged(problem) ? 'damaged' : 'notWritable' });
  }
}

/**
 * Keeps a second program off the same data folder for as long as this one runs. The system lets go of the
 * lock when a program ends, however it ends. It is a file of its own so that a backup can still read the database.
 */
export function lockFolder(dataDirectory: string): Result<{ release(): void }, { module: 'store'; code: 'alreadyOpen' | 'notWritable' }> {
  let lock: DatabaseSync | undefined;
  try {
    mkdirSync(dataDirectory, { recursive: true });
    lock = new DatabaseSync(join(dataDirectory, 'bot.lock'));
    lock.exec('BEGIN EXCLUSIVE');
    const held = lock;
    return ok({ release: () => held.close() });
  } catch (problem) {
    lock?.close();
    return fail({ module: 'store', code: sqliteCode(problem) === 5 ? 'alreadyOpen' : 'notWritable' });
  }
}

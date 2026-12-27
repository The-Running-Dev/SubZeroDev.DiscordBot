import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fail, type GuildId, type Millis, ok, type Result } from '../core/index.ts';
import { type ClearQueries, clearQueries } from './clears.ts';
import { upgrades } from './schema.ts';

export type { ClearRow, ClearStatus, StoredFailure, StoredFilter, TargetRow, TargetState } from './clears.ts';

export type StoreError = { module: 'store' } & ({ code: 'newerSchema'; found: number; supported: number } | { code: 'damaged' } | { code: 'notWritable' });

export interface Tx {
  guilds: {
    /** Records a server the bot is in; keeps the first time it was seen. */
    ensure(id: GuildId, at: Millis): void;
  };
  clears: ClearQueries;
}

export interface Store {
  /** All or nothing. `work` must not wait on anything, and must never call Discord. */
  transaction<T>(work: (tx: Tx) => T): T;
  close(): void;
}

export function openStore(dataDirectory: string): Result<Store, StoreError> {
  let db: DatabaseSync;
  try {
    mkdirSync(dataDirectory, { recursive: true });
    db = new DatabaseSync(join(dataDirectory, 'bot.sqlite'), { enableForeignKeyConstraints: true });
  } catch {
    return fail({ module: 'store', code: 'notWritable' });
  }
  try {
    const found = db.prepare('PRAGMA user_version').get()?.user_version as number;
    if (found > upgrades.length) {
      db.close();
      return fail({ module: 'store', code: 'newerSchema', found, supported: upgrades.length });
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    for (const [index, sql] of upgrades.entries()) {
      if (index < found) continue;
      db.exec(`BEGIN IMMEDIATE; ${sql} PRAGMA user_version = ${index + 1}; COMMIT;`);
    }
  } catch (problem) {
    db.close();
    const text = problem instanceof Error ? problem.message : '';
    return fail({ module: 'store', code: /malformed|not a database/.test(text) ? 'damaged' : 'notWritable' });
  }

  const guildInsert = db.prepare('INSERT INTO guild (id, joined_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING');
  const tx: Tx = {
    guilds: {
      ensure(id, at) {
        guildInsert.run(id, at);
      },
    },
    clears: clearQueries(db),
  };
  return ok({
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = work(tx);
        db.exec('COMMIT');
        return value;
      } catch (problem) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw problem;
      }
    },
    close() {
      db.close();
    },
  });
}

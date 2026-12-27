import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Millis, Snowflake } from '../core/index.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { backUp, newestCopy, openStore, type Store } from './index.ts';
import { upgrades } from './schema.ts';

const guild = '9007199254740993' as Snowflake;
const at = 1_798_000_000_000 as Millis;
const day = 24 * 60 * 60 * 1000;
const working = [...upgrades, 'CREATE TABLE later (id TEXT PRIMARY KEY) STRICT;'];
const failing = [...upgrades, 'CREATE TABLE later (id TEXT PRIMARY KEY) STRICT;', 'INSERT INTO nowhere VALUES (1);'];

function open(path: string, released?: readonly string[]): Store {
  const opened = openStore(path, released);
  return opened.ok ? opened.value : assert.fail(opened.error.code);
}
/** A folder with a database of the released version, holding one server. */
function filled(t: TestContext): string {
  const { path } = dataFolder(t);
  const store = open(path);
  store.transaction((tx) => tx.guilds.ensure(guild, at));
  store.close();
  return path;
}
function look(file: string, sql: string): unknown {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.values(db.prepare(sql).get() ?? {})[0];
  } finally {
    db.close();
  }
}
const copies = (path: string): string[] => readdirSync(path).filter((name) => /^bot\.v/.test(name));

test('S3.5 a second program on the same data folder is refused, and the first goes on', (t) => {
  const { path } = dataFolder(t);
  const first = open(path);
  assert.deepEqual(openStore(path), { ok: false, error: { module: 'store', code: 'alreadyOpen' } });
  first.transaction((tx) => tx.guilds.ensure(guild, at));
  assert.equal(first.writable(), true);
  first.close();
  open(path).close();
});

test('S3.6 a newer database keeps every byte, also what a crash left beside it', (t) => {
  const source = dataFolder(t).path;
  const db = new DatabaseSync(join(source, 'bot.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 998; PRAGMA wal_checkpoint; PRAGMA user_version = 999; CREATE TABLE later (id TEXT);');
  const { path } = dataFolder(t);
  for (const name of ['bot.sqlite', 'bot.sqlite-wal']) copyFileSync(join(source, name), join(path, name));
  db.close();
  const read = (): Buffer[] => ['bot.sqlite', 'bot.sqlite-wal'].map((name) => readFileSync(join(path, name)));
  const before = read();
  assert.deepEqual(openStore(path), { ok: false, error: { module: 'store', code: 'newerSchema', found: 999, supported: upgrades.length } });
  assert.deepEqual(read(), before);
});

test('S3.6 an upgrade saves a copy of the database first', (t) => {
  const path = filled(t);
  assert.deepEqual(copies(path), [], 'a new database needs no copy');
  const store = open(path, working);
  store.close();
  assert.equal(look(join(path, 'bot.sqlite'), 'PRAGMA user_version'), working.length);
  const [copy = assert.fail('no copy')] = copies(path);
  assert.equal(copies(path).length, 1);
  assert.equal(newestCopy(path), join(path, copy));
  assert.equal(look(join(path, copy), 'PRAGMA user_version'), upgrades.length);
  assert.equal(look(join(path, copy), 'PRAGMA integrity_check'), 'ok');
  assert.equal(look(join(path, copy), 'SELECT id FROM guild'), guild);
  open(path, working).close();
  assert.equal(copies(path).length, 1, 'an ordinary start saves no copy');
});

test('S3.6 a failed upgrade leaves the database as it was and says where the copy is', (t) => {
  const path = filled(t);
  const refused = openStore(path, failing);
  const [copy = assert.fail('no copy')] = copies(path);
  assert.deepEqual(refused, { ok: false, error: { module: 'store', code: 'upgradeFailed', copyAt: join(path, copy) } });
  assert.equal(look(join(path, 'bot.sqlite'), 'PRAGMA user_version'), upgrades.length);
  assert.equal(look(join(path, 'bot.sqlite'), "SELECT count(*) FROM sqlite_schema WHERE name = 'later'"), 0);
  assert.equal(look(join(path, 'bot.sqlite'), 'SELECT id FROM guild'), guild);
  open(path).close();
});

test('S3.7 a copy from before an upgrade is kept for 30 days, and only the newest', (t) => {
  const { path, closeFirst } = dataFolder(t);
  const store = open(path);
  closeFirst(() => store.close());
  const aged = (days: number): string => `bot.v1.${new Date(at - days * day).toISOString().slice(0, 19).replaceAll(':', '-')}Z.sqlite`;
  const save = (...names: string[]): void => {
    for (const name of names) writeFileSync(join(path, name), 'copy');
  };
  save(aged(31));
  store.removeOldCopies(at);
  assert.deepEqual(copies(path), []);
  save(aged(29), 'my-own-backup.sqlite', 'bot.v1.mine.sqlite');
  store.removeOldCopies(at);
  assert.deepEqual(copies(path).sort(), [aged(29), 'bot.v1.mine.sqlite'].sort());
  save(aged(3), aged(5));
  store.removeOldCopies(at);
  assert.deepEqual(copies(path).sort(), [aged(3), 'bot.v1.mine.sqlite'].sort());
  assert.ok(existsSync(join(path, 'my-own-backup.sqlite')));
});

test('S3.4 a backup of a database in use is whole, and a bot starts from it', (t) => {
  const { path, closeFirst } = dataFolder(t);
  const store = open(path);
  closeFirst(() => store.close());
  store.transaction((tx) => tx.guilds.ensure(guild, at));
  const target = join(path, 'saved.sqlite');
  assert.deepEqual(backUp(path, target), { ok: true, value: undefined });
  assert.equal(look(target, 'PRAGMA integrity_check'), 'ok');
  assert.deepEqual(backUp(path, target), { ok: false, error: { module: 'store', code: 'fileExists' } });
  assert.deepEqual(readdirSync(path).filter((name) => name.endsWith('.part')), []);

  const other = join(path, 'other');
  mkdirSync(other);
  renameSync(target, join(other, 'bot.sqlite'));
  open(other).close();
  assert.equal(look(join(other, 'bot.sqlite'), 'SELECT id FROM guild'), guild);
});

test('S3.4 a backup says why it could not be made', (t) => {
  const { path } = dataFolder(t);
  assert.deepEqual(backUp(path, join(path, 'saved.sqlite')), { ok: false, error: { module: 'store', code: 'noDatabase' } });
  open(path).close();
  assert.deepEqual(backUp(path, join(path, 'missing', 'saved.sqlite')), { ok: false, error: { module: 'store', code: 'notWritable' } });
  assert.equal(existsSync(join(path, 'saved.sqlite')), false);
});

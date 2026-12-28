import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStore } from '../store/index.ts';
import { upgrades } from '../store/schema.ts';
import { begin } from '../testing/bot.ts';

/** A database made by the build of S11 (commit ac5ce76): settings, a log channel, a finished clear and one cut off by a stop. */
const fromS11 = readFileSync(new URL('../testing/fixtures/s11.sql', import.meta.url), 'utf8');

/** Every row of every table, in the columns that S11 had. */
function contents(path: string, columns?: Map<string, string[]>): { version: number; columns: Map<string, string[]>; rows: Map<string, unknown[]> } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const found = columns ?? new Map((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
      .map(({ name }) => [name, (db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all() as { name: string }[]).map((c) => c.name)]));
    const rows = new Map([...found].map(([table, names]) => [table, db.prepare(`SELECT ${names.join(', ')} FROM ${table} ORDER BY ${names.join(', ')}`).all()]));
    return { version: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, columns: found, rows };
  } finally {
    db.close();
  }
}

test('S28.6: the upgrade by itself changes no value that S11 wrote', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'bot-test-upgrade-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'bot.sqlite');
  const made = new DatabaseSync(file);
  made.exec(fromS11);
  made.close();
  const before = contents(file);

  const opened = openStore(folder);
  assert.ok(opened.ok);
  opened.value.close();
  const after = contents(file, before.columns);
  assert.equal(after.version, upgrades.length);
  assert.deepEqual(after.rows, before.rows);
});

test('S28.6: a database from the S11 build opens with its settings and clears, and the copy from before is as it was', async (t) => {
  const { discord, folder, stop, start, ask } = await begin(t);
  await stop();
  const file = join(folder.path, 'bot.sqlite');
  for (const name of readdirSync(folder.path).filter((n) => n.startsWith('bot.'))) rmSync(join(folder.path, name), { force: true });
  const made = new DatabaseSync(file);
  made.exec(fromS11);
  made.close();
  const before = contents(file);
  assert.ok(before.version < upgrades.length);
  assert.equal(before.rows.get('clear')?.length, 2);

  await start();
  const copy = readdirSync(folder.path).find((name) => name.startsWith(`bot.v${before.version}.`));
  assert.ok(copy, 'a copy from before the upgrade');
  // The older version opens this: its version number and every row are those it wrote.
  const kept = contents(join(folder.path, copy), before.columns);
  assert.equal(kept.version, before.version);
  assert.deepEqual(kept.rows, before.rows);

  const listed = (await ask(discord.moderator, 'clears')).reply.text;
  assert.match(listed, /Deleted 3 messages/);
  assert.equal(listed.match(/<#200>/g)?.length, 2, listed);
  await stop();
  const after = contents(file, before.columns);
  assert.equal(after.version, upgrades.length);
  assert.deepEqual(after.rows.get('feature_setting'), before.rows.get('feature_setting'));
});

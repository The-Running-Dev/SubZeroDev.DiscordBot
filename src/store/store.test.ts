import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { EntityId, Millis, Snowflake } from '../core/index.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { type ClearRow, isNotWritable, openStore, type Store, type TargetRow } from './index.ts';
import { upgrades } from './schema.ts';

const large = '9007199254740993' as Snowflake;
const at = 1_798_000_000_000 as Millis;

function open(path: string): Store {
  const opened = openStore(path);
  return opened.ok ? opened.value : assert.fail(opened.error.code);
}
function openTemporary(t: TestContext): Store {
  const folder = dataFolder(t);
  const store = open(folder.path);
  folder.closeFirst(() => store.close());
  return store;
}
const clear = (id: string): ClearRow => ({
  id: id as EntityId, guildId: large, requestedBy: large, source: 'command', method: 'inPlace', filter: { keepPinned: false }, scheduleId: null,
  cutoffId: large, confirmation: 'confirmed', status: 'queued', createdAt: at, cancelRequestedAt: null, finishedAt: null, progressChannelId: null, progressMessageId: null,
});
const target = (id: string): TargetRow => ({
  clearId: id as EntityId, position: 0, channelId: large, channelName: 'general', kind: 'text', state: 'pending', phase: 'threads', includeThreads: true, floorId: large, cursorId: large,
  threadId: large, threadReopened: true, deleted: 0, threadsDeleted: 1, threadsKept: 2, undeletable: 0, countIsMinimum: false, failure: null,
  snapshot: null, temporaryTag: null, createAfter: null, replacementId: null,
});

test('S1.10 an ID too large for an ordinary number is stored and read back without change', (t) => {
  const folder = dataFolder(t);
  let store = open(folder.path);
  store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    tx.clears.insert(clear('a'), [target('a')]);
  });
  store.close();
  store = open(folder.path);
  folder.closeFirst(() => store.close());
  const found = store.transaction((tx) => tx.clears.get('a' as EntityId));
  assert.deepEqual(found, { clear: clear('a'), targets: [target('a')] });
  assert.equal(found?.targets[0]?.channelId, '9007199254740993');
  assert.equal(store.transaction((tx) => tx.clears.holding(large)), 'a');
});

test('a clear begun by the first version, which left threads alone, still does after the upgrade', (t) => {
  const folder = dataFolder(t);
  let store = open(folder.path);
  store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    tx.clears.insert(clear('a'), [{ ...target('a'), includeThreads: false }]);
  });
  store.close();
  const old = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  old.exec('DROP TABLE log_entry; DROP TABLE feature_setting; DROP TABLE dashboard_session; ALTER TABLE clear_target DROP COLUMN thread_reopened; DROP INDEX clear_by_schedule; ALTER TABLE clear DROP COLUMN schedule_id; DROP TABLE schedule_known; DROP TABLE schedule_target; DROP TABLE schedule; DROP TABLE pending_unban; DROP TABLE moderation_action; DROP TABLE self_role_option; DROP TABLE self_role_message; DROP TABLE member_xp; UPDATE clear_target SET phase = NULL, thread_id = NULL; PRAGMA user_version = 1;');
  old.close();
  store = open(folder.path);
  folder.closeFirst(() => store.close());
  const found = store.transaction((tx) => tx.clears.get('a' as EntityId))?.targets[0];
  assert.deepEqual(found, { ...target('a'), includeThreads: false, phase: 'messages', threadId: null, threadReopened: false });
});

const written = (filter: object) => (t: TestContext) => {
  const store = openTemporary(t);
  return store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    tx.clears.insert({ ...clear('a'), filter: filter as ClearRow['filter'] }, [target('a')]);
    return tx.clears.get('a' as EntityId)?.clear.filter;
  });
};
for (const filter of [
  { lastN: 10, authorId: large, before: at, after: at - 1, keepPinned: true },
  { authorKind: 'bots', keepPinned: false },
]) {
  test(`a filter with ${Object.keys(filter).join(', ')} is stored and read back without change`, (t) => assert.deepEqual(written(filter)(t), filter));
}
for (const filter of [
  {}, { keepPinned: 1 }, { keepPinned: true, contains: 'x' }, { keepPinned: true, toString: 'x' }, { keepPinned: true, lastN: 0 }, { keepPinned: true, lastN: 1.5 },
  { keepPinned: true, authorId: 'Ann' }, { keepPinned: true, authorId: 5 }, { keepPinned: true, authorKind: 'all' }, { keepPinned: true, before: '2026' }, { keepPinned: true, after: null },
]) {
  test(`invariant 20: a filter this version cannot read in full is refused: ${JSON.stringify(filter)}`, (t) => assert.throws(() => written(filter)(t), /does not match its schema/));
}

test('a transaction that fails leaves nothing behind', (t) => {
  const store = openTemporary(t);
  assert.throws(() => store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    tx.clears.insert(clear('a'), [target('a')]);
    throw new Error('stop');
  }), /stop/);
  assert.equal(store.transaction((tx) => tx.clears.get('a' as EntityId)), null);
});

test('one channel never has two unfinished clears', (t) => {
  const store = openTemporary(t);
  store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    tx.clears.insert(clear('a'), [target('a')]);
  });
  assert.throws(() => store.transaction((tx) => tx.clears.insert(clear('b'), [target('b')])), /UNIQUE/);
  store.transaction((tx) => tx.clears.saveTarget({ ...target('a'), state: 'failed', failure: { code: 'rejected', discordCode: 10003 } }));
  store.transaction((tx) => tx.clears.insert(clear('b'), [target('b')]));
  assert.deepEqual(store.transaction((tx) => tx.clears.get('a' as EntityId))?.targets[0]?.failure, { code: 'rejected', discordCode: 10003 });
});

test('clears are listed newest first, in pages, the unfinished apart from the finished', (t) => {
  const store = openTemporary(t);
  store.transaction((tx) => {
    tx.guilds.ensure(large, at);
    for (const id of ['a', 'b', 'c']) {
      tx.clears.insert(clear(id), [{ ...target(id), state: 'done' }]);
      tx.clears.setStatus(id as EntityId, 'finished', at);
    }
    tx.clears.insert(clear('d'), [target('d')]);
  });
  const list = (finished: boolean, before: string | null, limit: number) => store.transaction((tx) => tx.clears.list(large, finished, before as EntityId | null, limit));
  assert.deepEqual(list(true, null, 2), ['c', 'b']);
  assert.deepEqual(list(true, 'b', 2), ['a']);
  assert.deepEqual(list(false, null, 2), ['d']);
  assert.deepEqual(store.transaction((tx) => tx.clears.list('1' as Snowflake, false, null, 9)), []);
});

test('S2.8 a database that cannot be written says so, and works again afterwards', (t) => {
  const folder = dataFolder(t);
  const store = open(folder.path);
  folder.closeFirst(() => store.close());
  assert.equal(store.writable(), true);
  const other = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  folder.closeFirst(() => other.close());
  other.exec('BEGIN IMMEDIATE');
  assert.equal(store.writable(), false);
  assert.throws(() => store.transaction((tx) => tx.guilds.ensure(large, at)), isNotWritable);
  other.exec('ROLLBACK');
  assert.equal(store.writable(), true);
  assert.equal(isNotWritable(new Error('something else')), false);
});

test('a database from a newer version, or a file that is not one, is refused', (t) => {
  const newer = dataFolder(t).path;
  const db = new DatabaseSync(join(newer, 'bot.sqlite'));
  db.exec('PRAGMA user_version = 999');
  db.close();
  const refused = openStore(newer);
  assert.deepEqual(refused, { ok: false, error: { module: 'store', code: 'newerSchema', found: 999, supported: upgrades.length } });

  const broken = dataFolder(t).path;
  writeFileSync(join(broken, 'bot.sqlite'), 'this is not a database, and it is long enough to be read as one'.repeat(20));
  const damaged = openStore(broken);
  assert.deepEqual(damaged, { ok: false, error: { module: 'store', code: 'damaged' } });
});

const snapshot: TargetRow['snapshot'] = {
  name: 'general', kind: 'text', parentId: large, position: 3,
  overwrites: [{ id: large, subject: 'member', allow: 1n << 60n, deny: 9007199254740993n }], properties: { topic: 'Hello', nsfw: false, available_tags: [{ name: 'a' }] },
};

test('what a recreate has to remember is read back without change, and the new channel is held like the old one', (t) => {
  const store = openTemporary(t);
  const row: TargetRow = { ...target('A'), state: 'running', phase: 'deleteOld', snapshot, temporaryTag: 'abc', createAfter: at, replacementId: '9007199254740995' as Snowflake };
  store.transaction((tx) => {
    tx.guilds.ensure(clear('A').guildId, at);
    tx.clears.insert({ ...clear('A'), method: 'recreate' }, [target('A')]);
    assert.equal(tx.clears.holding('9007199254740995' as Snowflake), null);
    tx.clears.saveTarget(row);
  });
  store.transaction((tx) => {
    assert.deepEqual(tx.clears.get('A' as EntityId)?.targets, [row]);
    assert.equal(tx.clears.holding('9007199254740995' as Snowflake), 'A');
    assert.equal(tx.clears.holding(large), 'A');
    tx.clears.saveTarget({ ...row, state: 'done', phase: 'finish' });
    assert.equal(tx.clears.holding('9007199254740995' as Snowflake), null);
  });
});

test('what has ended is never changed again', (t) => {
  const store = openTemporary(t);
  store.transaction((tx) => {
    tx.guilds.ensure(clear('A').guildId, at);
    tx.clears.insert(clear('A'), [target('A'), { ...target('A'), position: 1, channelId: '5' as Snowflake, state: 'done' }]);
    tx.clears.saveTarget({ ...target('A'), state: 'cancelled', failure: { code: 'botRemoved' } });
    tx.clears.setStatus('A' as EntityId, 'cancelled', at);
    const ended = tx.clears.get('A' as EntityId);
    assert.deepEqual(ended?.targets.map((one) => one.state), ['cancelled', 'done']);
    tx.clears.saveTarget({ ...target('A'), state: 'running', deleted: 7 });
    tx.clears.setStatus('A' as EntityId, 'running', null);
    assert.deepEqual(tx.clears.get('A' as EntityId), ended);
  });
});

test('a server that is only made sure of stays removed, and one that is joined again is not', (t) => {
  const store = openTemporary(t);
  const after = (ms: number) => (at + ms) as Millis;
  store.transaction((tx) => {
    const { guilds } = tx;
    guilds.markRemoved(large, at);
    assert.deepEqual([guilds.present(), guilds.deleteRemoved(after(9))], [[], []]);
    guilds.joined(large, at);
    assert.deepEqual([guilds.present(), guilds.deleteRemoved(after(9))], [[large], []]);
    guilds.markRemoved(large, after(1));
    guilds.markRemoved(large, after(5));
    guilds.ensure(large, after(6));
    assert.deepEqual([guilds.present(), guilds.deleteRemoved(at)], [[], []]);
    guilds.joined(large, after(7));
    assert.deepEqual([guilds.present(), guilds.deleteRemoved(after(9))], [[large], []]);
    guilds.markRemoved(large, after(8));
    guilds.markRemoved(large, after(9));
    assert.deepEqual([guilds.deleteRemoved(after(8)), guilds.deleteRemoved(after(8))], [[large], []]);
  });
});

test('each way a recreate can fail is read back without change', (t) => {
  const store = openTemporary(t);
  store.transaction((tx) => {
    tx.guilds.ensure(clear('A').guildId, at);
    for (const [i, failure] of ([
      { code: 'channelLimit' }, { code: 'protectedChannel' }, { code: 'replacementGone' }, { code: 'spareChannelLeft', channelId: large }, { code: 'temporaryNameLeft', channelId: large },
      { code: 'severalReplacements', channelIds: [large, '5' as Snowflake] }, { code: 'forbidden', capability: 'recreateChannel' }, { code: 'botRemoved' },
    ] satisfies TargetRow['failure'][]).entries()) {
      const id = `A${i}`;
      tx.clears.insert(clear(id), [target(id)]);
      tx.clears.saveTarget({ ...target(id), state: 'failed', failure });
      assert.deepEqual(tx.clears.get(id as EntityId)?.targets[0]?.failure, failure);
    }
  });
});

for (const [name, change] of Object.entries({
  'no name': { name: '' }, 'an unknown kind': { kind: 'stage' }, 'a position that is no whole number': { position: 1.5 }, 'an ID that is a number': { parentId: 5 },
  'a rule for something unknown': { overwrites: [{ id: '5', subject: 'team', allow: '0', deny: '0' }] }, 'a rule without what it allows': { overwrites: [{ id: '5', subject: 'role', deny: '0' }] },
  'no settings': { properties: null },
})) {
  test(`a copy of a channel with ${name} is refused, because a channel would be made from it`, (t) => {
    const store = openTemporary(t);
    const broken = { ...snapshot, ...change } as unknown as TargetRow['snapshot'];
    assert.throws(() => store.transaction((tx) => {
      tx.guilds.ensure(clear('A').guildId, at);
      tx.clears.insert(clear('A'), [target('A')]);
      tx.clears.saveTarget({ ...target('A'), snapshot: broken });
    }), /snapshot does not match its schema|Discord ID is not valid/);
  });
}

test('a dashboard session is found until it ends or is removed, and one that makes no sense is not found', (t) => {
  const folder = dataFolder(t);
  const store = open(folder.path);
  folder.closeFirst(() => store.close());
  const row = (userId: Snowflake, ends: number) => ({ userId, guildIds: [large], expiresAt: ends as Millis });
  const found = (hash: string) => store.transaction((tx) => tx.sessions.find(hash));
  store.transaction((tx) => {
    tx.sessions.add('ended', row(large, at));
    tx.sessions.add('running', row(large, at + 1));
    tx.sessions.add('theirs', row('5' as Snowflake, at + 1));
  });
  assert.deepEqual(found('ended'), row(large, at));
  store.transaction((tx) => tx.sessions.removeExpired(at));
  assert.deepEqual([found('ended'), found('running')], [null, row(large, at + 1)]);
  store.transaction((tx) => tx.sessions.removeUser(large));
  assert.deepEqual([found('running'), found('theirs')], [null, row('5' as Snowflake, at + 1)]);
  const database = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  for (const bad of ['[1]', '["a"]', '{}', 'not json']) {
    database.prepare('UPDATE dashboard_session SET guild_ids = ?').run(bad);
    assert.equal(found('theirs'), null, bad);
  }
  database.close();
});

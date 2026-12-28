import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fail, type GuildId, type Millis, ok } from '../core/index.ts';
import type { DiscordClient } from '../discord/index.ts';
import { openStore, type Store } from '../store/index.ts';
import { until } from '../testing/bot.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { createServers } from './index.ts';

const [a, b, c] = ['1001', '1002', '1003'] as GuildId[] as [GuildId, GuildId, GuildId];
const day = 24 * 60 * 60 * 1000;
const at = (days: number): Millis => (1_798_000_000_000 + days * day) as Millis;
type Left = Awaited<ReturnType<DiscordClient['leave']>>;

/** The module on a real database that can be made to refuse saving. */
function servers(t: TestContext, { blocked = [], leave = () => ok(undefined) }: { blocked?: GuildId[]; leave?: (tries: number) => Left } = {}) {
  const folder = dataFolder(t);
  const opened = openStore(folder.path);
  assert.ok(opened.ok);
  const real = opened.value;
  folder.closeFirst(() => real.close());
  const stopping = new AbortController();
  const state = { full: false, broken: false, tries: 0 };
  const store: Store = {
    ...real,
    transaction(work) {
      if (state.full) throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
      if (state.broken) throw new Error('a bug');
      return real.transaction(work);
    },
  };
  const cancelled: string[] = [];
  const logged: string[] = [];
  const left: string[] = [];
  const made = createServers({
    store, blocked, signal: stopping.signal, pace: { saving: 5, firstRetry: 5, longestRetry: 10 },
    clearing: { cancelAll: (_tx, guild, why) => void cancelled.push(`${guild} ${why}`), eraseMember: () => undefined, settling: () => null },
    schedules: { holdAll: () => undefined, eraseMember: () => undefined, settling: () => null },
    discord: { leave: async (guild) => { left.push(guild); state.tries += 1; return leave(state.tries); }, guild: () => null },
    // Only the permission report uses these, and it is tested with the whole bot.
    access: null as never, settings: null as never, roles: null as never,
    // Only the deletion of a member's data uses these, and it is tested with the whole bot.
    journal: null as never, moderation: null as never, levels: null as never, identity: null as never,
    log: (_level, event, fields) => void logged.push([event, fields?.guildId, fields?.reason].filter(Boolean).join(' ')),
  });
  return { servers: made, state, cancelled, logged, left, stopping, present: () => real.transaction((tx) => tx.guilds.present()).sort() };
}

test('S9.6 what happened while the bot was off is noticed at the next start', async (t) => {
  const { servers: s, cancelled, present, logged } = servers(t);
  await s.onReady([a, b], at(0));
  assert.deepEqual([present(), cancelled], [[a, b], []]);
  await s.onReady([b, c], at(1));
  assert.deepEqual([present(), cancelled], [[b, c], [`${a} botRemoved`]]);
  await s.onReady([b, c], at(2));
  assert.equal(cancelled.length, 1);
  s.tick(at(31) - 1 as Millis);
  assert.deepEqual(logged, []);
  s.tick(at(31));
  assert.deepEqual(logged, [`guild.deleted ${a}`]);
});

test('changes that cannot be saved yet are saved later, in the order they came', async (t) => {
  const { servers: s, state, present, logged } = servers(t);
  await s.onReady([a, b], at(0));
  state.full = true;
  const changes = [s.onRemoved(a, at(1)), s.onJoined(a, at(1)), s.onJoined(b, at(1)), s.onRemoved(b, at(1))];
  await until('a second try', () => logged.length >= 2);
  state.full = false;
  await Promise.all(changes);
  assert.deepEqual(present(), [a]);
});

test('a change that can be saved at once still waits for an earlier one', async (t) => {
  const { servers: s, state, present, logged } = servers(t);
  await s.onReady([a], at(0));
  state.full = true;
  const removal = s.onRemoved(a, at(1));
  await until('the first try', () => logged.length > 0);
  state.full = false;
  await Promise.all([removal, s.onJoined(a, at(1))]);
  assert.deepEqual(present(), [a]);
});

test('nothing is deleted while it is not certain where the bot is', async (t) => {
  const { servers: s, state, present, logged } = servers(t);
  const deleted = () => logged.filter((line) => line.startsWith('guild.deleted'));
  await s.onJoined(a, at(0));
  await s.onRemoved(a, at(0));
  s.tick(at(40));
  assert.deepEqual(deleted(), []);
  await s.onReady([], at(1));
  state.full = true;
  const back = s.onJoined(a, at(29));
  s.tick(at(40));
  state.full = false;
  s.tick(at(40));
  assert.deepEqual(deleted(), []);
  await back;
  s.tick(at(40));
  assert.deepEqual([deleted(), present()], [[], [a]]);
  await s.onRemoved(a, at(41));
  state.full = true;
  s.tick(at(80));
  assert.deepEqual(deleted(), []);
  state.full = false;
  s.tick(at(80));
  assert.deepEqual(deleted(), [`guild.deleted ${a}`]);
});

test('a bug while saving reaches whoever called, and later changes are still saved', async (t) => {
  const { servers: s, state, present } = servers(t);
  state.broken = true;
  await assert.rejects(s.onJoined(a, at(0)), /a bug/);
  state.broken = false;
  await s.onJoined(b, at(0));
  assert.deepEqual(present(), [b]);
});

test('S9.4 a blocked server is left and not recorded; one that was in use goes like any removed server', async (t) => {
  const first = servers(t, { blocked: [b, c] });
  await first.servers.onReady([a, b], at(0));
  await first.servers.onJoined(c, at(0));
  assert.deepEqual([first.left, first.present(), first.cancelled], [[b, c], [a], []]);
});

test('S9.4 leaving is tried again after a passing problem, and not after a refusal', async (t) => {
  const passing = servers(t, { blocked: [a], leave: (tries) => (tries < 4 ? fail({ module: 'discord', code: 'unavailable', mayHaveHappened: true }) : fail({ module: 'discord', code: 'notFound', discordCode: 10004 })) });
  await passing.servers.onReady([a], at(0));
  assert.deepEqual([passing.state.tries, passing.logged], [4, [`guild.blocked ${a}`]]);
  const refused = servers(t, { blocked: [a], leave: () => fail({ module: 'discord', code: 'rejected', discordCode: 1 }) });
  await refused.servers.onReady([a], at(0));
  assert.deepEqual([refused.state.tries, refused.logged], [1, [`guild.notLeft ${a} rejected`]]);
});

test('stopping ends both kinds of waiting, and other servers are saved while leaving fails', async (t) => {
  const { servers: s, state, present, stopping } = servers(t, { blocked: [b], leave: () => fail({ module: 'discord', code: 'unavailable', mayHaveHappened: true }) });
  const ready = s.onReady([a, b], at(0));
  await until('the save', () => present().includes(a));
  state.full = true;
  const removed = s.onRemoved(a, at(1));
  await wait(10);
  stopping.abort();
  await Promise.all([ready, removed]);
  assert.deepEqual(present(), [a]);
});

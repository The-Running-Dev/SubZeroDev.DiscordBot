import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { begin, goodSettings, until } from '../testing/bot.ts';
import { metricsText } from './health.ts';
import { startBot } from './index.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
const minute = 60_000;

/** The figures by name, as the metrics address gives them. */
async function read(address: string | null): Promise<Record<string, number>> {
  assert.ok(address);
  const answer = await fetch(address);
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
  const lines = (await answer.text()).split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  return Object.fromEntries(lines.map((line) => [line.slice(0, line.lastIndexOf(' ')), Number(line.slice(line.lastIndexOf(' ') + 1))]));
}

const names = [
  'bot_reconnects_total', 'bot_fresh_starts_total', 'bot_rate_limit_waits_total', 'bot_refused_requests_total',
  'bot_waiting_requests{kind="interactive"}', 'bot_waiting_requests{kind="events"}', 'bot_waiting_requests{kind="background"}',
  'bot_clearing_channels_running', 'bot_clearing_channels_waiting', 'bot_messages_deleted_total', 'bot_clearing_longest_without_progress_seconds',
  'bot_schedules_active', 'bot_schedules_held', 'bot_schedules_late', 'bot_schedules_latest_by_seconds', 'bot_database_writable', 'bot_servers',
];

test('S27.1, S27.4: the figures follow a clear of four channels, and name nothing in any server', async (t) => {
  const { discord, figures, address, ask, confirmed, text } = await begin(t, quick, undefined, { metricsPort: 0 });
  const parent = discord.addChannel('secret group', { type: 4 });
  const channels = Array.from({ length: 4 }, (_, i) => discord.addChannel(`secret${i}`, { parentId: parent.id, position: i }));
  for (const to of channels) discord.post(3, { to, daysOld: 1 });
  let held = true;
  const started = new Set<string>();
  discord.intercept = async (r) => {
    if (!r.path.endsWith('/bulk-delete')) return null;
    started.add(r.path);
    for (const end = performance.now() + 10_000; held && performance.now() < end; ) await wait(5);
    return null;
  };

  assert.deepEqual(Object.keys(await read(figures())), names);
  const token = await confirmed({ channel: parent.id });
  await until('three channels at work', () => started.size === 3);
  discord.advance(minute);
  await ask(discord.moderator, 'clears');
  const during = await read(figures());
  assert.equal(during.bot_clearing_channels_running, 3);
  assert.equal(during.bot_clearing_channels_waiting, 1);
  assert.equal(during.bot_messages_deleted_total, 0);
  assert.ok((during.bot_clearing_longest_without_progress_seconds ?? 0) >= 59, String(during.bot_clearing_longest_without_progress_seconds));
  assert.equal(during.bot_database_writable, 1);
  assert.equal(during.bot_servers, 1);

  // Nothing but the fixed names with a number each: no label can carry a server, a channel or a person.
  const body = await (await fetch(figures() ?? '')).text();
  for (const line of body.trimEnd().split('\n')) {
    assert.match(line, /^(# TYPE bot_[a-z_]+ (counter|gauge)|bot_[a-z_]+(\{kind="(interactive|events|background)"\})? [\d.]+)$/);
  }
  const health = await (await fetch(`${address()}/healthz`)).json() as object;
  assert.deepEqual(Object.keys(health), ['healthy', 'version', 'connection', 'database', 'wrong']);
  for (const each of [body, JSON.stringify(health)]) {
    for (const id of [discord.guildId, discord.channelId, discord.moderator, discord.member, parent.id, ...channels.map((c) => c.id)]) {
      assert.doesNotMatch(each, new RegExp(`(?<![\\d.])${id}(?![\\d.])`));
    }
    assert.doesNotMatch(each, /secret/);
  }

  held = false;
  await until('the report', () => /^Deleted /.test(text(token) ?? ''), 20_000);
  const after = await read(figures());
  assert.equal(after.bot_messages_deleted_total, 12);
  assert.equal(after.bot_clearing_channels_running, 0);
  assert.equal(after.bot_clearing_channels_waiting, 0);
  assert.equal(after.bot_clearing_longest_without_progress_seconds, 0);
});

test('S27.1: waits for a rate limit and refused requests are counted', async (t) => {
  const { discord, figures, confirmed } = await begin(t, quick, undefined, { metricsPort: 0 });
  discord.post(3, { daysOld: 1 });
  let asked = 0;
  discord.intercept = (r) => {
    if (!r.path.endsWith('/bulk-delete')) return null;
    asked += 1;
    if (asked === 1) return { status: 429, headers: { 'retry-after': '0.05', 'x-ratelimit-scope': 'user' }, body: { message: 'slow down', retry_after: 0.05, global: false } };
    return { status: 403, body: { code: 50013, message: 'missing' } };
  };
  await confirmed();
  await until('the refusal', () => asked >= 2);
  await until('the figures', async () => (await read(figures())).bot_refused_requests_total === 2);
  assert.equal((await read(figures())).bot_rate_limit_waits_total, 1);
});

test('S27.1: while Discord keeps failing, the time without progress grows with every retry', async (t) => {
  const { discord, figures, ask, confirmed } = await begin(t, quick, undefined, { metricsPort: 0 });
  discord.post(3, { daysOld: 1 });
  let asked = 0;
  discord.intercept = (r) => {
    if (!r.path.endsWith('/bulk-delete')) return null;
    asked += 1;
    return { status: 500, body: { message: 'broken' } };
  };
  await confirmed();
  await until('the first failure', () => asked >= 1);
  discord.advance(20 * minute);
  await ask(discord.moderator, 'clears');
  const seen = asked;
  // Retries since the bot learned the time, each of them saved.
  await until('more retries', () => asked >= seen + 3, 20_000);
  const stalled = await read(figures());
  assert.equal(stalled.bot_clearing_channels_running, 1);
  assert.ok((stalled.bot_clearing_longest_without_progress_seconds ?? 0) >= 1199, String(stalled.bot_clearing_longest_without_progress_seconds));
});

test('S27.1: reading back for the newest N counts as progress, and single deletions are counted', async (t) => {
  const { discord, figures, ask, text } = await begin(t, quick, undefined, { metricsPort: 0 });
  discord.post(250, { daysOld: 30 });
  const { token, confirm } = await ask(discord.moderator, 'clear', { last: 150 });
  let reads = 0;
  let free = 0;
  discord.intercept = async (r) => {
    if (r.method !== 'GET' || !r.path.startsWith(`/channels/${discord.channelId}/messages`)) return null;
    const mine = ++reads;
    for (const end = performance.now() + 20_000; free < mine && performance.now() < end; ) await wait(5);
    return null;
  };
  discord.press(discord.moderator, confirm, token);
  await until('the first page', () => reads === 1);
  discord.advance(20 * minute);
  await ask(discord.moderator, 'clears');
  free = 1;
  await until('the second page', () => reads === 2);
  const reading = await read(figures());
  assert.ok((reading.bot_clearing_longest_without_progress_seconds ?? 0) < 60, String(reading.bot_clearing_longest_without_progress_seconds));
  free = Number.POSITIVE_INFINITY;
  await until('the report', () => /^Deleted /.test(text(token) ?? ''), 30_000);
  assert.equal((await read(figures())).bot_messages_deleted_total, 150);
});

test('S27.1: each figure is printed under its own name', () => {
  const printed = metricsText({
    discord: { reconnects: 1, freshStarts: 2, rateLimitWaits: 3, refusals: 4, waiting: { interactive: 5, events: 6, background: 7 } },
    clearing: { running: 8, waiting: 9, messagesDeleted: 10, longestWithoutProgressMs: 11_000 },
    schedules: { active: 12, held: 13, late: 14, latestByMs: 15_000 },
    databaseWritable: false,
    servers: 17,
  });
  const figures = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 0, 17];
  assert.deepEqual(printed.split('\n').filter((line) => line.startsWith('bot_')), names.map((name, i) => `${name} ${figures[i]}`));
});

test('S27.1: a METRICS_PORT that is taken stops the start, and leaves no port open', async (t) => {
  const { discord, folder, stop } = await begin(t, quick);
  await stop();
  const listen = async (port: number) => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(port, resolve));
    return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
  };
  const taken = await listen(0);
  t.after(taken.close);
  const free = await listen(0);
  await free.close();
  const started = await startBot({ ...goodSettings(discord, folder.path), port: free.port, metricsPort: taken.port }, () => {}, { api: discord.api });
  if (started.ok) await started.value.stop();
  assert.deepEqual(started.ok ? null : started.error, { module: 'app', code: 'metricsPortNotFree' });
  await assert.rejects(fetch(`http://127.0.0.1:${free.port}/healthz`));
});

test('S27.2: a forced reconnect adds one, and a schedule 10 minutes overdue counts as late', async (t) => {
  const { discord, folder, figures, ask, text } = await begin(t, quick, undefined, { metricsPort: 0 });
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | (1n << 5n));
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  const { token, confirm } = await ask(discord.moderator, 'schedule add', { 'every-hours': 1 });
  discord.press(discord.moderator, confirm, token);
  await until('the schedule', () => /^Saved\./.test(text(token) ?? ''));
  const before = await read(figures());
  assert.equal(before.bot_schedules_active, 1);
  assert.equal(before.bot_schedules_late, 0);
  assert.equal(before.bot_reconnects_total, 0);

  discord.drop();
  await until('the reconnect', async () => (await read(figures())).bot_reconnects_total === 1);
  assert.equal((await read(figures())).bot_fresh_starts_total, before.bot_fresh_starts_total);

  // A server Discord cannot reach is left alone by the schedules, so its schedule stays overdue.
  discord.dispatch('GUILD_DELETE', { id: discord.guildId, unavailable: true });
  await wait(100);
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  db.prepare('UPDATE schedule SET next_due_at = ?').run(discord.now() - 10 * minute);
  db.close();
  const late = await read(figures());
  assert.equal(late.bot_schedules_late, 1);
  assert.ok((late.bot_schedules_latest_by_seconds ?? 0) >= 599, String(late.bot_schedules_latest_by_seconds));
});

test('S27.3: without METRICS_PORT no second port is opened, and the Compose file publishes only the dashboard', async (t) => {
  const { figures, address } = await begin(t, quick);
  assert.equal(figures(), null);
  assert.equal((await fetch(`${address()}/metrics`)).status, 404);
  const published = readFileSync('compose.yaml', 'utf8').split('\n').filter((line) => /^\s*- ["']?[\d.]*:?\$\{|^\s*- ["']?\d/.test(line));
  assert.equal(published.length, 1);
  assert.match(published[0] ?? '', /\$\{PORT:-8080\}/);
});

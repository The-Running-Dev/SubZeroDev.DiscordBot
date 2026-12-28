import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Log } from '../core/index.ts';
import { begin, goodSettings, until } from '../testing/bot.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { FakeDiscord } from '../testing/discord.ts';
import { startBot } from './index.ts';
import { type Settings, version } from './settings.ts';

async function prepare(t: TestContext) {
  const discord = new FakeDiscord();
  const folder = dataFolder(t);
  await discord.start();
  folder.closeFirst(() => discord.stop());
  const logged: { level: string; event: string; [field: string]: unknown }[] = [];
  const log: Log = (level, event, fields) => logged.push({ level, event, ...fields });
  const settings = goodSettings(discord, folder.path);
  const start = async (changes: Partial<Settings> = {}) => {
    const started = await startBot({ ...settings, ...changes }, log, { api: discord.api });
    if (started.ok) folder.closeFirst(() => started.value.stop());
    return started;
  };
  /** Starts, and answers a look at the health address. */
  const running = async (changes: Partial<Settings> = {}) => {
    const started = await start(changes);
    return started.ok ? () => health(started.value.port) : assert.fail(started.error.code);
  };
  return { discord, path: folder.path, logged, start, running };
}
async function health(port: number, path = '/healthz', method = 'GET') {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test('S3.1 /healthz reports a connected bot, and nothing about servers', async (t) => {
  const { discord, start } = await prepare(t);
  const started = await start();
  assert.ok(started.ok);
  const { port } = started.value;
  assert.deepEqual(await health(port), { status: 200, body: { healthy: true, version, connection: 'ready', database: 'writable', wrong: null } });
  assert.equal((await health(port, '/nothing')).status, 404);
  assert.equal((await health(port, '/healthz', 'POST')).status, 405);
  discord.offline = true;
  await until('the loss to show', async () => (await health(port)).body.connection === 'reconnecting');
  assert.equal((await health(port)).status, 503);
});

for (const { name, change, setting } of [
  { name: 'a wrong token', change: (d: FakeDiscord) => { d.token = 'another'; }, setting: 'DISCORD_TOKEN' },
  { name: 'Server Members access off', change: (d: FakeDiscord) => { d.membersAccess = false; }, setting: 'Server Members Intent' },
]) {
  test(`S3.2 with ${name} the bot stays up, and the log and /healthz name ${setting}`, async (t) => {
    const { discord, logged, running } = await prepare(t);
    change(discord);
    const look = await running();
    assert.deepEqual(await look(), { status: 503, body: { healthy: false, version, connection: 'refused', database: 'writable', wrong: setting } });
    assert.deepEqual(logged.filter((l) => l.level === 'error').map((l) => [l.event, l.setting]), [['discord.refused', setting]]);
    assert.doesNotMatch(JSON.stringify(logged), /secret-/);
    const before = [discord.connections, discord.requests.length];
    await wait(1200);
    assert.deepEqual([discord.connections, discord.requests.length], before);
  });
}

test('S3.2 a token replaced while the bot runs shows the same way', async (t) => {
  const { discord, running } = await prepare(t);
  const look = await running();
  discord.token = 'another';
  discord.drop();
  await until('the setting to be named', async () => (await look()).body.wrong === 'DISCORD_TOKEN');
});

test('S3.5 a second copy on the same data folder does not start and leaves the first alone', async (t) => {
  const { discord, start, running } = await prepare(t);
  const look = await running();
  const { connections } = discord;
  assert.deepEqual(await start(), { ok: false, error: { module: 'store', code: 'alreadyOpen' } });
  assert.equal(discord.connections, connections);
  assert.equal((await look()).status, 200);
});

test('S3.6 with a database from a newer version the bot stays up without connecting, and the log says what to do', async (t) => {
  const { discord, path, logged, running } = await prepare(t);
  const file = join(path, 'bot.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 99');
  db.close();
  const before = readFileSync(file);
  const look = await running();
  assert.deepEqual(await look(), { status: 503, body: { healthy: false, version, connection: 'notStarted', database: 'notOpen', wrong: null } });
  assert.deepEqual(readFileSync(file), before);
  assert.equal(discord.requests.length, 0);
  assert.match(String(logged.find((l) => l.event === 'database.notOpened')?.problem), /version 99/);
});

test('S3.6 with a damaged database the log names the newest copy', async (t) => {
  const { path, logged, running } = await prepare(t);
  writeFileSync(join(path, 'bot.sqlite'), 'this is not a database, however long it is'.repeat(50));
  const copy = join(path, 'bot.v1.2026-12-01T00-00-00Z.sqlite');
  writeFileSync(copy, '');
  await running();
  assert.ok(String(logged.find((l) => l.event === 'database.notOpened')?.fix).includes(copy));
});

test('a port that is taken ends the start without connecting, and the data folder is free again', async (t) => {
  const { discord, start } = await prepare(t);
  const other = createServer();
  await new Promise<void>((resolve) => { other.listen(0, resolve); });
  t.after(() => other.close());
  assert.deepEqual(await start({ port: (other.address() as AddressInfo).port }), { ok: false, error: { module: 'app', code: 'portNotFree' } });
  assert.equal(discord.connections, 0);
  assert.ok((await start()).ok);
});

test('S3.7 an old copy is removed at the start', async (t) => {
  const { path, running } = await prepare(t);
  const nameAt = (daysAgo: number) => join(path, `bot.v1.${new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replaceAll(':', '-')}Z.sqlite`);
  const [old, recent] = [nameAt(31), nameAt(29)];
  for (const copy of [old, recent]) writeFileSync(copy, '');
  await running();
  assert.deepEqual([old, recent].map(existsSync), [false, true]);
});

test('S3.8 a stop while Discord makes the bot wait is quick, sends no more deletes, and the clear goes on at the next start', async (t) => {
  const { discord, confirmed, stop, start, ask } = await begin(t);
  discord.post(250);
  let refused = 0;
  discord.intercept = (r) => {
    if (!r.path.endsWith('/bulk-delete') || discord.messages.length > 150) return null;
    refused += 1;
    return { status: 429, headers: { 'retry-after': '60', 'x-ratelimit-scope': 'user' }, body: { message: 'slow down', retry_after: 60, global: false } };
  };
  await confirmed();
  await until('Discord to ask for a wait', () => refused === 1, 10_000);
  const began = performance.now();
  await stop();
  assert.ok(performance.now() - began < 3000, 'the stop took too long');
  assert.equal(refused, 1);
  assert.equal(discord.messages.length, 150);
  discord.intercept = () => null;
  await start();
  await until('the end', () => discord.messages.length === 0, 10_000);
  await until('the report', async () => /The channel is clean\.$/.test((await ask(discord.moderator, 'clears')).reply.text));
});

test('S3.9 /about gives the version, the licence and the source address, also to someone without permissions', async (t) => {
  const { discord, ask } = await begin(t);
  const { reply } = await ask(discord.member, 'about');
  assert.equal(reply.text, `Version ${version}, free software under the AGPL-3.0 licence.\nSource: <https://example.com/source>`);
  const registered = discord.requests.find((r) => r.method === 'PUT')?.body as { name: string; default_member_permissions: string | null }[];
  assert.equal(registered.find((c) => c.name === 'about')?.default_member_permissions, null);
});

test('every command the bot answers is registered with Discord', async (t) => {
  const { discord } = await begin(t);
  const registered = discord.requests.find((r) => r.method === 'PUT')?.body as { name: string }[];
  assert.deepEqual(registered.map((command) => command.name).sort(), [
    'about', 'ban', 'clear', 'clears', 'feature', 'history', 'kick', 'leaderboard', 'my-data', 'rank', 'schedule', 'settings', 'slowmode', 'timeout', 'untimeout', 'warn', 'xp',
  ]);
});

/** Runs the program itself, with only these settings. It is told to stop once it has logged `stopAt`. */
function program(args: string[], env: Record<string, string>, stopAt?: string): Promise<{ code: number | null; lines: Record<string, unknown>[] }> {
  const child = spawn(process.execPath, ['src/app/main.ts', ...args], { env: { SystemRoot: process.env.SystemRoot ?? '', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  let told = false;
  child.stdout.on('data', (part) => {
    out += String(part);
    if (stopAt === undefined || told || !out.includes(stopAt)) return;
    told = true;
    child.kill('SIGTERM');
  });
  return new Promise((resolve) => {
    child.once('close', (code) => resolve({ code, lines: out.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) }));
  });
}

test('S3.3 `check` names each wrong setting and fails; with good settings it passes and starts nothing', async (t) => {
  const { path } = dataFolder(t);
  const good = { DISCORD_TOKEN: 'secret-token', DISCORD_CLIENT_SECRET: 'secret-client', PUBLIC_URL: 'http://localhost:8080', DATA_DIR: join(path, 'new') };
  const [bad, fine, start, unknown] = await Promise.all([
    program(['check'], { ...good, DISCORD_CLIENT_SECRET: '', PUBLIC_URL: 'http://example.com' }), program(['check'], good),
    program([], { PUBLIC_URL: 'http://localhost:8080' }), program(['strat'], good),
  ]);
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.lines.map((l) => l.setting), ['DISCORD_CLIENT_SECRET', 'PUBLIC_URL']);
  assert.doesNotMatch(JSON.stringify(bad.lines), /secret-/);
  assert.equal(fine.code, 0);
  assert.equal(existsSync(good.DATA_DIR), false);
  assert.equal(start.code, 1);
  assert.deepEqual(start.lines.map((l) => l.setting), ['DISCORD_TOKEN', 'DISCORD_CLIENT_SECRET']);
  assert.equal(unknown.code, 2);
});

async function freePort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(0, resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => { server.close(resolve); });
  return String(port);
}

// Windows has no such signal: there it ends a program at once.
test('S3.8 the program hears the signal `docker stop` sends, and ends cleanly', { skip: process.platform === 'win32' }, async (t) => {
  const { path } = dataFolder(t);
  // With a damaged database the bot stays up without ever reaching for Discord.
  writeFileSync(join(path, 'bot.sqlite'), 'not a database '.repeat(100));
  const ended = await program([], { DISCORD_TOKEN: 'x', DISCORD_CLIENT_SECRET: 'x', PUBLIC_URL: 'http://localhost:8080', DATA_DIR: path, PORT: await freePort() }, 'database.notOpened');
  assert.equal(ended.code, 0);
  assert.equal(ended.lines.at(-1)?.event, 'app.stopping');
});

test('S3.4 `backup` made by the program during a clear is whole, and the bot starts from it', async (t) => {
  const { discord, folder, confirmed } = await begin(t);
  discord.post(500);
  await confirmed();
  await until('the clear to be under way', () => discord.deletes().length > 0);
  const other = await prepare(t);
  const copy = join(other.path, 'bot.sqlite');
  const first = await program(['backup', copy], { DATA_DIR: folder.path });
  assert.equal(first.code, 0, JSON.stringify(first.lines));
  const again = await program(['backup', copy], { DATA_DIR: folder.path });
  assert.deepEqual([again.code, again.lines[0]?.reason], [1, 'fileExists']);
  const db = new DatabaseSync(copy, { readOnly: true });
  assert.deepEqual({ ...db.prepare('PRAGMA integrity_check').get() }, { integrity_check: 'ok' });
  db.close();
  const look = await other.running();
  assert.equal((await look()).status, 200);
});

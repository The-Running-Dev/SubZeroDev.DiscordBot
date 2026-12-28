import assert from 'node:assert/strict';
import diagnostics from 'node:diagnostics_channel';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { GuildId, Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import type { FakeChannel, FakeDiscord, Seen } from '../testing/discord.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
const day = 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;
const serverB = '9100000000000001' as GuildId;

function category(discord: FakeDiscord, count: number, messages: number, { guildId = discord.guildId, daysOld = 1 }: { guildId?: Snowflake; daysOld?: number } = {}) {
  const parent = discord.addChannel('group', { type: 4, guildId });
  const channels = Array.from({ length: count }, (_, i) => discord.addChannel(`c${i}`, { parentId: parent.id, position: i, guildId }));
  for (const channel of channels) discord.post(messages, { to: channel, daysOld });
  return { parent, channels };
}

/** From now on people use their commands in this channel. */
function goTo(discord: FakeDiscord, channel: FakeChannel): void {
  discord.commandsIn = channel.id;
}

const isDeletion = (r: Seen): boolean => r.path.endsWith('/bulk-delete') || (r.method === 'DELETE' && r.path.includes('/messages/'));
const inside = (channels: FakeChannel[]) => {
  const paths = channels.map((c) => `/channels/${c.id}`);
  return (r: Seen): boolean => paths.some((path) => r.path === path || r.path.startsWith(`${path}/`));
};

/** Every row of every table that mentions one of these. */
function mentions(folder: { path: string }, ids: string[]): string[] {
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'), { readOnly: true });
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((row) => String(row.name));
    return tables.filter((name) => db.prepare(`SELECT * FROM "${name}"`).all().some((row) => Object.values(row).some((value) => ids.includes(String(value)))));
  } finally {
    db.close();
  }
}
const query = (folder: { path: string }, text: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'), { readOnly: true });
  try {
    return db.prepare(text).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};
const removedAt = (folder: { path: string }, id: string): unknown => query(folder, 'SELECT id, removed_at FROM guild').find((row) => row.id === id)?.removed_at;

/** Lets this much time pass and then does what the bot does once an hour. Has to be made before the bot. */
function hourly(t: TestContext): (bot: Pick<Awaited<ReturnType<typeof begin>>, 'discord' | 'ask'>, ms: number) => Promise<void> {
  const real = globalThis.setInterval;
  const works = new Set<() => void>();
  t.mock.method(globalThis, 'setInterval', ((work: () => void, ms: number) => {
    if (ms === hour) works.add(work);
    return real(work, ms);
  }) as typeof setInterval);
  return async ({ discord, ask }, ms) => {
    discord.advance(ms);
    // The bot reads Discord's clock from what people do.
    await ask(discord.member, 'about');
    for (const work of works) work();
  };
}

test('S9.1: a small clear in one server ends before any channel of a huge one in another', { timeout: 60_000 }, async (t) => {
  const { discord, ask, clear } = await begin(t, quick, {});
  const { parent, channels } = category(discord, 100, 1000, { daysOld: 20 });
  discord.invite(serverB);
  const small = discord.addChannel('small', { guildId: serverB });
  discord.post(10, { to: small, daysOld: 20 });

  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  discord.press(discord.moderator, confirm, token);
  await until('three channels to be at work', () => new Set(discord.requests.filter(isDeletion).map((r) => r.path.split('/')[2])).size === 3, 20_000);
  goTo(discord, small);
  const began = performance.now();
  assert.match(await clear(), /^Deleted 10 messages/);
  const took = performance.now() - began;
  assert.deepEqual(small.messages, []);
  assert.equal(channels.filter((c) => c.messages.length === 0).length, 0);
  assert.ok(channels.some((c) => c.messages.length < 1000));
  assert.ok(took < 10_000, `took ${took} ms`);
});

test('S9.2: five clears together send at most 30 requests in any second, and /about is answered within 3 seconds', { timeout: 60_000 }, async (t) => {
  // Progress edits share the 50 requests of a second with the clears. Repeated without a pause, they leave the clears fewer than 30.
  const { discord, confirmed, ask } = await begin(t, { ...quick, privateProgress: 1000 }, {});
  const servers = Array.from({ length: 5 }, (_, i) => (i === 0 ? discord.guildId : discord.invite(`910000000000001${i}` as Snowflake)));
  for (const guildId of servers) {
    const { parent, channels } = category(discord, 3, 400, { guildId, daysOld: 20 });
    goTo(discord, channels[0] as FakeChannel);
    await confirmed({ channel: parent.id });
  }
  await until('all five to be at work', () => servers.every((id) => discord.requests.some((r) => isDeletion(r) && discord.others.some((c) => c.guildId === id && r.path.startsWith(`/channels/${c.id}/`)))), 20_000);

  // The moment a request is handed to the network. How long a new connection takes to open is not for the bot to decide.
  const sent: { at: number; path: string }[] = [];
  const listen = (message: unknown) => void sent.push({ at: performance.now(), path: (message as { request: { path: string } }).request.path });
  diagnostics.subscribe('undici:request:create', listen);
  t.after(() => diagnostics.unsubscribe('undici:request:create', listen));
  const answers: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const began = performance.now();
    await ask(discord.member, 'about');
    answers.push(performance.now() - began);
    await wait(1000);
  }
  assert.ok(answers.every((ms) => ms < 3000), answers.join(' '));
  const clearing = sent.filter(({ path }) => path.includes('/channels/')).map(({ at }) => at);
  const most = Math.max(...clearing.map((at) => clearing.filter((other) => other >= at && other < at + 1000).length));
  assert.ok(most <= 30, `${most} in one second: ${clearing.map(Math.round).join(' ')}`);
  assert.ok(most >= 25, `only ${most} in one second, so nothing had to wait: ${clearing.map(Math.round).join(' ')}`);
});

test('S9.3: 50 refused requests stop one server for a while, its clear goes on afterwards, and other servers notice nothing', async (t) => {
  // Also the time in which the 50 have to come, and the library sends at most 50 requests a second.
  const pause = 4000;
  const { discord, logged, ask, report, clear } = await begin(t, quick, { second: 5, refusals: pause });
  const { parent, channels } = category(discord, 5, 2);
  discord.invite(serverB);
  const other = discord.addChannel('other', { guildId: serverB });
  discord.post(5, { to: other });
  const here = discord.commandsIn;
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  const ofA = inside(channels);
  let refused = 0;
  discord.intercept = (r) => {
    if (refused >= 50 || !isDeletion(r) || !ofA(r)) return null;
    refused += 1;
    return { status: 429, headers: { 'retry-after': '0.01', 'x-ratelimit-scope': 'user' }, body: { message: 'You are being rate limited.', retry_after: 0.01, global: false } };
  };
  const pressed = discord.press(discord.moderator, confirm, token);
  await until('the pause', () => logged.some((line) => line.includes('discord.refusalsPaused')), 10_000);
  const paused = performance.now();
  assert.equal(refused, 50);

  const { reply } = await ask(discord.moderator, 'clear', { channel: channels[4]?.id ?? '' });
  assert.match(reply.text, /Try again <t:\d+:R>\.$/);
  goTo(discord, other);
  assert.match(await clear(), /^Deleted 5 messages/);
  assert.ok(performance.now() < paused + pause - 200, 'too slow to tell');
  discord.commandsIn = here;

  assert.match(await report(pressed), /^Deleted 10 messages/);
  const during = discord.requests.filter((r) => ofA(r) && r.at > paused + 50 && r.at < paused + pause - 50);
  assert.deepEqual(during.map((r) => `${r.method} ${r.path}`), []);
  assert.ok(channels.every((c) => c.messages.length === 0));
});

test('S9.4: the bot leaves a blocked server at startup, and at once when invited there', async (t) => {
  const { discord, folder, stop, start, confirmed } = await begin(t, quick, undefined, { blockedGuildIds: [serverB] });
  discord.invite(serverB);
  await until('it to leave', () => !discord.servers.has(serverB));
  await stop();
  assert.deepEqual(mentions(folder, [serverB]), []);

  discord.servers.add(serverB);
  await start();
  await until('it to leave', () => !discord.servers.has(serverB));
  assert.deepEqual([...discord.servers], [discord.guildId]);

  // A server where a clear is running when the operator blocks it.
  await stop();
  discord.servers.add(serverB);
  await start({});
  const channel = discord.addChannel('used', { guildId: serverB });
  discord.post(5, { to: channel });
  const here = discord.commandsIn;
  goTo(discord, channel);
  discord.intercept = async (r) => { if (isDeletion(r)) await wait(300); return null; };
  await confirmed();
  await until('the clear', () => discord.requests.some(isDeletion));
  await stop();
  discord.commandsIn = here;
  await start({ blockedGuildIds: [serverB] });
  await until('it to leave', () => !discord.servers.has(serverB));
  await until('the removal to be saved', () => typeof removedAt(folder, serverB) === 'number');
  assert.equal(query(folder, 'SELECT status FROM clear')[0]?.status, 'cancelled');
});

test('S9.5: removing the bot cancels that server\'s clears, and 30 days later nothing of it is left', async (t) => {
  const pass = hourly(t);
  const bot = await begin(t, quick);
  const { discord, folder, logged, confirmed, clear, stop, start } = bot;
  discord.invite(serverB);
  const { parent, channels } = category(discord, 5, 3, { guildId: serverB });
  discord.post(3);
  await clear();
  const here = discord.commandsIn;
  let open = false;
  discord.intercept = async (r) => {
    while (isDeletion(r) && !open) await wait(5);
    return null;
  };
  goTo(discord, channels[0] as FakeChannel);
  await confirmed({ channel: parent.id });
  await until('three channels to be at work', () => discord.requests.filter((r) => isDeletion(r) && inside(channels)(r)).length === 3);
  // As if its progress were shown in the channel already.
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  db.exec(`UPDATE clear SET progress_channel_id = '${channels[0]?.id}', progress_message_id = '1' WHERE guild_id = '${serverB}'`);
  db.close();
  discord.removeBot(serverB);
  discord.commandsIn = here;
  await until('the removal', () => logged.some((line) => line.includes('"guild.removed"')));
  const asked = discord.requests.length;
  open = true;
  await wait(100);
  assert.deepEqual(discord.requests.slice(asked).map((r) => r.path), []);

  const ended = query(folder, `SELECT status, finished_at IS NOT NULL AS over, progress_message_id AS shown FROM clear WHERE guild_id = '${serverB}'`);
  assert.deepEqual(ended, [{ status: 'cancelled', over: 1, shown: null }]);
  assert.deepEqual(query(folder, `SELECT DISTINCT state, failure FROM clear_target WHERE channel_id IN (${channels.map((c) => `'${c.id}'`)})`), [{ state: 'cancelled', failure: '{"code":"botRemoved"}' }]);
  const id = String(query(folder, `SELECT id FROM clear WHERE guild_id = '${serverB}'`)[0]?.id);
  const ofB = [serverB, id, ...channels.map((c) => c.id)];

  await pass(bot, 29 * day);
  // The log entry of the cancelled clear is kept and deleted with the rest.
  assert.deepEqual(mentions(folder, ofB).sort(), ['clear', 'clear_target', 'guild', 'log_entry']);
  await stop();
  await start();
  await wait(50);
  assert.deepEqual(mentions(folder, ofB).sort(), ['clear', 'clear_target', 'guild', 'log_entry']);
  await pass(bot, 2 * day);
  assert.deepEqual(mentions(folder, ofB), []);
  assert.deepEqual(mentions(folder, [discord.guildId]).sort(), ['clear', 'guild', 'log_entry']);
});

test('S9.5: what became due while the bot was off is deleted at its next start', async (t) => {
  const { discord, folder, stop, start } = await begin(t, quick);
  discord.invite(serverB);
  await until('the server to be saved', () => removedAt(folder, serverB) === null);
  discord.removeBot(serverB);
  await until('the removal', () => removedAt(folder, serverB) !== null);
  await stop();
  discord.advance(31 * day);
  await start();
  await until('the deletion', () => mentions(folder, [serverB]).length === 0);
});

test('S9.6: an outage of a day is no removal, and a removal while the bot was off is noticed at the next start', async (t) => {
  const pass = hourly(t);
  const bot = await begin(t, quick);
  const { discord, folder, stop, start } = bot;
  discord.invite(serverB);
  await until('the server to be saved', () => removedAt(folder, serverB) === null);
  discord.beginOutage(serverB);
  await wait(50);
  await pass(bot, day);
  assert.equal(removedAt(folder, serverB), null);
  // Also when the bot starts during the outage, and long after it.
  await stop();
  discord.advance(40 * day);
  await start();
  await wait(50);
  await pass(bot, hour);
  assert.equal(removedAt(folder, serverB), null);
  discord.endOutage(serverB);
  await wait(50);
  assert.equal(removedAt(folder, serverB), null);

  await stop();
  discord.servers.delete(serverB);
  const noticed = discord.now();
  await start();
  const removed = await until('the removal to be noticed', () => { const at = removedAt(folder, serverB); return typeof at === 'number' && at; });
  assert.ok(Math.abs(removed - noticed) < 10_000);
});

test('S9.7: a server that adds the bot back on day 20 keeps its data', async (t) => {
  const pass = hourly(t);
  const bot = await begin(t, quick);
  const { discord, folder, clear, ask } = bot;
  discord.invite(serverB);
  const channel = discord.addChannel('b', { guildId: serverB });
  discord.post(4, { to: channel });
  goTo(discord, channel);
  await clear();
  discord.removeBot(serverB);
  await until('the removal', () => typeof removedAt(folder, serverB) === 'number');
  const here = discord.commandsIn;
  discord.commandsIn = discord.channelId;
  await pass(bot, 20 * day);
  discord.invite(serverB);
  await until('the return', () => removedAt(folder, serverB) === null);
  discord.commandsIn = here;
  await pass(bot, 20 * day);
  assert.deepEqual(mentions(folder, [serverB]).sort(), ['clear', 'guild', 'log_entry']);
  assert.match((await ask(discord.moderator, 'clears')).reply.text, /4 messages/);
});

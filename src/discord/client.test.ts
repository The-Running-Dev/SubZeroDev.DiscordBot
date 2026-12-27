import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { GuildId, Snowflake } from '../core/index.ts';
import { until } from '../testing/bot.ts';
import { FakeDiscord } from '../testing/discord.ts';
import { createDiscord, type DiscordError } from './index.ts';

async function connecting(t: TestContext, change: (discord: FakeDiscord) => void = () => {}) {
  const discord = new FakeDiscord();
  await discord.start();
  t.after(() => discord.stop());
  const { token } = discord;
  change(discord);
  const refusals: DiscordError[] = [];
  const client = createDiscord({ token, api: discord.api, log: () => {} });
  t.after(() => client.disconnect());
  client.on('refused', async (reason) => void refusals.push(reason));
  return { discord, client, refusals };
}
const asked = (discord: FakeDiscord): number[] => [discord.connections, discord.requests.length];

const badToken: DiscordError = { module: 'discord', code: 'badToken' };
const membersOff: DiscordError = { module: 'discord', code: 'accessNotEnabled', which: 'serverMembers' };

for (const { name, change, reason } of [
  { name: 'a wrong token', change: (d: FakeDiscord) => { d.token = 'another'; }, reason: badToken },
  {
    name: 'a token that only the event connection refuses',
    change: (d: FakeDiscord) => {
      const gateway = { url: d.api.replace('http', 'ws').replace('/api', ''), shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } };
      d.token = 'another';
      d.intercept = ({ path }) => (path === '/gateway/bot' ? { status: 200, body: gateway } : null);
    },
    reason: badToken,
  },
  { name: 'Server Members access off', change: (d: FakeDiscord) => { d.membersAccess = false; }, reason: membersOff },
]) {
  test(`S3.2 ${name} ends connecting, and nothing is tried again`, async (t) => {
    const { discord, client, refusals } = await connecting(t, change);
    assert.equal(client.status(), 'connecting');
    assert.deepEqual(await client.connect(), { ok: false, error: reason });
    assert.equal(client.status(), 'refused');
    assert.deepEqual(refusals, [reason]);
    const before = asked(discord);
    // The library's own pause before it connects again is half a second.
    await wait(1200);
    assert.deepEqual(asked(discord), before);
  });
}

test('S3.2 a token replaced while the bot runs is refused the same way', async (t) => {
  const { discord, client, refusals } = await connecting(t);
  assert.ok((await client.connect()).ok);
  assert.equal(client.status(), 'ready');
  discord.token = 'another';
  discord.drop();
  await until('the refusal', () => client.status() === 'refused');
  assert.deepEqual(refusals, [badToken]);
  const before = asked(discord);
  await wait(1200);
  assert.deepEqual(asked(discord), before);
});

test('S9.5 S9.6 being removed is told apart from an outage, and the end of an outage from being invited', async (t) => {
  const { discord, client } = await connecting(t);
  const heard: string[] = [];
  client.on('ready', async ({ guildIds }) => void heard.push(`ready ${guildIds.join(' ')}`));
  client.on('guildJoined', async ({ guildId }) => void heard.push(`joined ${guildId}`));
  client.on('guildRemoved', async ({ guildId }) => void heard.push(`removed ${guildId}`));
  const other = '700' as Snowflake;
  discord.servers.add(other);
  discord.outage.add(other);
  assert.ok((await client.connect()).ok);
  discord.endOutage(other);
  discord.beginOutage(other);
  discord.endOutage(other);
  discord.removeBot(other);
  discord.invite(other);
  discord.beginOutage(other);
  discord.removeBot(other);
  await until('the last of them', () => heard.length >= 4);
  assert.deepEqual(heard, [`ready ${discord.guildId} 700`, 'removed 700', 'joined 700', 'removed 700']);
});

test('S9.4 the bot leaves a server, and one it is not in is "not found"', async (t) => {
  const { discord, client } = await connecting(t);
  assert.ok((await client.connect()).ok);
  assert.ok((await client.leave(discord.guildId as GuildId)).ok);
  assert.deepEqual([...discord.servers], []);
  const again = await client.leave(discord.guildId as GuildId);
  assert.equal(!again.ok && again.error.code, 'notFound');
});

test('the clock is that of Discord: of its first answer, then of each interaction', async (t) => {
  const hour = 60 * 60 * 1000;
  const near = (time: number, expected: number) => assert.ok(Math.abs(time - expected) < 5000, `${(time - expected) / hour} hours off`);
  const { discord, client } = await connecting(t, (d) => d.advance(1000 * hour));
  assert.ok((await client.connect()).ok);
  near(client.serverTime(), discord.now());
  const before = discord.now();
  discord.advance(5 * hour);
  // The time in an answer is less exact, so a later one changes nothing.
  assert.ok((await client.registerCommands([])).ok);
  near(client.serverTime(), before);
  const seen = Promise.withResolvers<void>();
  client.on('interaction', async () => seen.resolve());
  discord.command(discord.moderator, 'about');
  await seen.promise;
  near(client.serverTime(), discord.now());
});

test('a lost connection shows until it is back', async (t) => {
  const { discord, client } = await connecting(t);
  assert.ok((await client.connect()).ok);
  discord.drop();
  await until('the loss to be noticed', () => client.status() === 'reconnecting');
  await until('the connection to be back', () => client.status() === 'ready');
});

import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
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

test('a lost connection shows until it is back', async (t) => {
  const { discord, client } = await connecting(t);
  assert.ok((await client.connect()).ok);
  discord.drop();
  await until('the loss to be noticed', () => client.status() === 'reconnecting');
  await until('the connection to be back', () => client.status() === 'ready');
});

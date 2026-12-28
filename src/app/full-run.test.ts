import assert from 'node:assert/strict';
import { test } from 'node:test';
import { begin, program, until } from '../testing/bot.ts';

test('S29.2: a clear of 5,000 messages, half older than 14 days, finishes across a restart and a lost connection', async (t) => {
  const { discord, folder, ask, stop, start } = await begin(t);
  discord.post(2500, { daysOld: 20 });
  discord.post(2500);
  await stop();
  const running = await program(discord, folder);

  const bulk = () => discord.requests.filter((r) => r.path.endsWith('/bulk-delete')).length;
  discord.intercept = async () => {
    if (bulk() >= 10 && !running.killed()) await running.kill();
    return null;
  };
  const { token, confirm } = await ask();
  discord.press(discord.moderator, confirm, token);
  await running.gone;
  discord.intercept = () => null;
  const left = discord.messages.length;
  assert.ok(left > 2500 && left < 5000, `${left} left at the restart`);

  await start();
  await until('the old messages', () => discord.messages.length < 2000, 30_000);
  const connections = discord.connections;
  discord.offline = true;
  const cutAt = discord.messages.length;
  assert.ok(cutAt > 0, 'the connection was lost after the clear had ended');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(discord.messages.length, cutAt);
  discord.offline = false;

  await until('every message to be gone', () => discord.messages.length === 0, 60_000);
  assert.ok(discord.connections > connections, 'the bot connected again');
  await until('the clear to be reported as finished', async () => /Deleted at least [\d,]+ messages from <#200>\. The channel is clean\.$/.test((await ask(discord.moderator, 'clears')).reply.text), 30_000);
});

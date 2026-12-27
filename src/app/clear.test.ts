import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Log } from '../core/index.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { FakeDiscord } from '../testing/discord.ts';
import { startBot } from './index.ts';

async function until<T>(what: string, look: () => T | undefined | false, limit = 5000): Promise<T> {
  const end = performance.now() + limit;
  while (performance.now() < end) {
    const found = look();
    if (found !== undefined && found !== false) return found;
    await wait(5);
  }
  throw new Error(`waited too long for ${what}`);
}

async function begin(t: TestContext) {
  const discord = new FakeDiscord();
  const folder = dataFolder(t);
  const logged: string[] = [];
  const log: Log = (level, event, fields) => logged.push(JSON.stringify({ level, event, ...fields }));
  await discord.start();
  folder.closeFirst(() => discord.stop());
  const run = async () => {
    const started = await startBot({ token: discord.token, dataDirectory: folder.path, api: discord.api }, log);
    assert.ok(started.ok);
    await until('commands to be registered', () => discord.requests.some((r) => r.method === 'PUT'));
    return started.value;
  };
  let bot = await run();
  folder.closeFirst(() => bot.stop());

  const text = (token: string, at = 0) => discord.replies.get(token)?.[at]?.text;
  /** Uses the command and waits for the answer. */
  const ask = async (user = discord.moderator) => {
    const token = discord.command(user);
    await until('an answer to the command', () => text(token));
    const reply = discord.replies.get(token)?.[0];
    assert.ok(reply);
    return { token, reply, confirm: reply.buttons.find((b) => b.label === 'Confirm')?.id ?? '' };
  };
  const report = (token: string) => until('the report', () => /^Deleted /.test(text(token) ?? '') && text(token), 20_000);
  const clear = async () => {
    const { token, confirm } = await ask();
    return report(discord.press(discord.moderator, confirm, token));
  };
  const restart = async () => {
    await bot.stop();
    discord.requests.length = 0;
    bot = await run();
  };
  return { discord, folder, logged, text, ask, report, clear, restart };
}

for (const [count, sizes] of [[1, [1]], [2, [2]], [100, [100]], [101, [100, 1]], [250, [100, 100, 50]]] as const) {
  test(`S1.2: ${count} recent messages take delete requests of ${sizes.join(', ')}`, async (t) => {
    const { discord, clear } = await begin(t);
    discord.post(count);
    const report = await clear();
    assert.deepEqual(discord.deleteSizes(), sizes);
    assert.equal(discord.messages.length, 0);
    assert.equal(report, `Deleted ${count === 1 ? '1 message' : `${count} messages`} from <#200>. The channel is clean.`);
  });
}

test('S1.3: older than 14 days goes singly, younger in bulk', async (t) => {
  const { discord, clear } = await begin(t);
  const old = discord.post(2, { daysOld: 15 });
  const young = discord.post(2, { daysOld: 13 });
  await clear();
  const [bulk, ...singles] = discord.deletes();
  assert.ok(bulk);
  assert.deepEqual([...(bulk.body as { messages: string[] }).messages].sort(), [...young].sort());
  assert.deepEqual(singles.map((r) => r.path.split('/').at(-1)).sort(), [...old].sort());
  assert.equal(discord.messages.length, 0);
});

test('S1.3: when a bulk delete is refused over age, each message is deleted singly', async (t) => {
  const { discord, clear } = await begin(t);
  discord.post(5);
  discord.intercept = (r) => (r.path.endsWith('/bulk-delete') ? { status: 400, body: { code: 50034, message: 'too old' } } : null);
  assert.match(await clear(), /^Deleted 5 messages .* clean\.$/);
  assert.deepEqual(discord.deleteSizes(), [5, 1, 1, 1, 1, 1]);
});

test('S1.4: nothing is deleted before Confirm, and the reply names the channel and the method', async (t) => {
  const { discord, ask, text } = await begin(t);
  discord.post(3);
  const { reply, token } = await ask();
  assert.match(reply.text, /<#200>/);
  assert.match(reply.text, /in place/);
  assert.ok(reply.private);
  discord.press(discord.moderator, 'clear:cancel', token);
  await until('the cancelling', () => text(token) === 'Cancelled. Nothing was deleted.');
  assert.deepEqual(discord.deletes(), []);
});

test('S1.4: Confirm by someone else, twice or after 15 minutes starts no further clear', async (t) => {
  const { discord, ask, text, report } = await begin(t);
  discord.post(3);
  discord.memberRoles.set(discord.member, [discord.moderatorRole]);
  const first = await ask();
  discord.press(discord.member, first.confirm, first.token);
  await until('the refusal', () => text(first.token, 1));
  assert.match(text(first.token, 1) ?? '', /Only the person/);
  assert.deepEqual(discord.deletes(), []);

  discord.press(discord.moderator, first.confirm, first.token);
  discord.press(discord.moderator, first.confirm, first.token);
  await report(first.token);
  await until('the second refusal', () => text(first.token, 2));
  assert.match(text(first.token, 2) ?? '', /already used/);
  assert.deepEqual(discord.deleteSizes(), [3]);

  discord.post(3);
  const late = await ask();
  discord.advance(15 * 60_000);
  discord.press(discord.moderator, late.confirm, late.token);
  await until('the refusal', () => text(late.token, 1));
  assert.deepEqual(discord.deleteSizes(), [3]);
  assert.equal(discord.messages.length, 3);
});

test('S1.5: a message posted after Confirm stays, even when the bot is slow to start', async (t) => {
  const { discord, ask, report } = await begin(t);
  discord.post(150);
  const { token, confirm } = await ask();
  await wait(5);
  let late: string[] = [];
  discord.intercept = (r) => {
    // Posted while the bot is still checking permissions, before it has read anything.
    if (r.path.includes('/members/') && late.length === 0) late = discord.post(2);
    if (r.path.endsWith('/bulk-delete')) late.push(...discord.post(1));
    return null;
  };
  discord.press(discord.moderator, confirm, token);
  await report(token);
  assert.equal(late.length, 4);
  assert.deepEqual(discord.messages.map((m) => m.id), late);
});

test('S1.6: a person or a bot without Manage Messages is told so, and nothing is deleted', async (t) => {
  const { discord, ask } = await begin(t);
  discord.post(3);
  assert.match((await ask(discord.member)).reply.text, /^You need .*Manage Messages/);
  discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles: [] });
  const { reply } = await ask();
  assert.match(reply.text, /^I need \*\*Manage Messages\*\* in/);
  assert.deepEqual(reply.buttons, []);
  assert.deepEqual(discord.deletes(), []);
});

test('S1.7: losing Manage Messages between the preview and Confirm stops the clear', async (t) => {
  const { discord, ask, text } = await begin(t);
  discord.post(3);
  const { token, confirm } = await ask();
  discord.memberRoles.set(discord.moderator, []);
  discord.press(discord.moderator, confirm, token);
  await until('the refusal', () => text(token)?.startsWith('You need'));
  assert.deepEqual(discord.deletes(), []);
});

test('S1.8: a refused message is skipped and counted, and a message already gone counts as deleted', async (t) => {
  const { discord, clear } = await begin(t);
  const [refused, gone] = discord.post(3, { daysOld: 20 });
  discord.post(1, { type: 1 });
  discord.intercept = (r) => {
    if (r.method === 'DELETE' && r.path.endsWith(`/${refused}`)) return { status: 403, body: { code: 50021, message: 'system message' } };
    if (r.method === 'DELETE' && r.path.endsWith(`/${gone}`)) discord.messages = discord.messages.filter((m) => m.id !== gone);
    return null;
  };
  assert.equal(await clear(), 'Deleted 2 messages from <#200>. 2 messages could not be deleted.');
  assert.equal(discord.messages.length, 2);
});

test('S1.9: "too many requests, wait 2 seconds" is obeyed, and the clear completes', async (t) => {
  const { discord, clear } = await begin(t);
  discord.post(3, { daysOld: 20 });
  let refusedAt = 0;
  discord.intercept = (r) => {
    if (r.method !== 'DELETE' || refusedAt > 0) return null;
    refusedAt = performance.now();
    return { status: 429, headers: { 'retry-after': '2', 'x-ratelimit-scope': 'user' }, body: { message: 'slow down', retry_after: 2, global: false } };
  };
  assert.match(await clear(), /^Deleted 3 messages .* clean\.$/);
  const following = discord.deletes().find((r) => r.at > refusedAt);
  assert.ok(following && following.at - refusedAt >= 2000, `came after ${(following?.at ?? 0) - refusedAt} ms`);
});

test('S1.11: no message text, member name or token reaches the database or the log', async (t) => {
  const { discord, folder, logged, clear } = await begin(t);
  discord.post(3, { content: 'secret words' });
  discord.post(2, { content: 'secret words', daysOld: 30 });
  discord.intercept = (r) => (r.path.includes('/webhooks/') && r.body !== null && (r.body as { content: string }).content.startsWith('Clearing') ? { status: 400, body: { code: 50035, message: 'secret words' } } : null);
  await clear();
  const files = readdirSync(folder.path).map((name) => readFileSync(join(folder.path, name), 'latin1'));
  assert.ok(files.join('').includes('general'), 'the clear is in these files');
  assert.ok(logged.some((line) => line.includes('clear.ended')));
  assert.doesNotMatch([...files, ...logged].join('\n'), /secret/i);
});

test('losing the permission on the way stops at the first refusal and says so', async (t) => {
  const { discord, clear } = await begin(t);
  discord.post(3, { daysOld: 20 });
  discord.intercept = (r) => (r.method === 'DELETE' ? { status: 403, body: { code: 50013, message: 'missing' } } : null);
  assert.match(await clear(), /^Deleted 0 messages from <#200>\. Stopped: I no longer have .*Manage Messages/);
  assert.deepEqual(discord.deleteSizes(), [1]);
});

test('losing Read Message History on the way is not taken for a clean channel, even before Discord announces it', async (t) => {
  const { discord, clear } = await begin(t);
  discord.post(150);
  discord.intercept = (r) => {
    if (r.path.endsWith('/bulk-delete')) discord.overwrites = [{ id: discord.guildId, type: 0, allow: '0', deny: String(1n << 16n) }];
    return null;
  };
  assert.match(await clear(), /^Deleted 100 messages from <#200>\. Stopped: I no longer have .*Read Message History/);
  assert.equal(discord.messages.length, 50);
});

for (const [age, daysOld, sizes] of [['recent', 0, [3]], ['old', 20, [1]]] as const) {
  test(`when the channel is gone, ${age} messages are not counted as deleted`, async (t) => {
    const { discord, clear } = await begin(t);
    discord.post(3, { daysOld });
    discord.intercept = (r) => (discord.deletes().includes(r) ? { status: 404, body: { code: 10003, message: 'Unknown Channel' } } : null);
    assert.equal(await clear(), 'Deleted 0 messages from <#200>. Stopped: Discord refused with code 10003.');
    assert.deepEqual(discord.deleteSizes(), sizes);
  });
}

test('server errors are waited out, and skipped messages are not counted twice', async (t) => {
  const { discord, clear } = await begin(t);
  discord.post(2, { daysOld: 20 });
  discord.post(1, { type: 1, daysOld: 19 });
  let failing = 4;
  discord.intercept = (r) => {
    if (r.method !== 'DELETE' || failing === 0) return null;
    failing -= 1;
    return { status: 502 };
  };
  assert.equal(await clear(), 'Deleted at least 2 messages from <#200>. 1 message could not be deleted.');
});

test('a clear cut off by a stop does not block the channel afterwards', async (t) => {
  const { discord, ask, clear, restart } = await begin(t);
  discord.post(3, { daysOld: 20 });
  const { token, confirm } = await ask();
  discord.intercept = (r) => (r.method === 'DELETE' ? { status: 502 } : null);
  discord.press(discord.moderator, confirm, token);
  await until('the first delete', () => discord.deletes().length > 0);
  assert.equal((await ask()).reply.text, 'This channel is already being cleared.');
  await restart();
  discord.intercept = () => null;
  assert.match(await clear(), /^Deleted 3 messages .* clean\.$/);
});

test('a wrong token stops the start with a clear reason', async (t) => {
  const discord = new FakeDiscord();
  const folder = dataFolder(t);
  await discord.start();
  folder.closeFirst(() => discord.stop());
  discord.intercept = () => ({ status: 401, body: { code: 0, message: '401: Unauthorized' } });
  const started = await startBot({ token: 'wrong', dataDirectory: folder.path, api: discord.api }, () => {});
  assert.deepEqual(started, { ok: false, error: { module: 'discord', code: 'badToken' } });
});

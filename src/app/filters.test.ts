import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeDiscord, GivenOptions } from '../testing/discord.ts';

const ids = (discord: FakeDiscord) => discord.messages.map((m) => m.id);
const lists = (discord: FakeDiscord) => discord.requests.filter((r) => r.method === 'GET' && /^\/channels\/200\/messages(\?|$)/.test(r.path)).length;
const countLine = (text: string) => text.split('\n')[1];

test('S5.1: `last` 10 deletes exactly the newest 10', async (t) => {
  const { discord, clear } = await begin(t);
  const posted = discord.post(50);
  assert.equal(await clear(discord.moderator, { last: 10 }), 'Deleted 10 messages from <#200>. Everything else was left alone.');
  assert.deepEqual(ids(discord), posted.slice(0, 40));
});

for (const { name, daysOld, request } of [
  // Older than 14 days, so that they go one at a time.
  { name: 'after 5 of 10', daysOld: 20, request: 6 },
  { name: 'while the first request deletes all 10', daysOld: 1, request: 1 },
]) test(`S5.1: killed ${name} and restarted, exactly those 10 are deleted`, async (t) => {
  const { discord, folder, ask, stop, start } = await begin(t);
  const posted = discord.post(50, { daysOld });
  await stop();
  const running = await program(discord, folder);
  discord.intercept = async () => {
    if (discord.deletes().length === request && !running.killed()) await running.kill();
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', { last: 10 });
  discord.press(discord.moderator, confirm, token);
  await running.gone;
  discord.intercept = () => null;
  if (request > 1) assert.ok(discord.messages.length >= 44);

  await start();
  await until('the report', async () => /^.*Deleted at least \d+ messages from <#200>\. Everything else was left alone\.$/m.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.deepEqual(ids(discord), posted.slice(0, 40));
});

test('`last` looks further back than one page for messages that match, and stops at the end of the channel', async (t) => {
  const { discord, clear } = await begin(t);
  const ann = { id: '501' as Snowflake };
  const early = discord.post(3, { daysOld: 3, by: ann });
  const others = discord.post(250, { daysOld: 2 });
  discord.post(3, { daysOld: 1, by: ann });
  assert.match(await clear(discord.moderator, { last: 5, user: ann.id }), /^Deleted 5 messages /);
  assert.deepEqual(ids(discord), [early[0], ...others]);
  assert.match(await clear(discord.moderator, { last: 5, user: ann.id }), /^Deleted 1 message /);
  assert.match(await clear(discord.moderator, { last: 5, user: ann.id }), /^Deleted 0 messages /);
  assert.deepEqual(ids(discord), others);
});

test('pinned messages that stay do not count towards `last`', async (t) => {
  const { discord, clear } = await begin(t);
  const [first] = discord.post(1);
  discord.post(2);
  const pinned = discord.post(2, { pinned: true });
  await clear(discord.moderator, { last: 2, 'keep-pinned': true });
  assert.deepEqual(ids(discord), [first, ...pinned]);
});

test('`last` whose messages cannot be found because Discord hides them fails instead of ending clean', async (t) => {
  const { discord, ask, report } = await begin(t);
  const posted = discord.post(5);
  const { token, confirm } = await ask(discord.moderator, 'clear', { last: 2 });
  discord.intercept = ({ path }) => {
    if (path.startsWith('/channels/200/messages')) discord.overwrites = [{ id: discord.botId, type: 1, allow: '0', deny: String(1n << 16n) }];
    return null;
  };
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 0 messages from <#200>\. Stopped: I no longer have .*\*\*Read Message History\*\*/);
  assert.deepEqual(ids(discord), posted);
});

for (const { name, options, stay } of [
  { name: '`user` Ann', options: { user: '501' }, stay: ['Bob', 'bot', 'webhook'] },
  { name: '`from` bots', options: { from: 'bots' }, stay: ['Ann', 'Bob'] },
  { name: '`from` people', options: { from: 'people' }, stay: ['bot', 'webhook'] },
]) {
  test(`S5.2: ${name} leaves ${stay.join(', ')}`, async (t) => {
    const { discord, clear } = await begin(t);
    // Two each, once in bulk and once one at a time.
    for (const daysOld of [20, 1]) {
      discord.post(2, { daysOld, content: 'Ann', by: { id: '501' as Snowflake } });
      discord.post(2, { daysOld, content: 'Bob', by: { id: '502' as Snowflake } });
      discord.post(2, { daysOld, content: 'bot', by: { id: '503' as Snowflake, bot: true } });
      discord.post(2, { daysOld, content: 'webhook', by: { id: '504' as Snowflake, webhook: true } });
    }
    assert.match(await clear(discord.moderator, options as GivenOptions), /Everything else was left alone\.$/);
    assert.deepEqual([...new Set(discord.messages.map((m) => m.content))].sort(), [...stay].sort());
    assert.equal(discord.messages.length, stay.length * 4);
  });
}

const minute = 60_000;
const yesterday = Math.trunc((Date.now() - 24 * 60 * minute) / minute) * minute;
const typed = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');
/** Messages around yesterday's moment, from Ann and Bob in turn. */
function around(discord: FakeDiscord) {
  const post = (offset: number, by: string) => discord.post(1, { at: yesterday + offset, by: { id: by as Snowflake } })[0] as Snowflake;
  return {
    wellBefore: post(-10 * minute, '501'), justBefore: post(-1, '501'), justBeforeBob: post(-1, '502'),
    exactly: post(0, '501'), justAfter: post(1, '501'), justAfterBob: post(1, '502'), wellAfter: post(10 * minute, '501'),
  };
}

for (const { name, options, stay } of [
  { name: '`before`', options: { before: typed(yesterday) }, stay: ['exactly', 'justAfter', 'justAfterBob', 'wellAfter'] },
  { name: '`after`', options: { after: typed(yesterday) }, stay: ['wellBefore', 'justBefore', 'justBeforeBob', 'exactly'] },
  { name: '`before` with `user`', options: { before: typed(yesterday), user: '501' }, stay: ['justBeforeBob', 'exactly', 'justAfter', 'justAfterBob', 'wellAfter'] },
  { name: '`after` with `user`', options: { after: typed(yesterday), user: '501' }, stay: ['wellBefore', 'justBefore', 'justBeforeBob', 'exactly', 'justAfterBob'] },
  { name: '`after` and `before`', options: { after: typed(yesterday - 5 * minute), before: typed(yesterday + 5 * minute) }, stay: ['wellBefore', 'wellAfter'] },
  { name: '`last` with `before`', options: { last: 1, before: typed(yesterday) }, stay: ['wellBefore', 'justBefore', 'exactly', 'justAfter', 'justAfterBob', 'wellAfter'] },
  { name: '`last` with `after`', options: { last: 9, after: typed(yesterday), user: '501' }, stay: ['wellBefore', 'justBefore', 'justBeforeBob', 'exactly', 'justAfterBob'] },
] as { name: string; options: GivenOptions; stay: string[] }[]) {
  test(`S5.3: ${name} deletes only what matches all of it, and nothing sent at exactly that moment`, async (t) => {
    const { discord, clear } = await begin(t);
    const posted = Object.entries(around(discord));
    await clear(discord.moderator, options);
    assert.deepEqual(posted.filter(([, id]) => ids(discord).includes(id)).map(([key]) => key), stay);
  });
}

test('a clear with `after` does not read what is older', async (t) => {
  const { discord, ask, report } = await begin(t);
  discord.post(300, { daysOld: 3 });
  discord.post(150, { daysOld: 1 });
  const { token, confirm } = await ask(discord.moderator, 'clear', { after: typed(Date.now() - 2 * 24 * 60 * minute) });
  assert.equal(lists(discord), 2);
  await report(discord.press(discord.moderator, confirm, token));
  assert.equal(lists(discord), 4);
  assert.equal(discord.messages.length, 300);
});

test('messages sent within the same moment after `after` are all found, across pages', async (t) => {
  const { discord, clear } = await begin(t);
  const [kept] = discord.post(1, { at: yesterday });
  discord.post(150, { at: yesterday + 1 });
  await clear(discord.moderator, { after: typed(yesterday) });
  assert.deepEqual(ids(discord), [kept]);
});

test('reading starts at `before`, and ends with the last of the newest N', async (t) => {
  const { discord, ask, report } = await begin(t);
  discord.post(300, { daysOld: 3 });
  discord.post(300, { daysOld: 1 });
  const { token, reply, confirm } = await ask(discord.moderator, 'clear', { last: 10, before: typed(Date.now() - 2 * 24 * 60 * minute) });
  assert.match(countLine(reply.text) ?? '', /that is 10 messages/);
  await report(discord.press(discord.moderator, confirm, token));
  assert.equal(discord.messages.length, 590);
  // One page each for the count, the Nth message and the deletion.
  assert.equal(lists(discord), 3);
});

for (const { options, says } of [
  { options: { user: '501', from: 'people' }, says: /^`user` and `from` cannot be used together\. Nothing was deleted\.$/ },
  { options: { after: '2026-12-02', before: '2026-12-01' }, says: /^`after` has to be earlier than `before`\. Nothing was deleted\.$/ },
  { options: { before: 'yesterday' }, says: /^I cannot read the date given as `before`\..* in UTC\. Nothing was deleted\.$/ },
  { options: { after: '2026-02-30' }, says: /^I cannot read the date given as `after`\./ },
  // Discord itself refuses this one, so it can only come from a changed client.
  { options: { last: 0 }, says: /^`last` cannot be used like this\. Nothing was deleted\.$/ },
] as { options: GivenOptions; says: RegExp }[]) {
  test(`S5.4: ${JSON.stringify(options)} is refused and names the option`, async (t) => {
    const { discord, ask } = await begin(t);
    discord.post(3);
    const { reply } = await ask(discord.moderator, 'clear', options);
    assert.match(reply.text, says);
    assert.deepEqual(reply.buttons, []);
    assert.equal(lists(discord), 0);
  });
}

for (const options of [{ last: 5 }, { user: '500' }, { from: 'people' }, { before: '2099-01-01' }, { after: '2016-01-01' }] as GivenOptions[]) {
  test(`S5.5: a clear with \`${Object.keys(options)[0]}\` deletes no thread and nothing in one`, async (t) => {
    const { discord, ask, report } = await begin(t);
    const [start] = discord.post(5);
    const thread = discord.thread({ replies: 3, from: start as Snowflake });
    discord.thread({ replies: 2, archived: true });
    const { token, reply, confirm } = await ask(discord.moderator, 'clear', options);
    assert.match(reply.text, /^Threads and what is in them stay\.$/m);
    assert.equal(await report(discord.press(discord.moderator, confirm, token)), 'Deleted 5 messages from <#200>. Everything else was left alone.');
    assert.equal(discord.messages.length, 0);
    assert.equal(discord.threads.length, 2);
    assert.equal(thread.messages.length, 4);
  });
}

// A preview of a whole channel reads once more than it counts, looking for old messages.
for (const { name, posted, options = {}, says, reads } of [
  { name: '40 messages', posted: 40, says: 'Right now that is 40 messages.', reads: 2 },
  { name: '1,500 messages', posted: 1500, says: 'Right now that is at least 1,000 messages.', reads: 11 },
  { name: 'exactly 200 messages', posted: 200, says: 'Right now that is 200 messages.', reads: 4 },
  { name: 'an empty channel', posted: 0, says: 'Right now there are none.', reads: 2 },
  { name: '`last` 150 of 500', posted: 500, options: { last: 150 }, says: 'Right now that is 150 messages.', reads: 2 },
  { name: 'none by that person among many', posted: 1500, options: { user: '501' }, says: 'I found none among the newest messages, and did not look further back yet.', reads: 10 },
] as { name: string; posted: number; options?: GivenOptions; says: string; reads: number }[]) {
  test(`S5.6: with ${name} the preview says "${says}"`, async (t) => {
    const { discord, ask } = await begin(t);
    discord.post(posted, { daysOld: 1 });
    const { reply } = await ask(discord.moderator, 'clear', options);
    assert.equal(countLine(reply.text), `${says} Messages in threads are not counted.`);
    assert.equal(lists(discord), reads);
  });
}

test('S5.6: only messages that match are counted, and a voice channel has no threads to mention', async (t) => {
  const { discord, ask } = await begin(t);
  discord.post(40, { daysOld: 1, by: { id: '501' as Snowflake } });
  discord.post(60, { daysOld: 1 });
  assert.match((await ask(discord.moderator, 'clear', { user: '501' })).reply.text, /that is 40 messages\. Messages in threads/);
  discord.channelType = 2;
  discord.dispatch('CHANNEL_UPDATE', { id: discord.channelId, guild_id: discord.guildId, type: 2, name: 'general', position: 0, permission_overwrites: [] });
  await until('the voice channel', async () => countLine((await ask()).reply.text) === 'Right now that is 100 messages.');
});

for (const { name, answered, pace, says, least } of [
  { name: 'after 5 seconds with what was counted', answered: 4, pace: {}, says: 'Right now that is at least 300 messages.', least: 4900 },
  { name: 'without a count when nothing was read', answered: 0, pace: { counting: 100 }, says: 'I could not count them in time.', least: 90 },
]) {
  test(`S5.7: a slow count shows the preview anyway, ${name}`, async (t) => {
    const { discord, ask, report } = await begin(t, pace);
    discord.post(500, { daysOld: 1 });
    const slow = Promise.withResolvers<null>();
    discord.intercept = async ({ path }) => (path.startsWith('/channels/200/messages') && lists(discord) > answered ? slow.promise : null);
    const asked = performance.now();
    const { token, reply, confirm } = await ask(discord.moderator);
    const took = performance.now() - asked;
    assert.ok(took >= least && took < least + 2000, `took ${took} ms`);
    assert.equal(countLine(reply.text), `${says} Messages in threads are not counted.`);
    discord.intercept = () => null;
    slow.resolve(null);
    assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 500 messages /);
  });
}

test('S5.8: what is added after the preview is deleted too when it matches, whatever the count said', async (t) => {
  const { discord, ask, report } = await begin(t);
  const ann = { id: '501' as Snowflake };
  discord.post(2, { daysOld: 1, by: ann });
  const { token, reply, confirm } = await ask(discord.moderator, 'clear', { user: ann.id });
  assert.match(reply.text, /that is 2 messages/);
  discord.post(3, { by: ann });
  const [other] = discord.post(1);
  // The cutoff leaves out what is as new as the press itself.
  await wait(5);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 5 messages /);
  assert.deepEqual(ids(discord), [other]);
});

test('the options are registered as Discord expects them', async (t) => {
  const { discord } = await begin(t);
  const sent = discord.requests.find((r) => r.method === 'PUT')?.body as { name: string; options: Record<string, unknown>[] }[];
  const given = sent.find((c) => c.name === 'clear')?.options ?? [];
  assert.ok(given.every(({ description }) => String(description).length <= 100));
  const options = given.map(({ description: _, ...rest }) => rest);
  assert.deepEqual(options, [
    { type: 7, name: 'channel', channel_types: [0, 5, 2, 15, 4] },
    { type: 3, name: 'channels' },
    { type: 4, name: 'last', min_value: 1 },
    { type: 6, name: 'user' },
    { type: 3, name: 'from', choices: [{ name: 'bots, apps and webhooks', value: 'bots' }, { name: 'people', value: 'people' }] },
    { type: 3, name: 'before' },
    { type: 3, name: 'after' },
    { type: 5, name: 'keep-pinned' },
    { type: 3, name: 'method', choices: [{ name: 'in place', value: 'inPlace' }, { name: 'recreate', value: 'recreate' }] },
    { type: 5, name: 'skip-confirmation' },
  ]);
});

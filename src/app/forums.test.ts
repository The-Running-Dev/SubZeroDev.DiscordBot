import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pace } from '../clearing/index.ts';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeDiscord, FakeThread } from '../testing/discord.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 100, privateProgress: 0, publicProgress: 0 };
const ann = { id: '501' as Snowflake };
const bob = { id: '502' as Snowflake };
const robot = { id: '503' as Snowflake, bot: true } as const;
const hook = { id: '504' as Snowflake, webhook: true } as const;
const ids = (thread: FakeThread) => thread.messages.map((m) => m.id);
const loseFirst = (post: FakeThread) => { post.messages = post.messages.filter((m) => m.id !== post.id); };

/** Channel 200 is a forum, and commands are given in channel 250 with `channel` naming it. */
async function beginForum(t: TestContext, pace: Partial<Pace> = quick) {
  const bot = await begin(t, pace);
  await bot.stop();
  bot.discord.channelType = 15;
  bot.discord.commandsIn = bot.discord.office.id;
  await bot.start();
  const channel = bot.discord.channelId;
  return { ...bot, channel, clearForum: (options = {}) => bot.clear(bot.discord.moderator, { channel, ...options }) };
}
/** Does something once, when the posts are being listed for the clear: it was confirmed before that. */
function onceListed(discord: FakeDiscord, act: () => void): () => void {
  let armed = false;
  let done = false;
  discord.intercept = (r) => {
    if (armed && !done && r.path.includes('/threads/')) {
      done = true;
      act();
    }
    return null;
  };
  return () => { armed = true; };
}

test('S6.1: a full clear of a forum deletes every post without a newer reply, and one with such a reply keeps only that', async (t) => {
  const { discord, ask, report, channel, logged } = await beginForum(t);
  discord.threadsPerPage = 5;
  for (let i = 0; i < 12; i++) discord.thread({ daysOld: 30 + i, replies: 2, archived: true });
  discord.thread({ daysOld: 1, replies: 0 });
  discord.thread({ daysOld: 4, replies: 1, archived: true, locked: true });
  discord.thread({ daysOld: 5, replies: 1, pinned: true });
  const busy = discord.thread({ daysOld: 3, replies: 150 });
  const old = discord.thread({ daysOld: 20, replies: 3, archived: true, locked: true });
  let newer: Snowflake[] = [];
  let started: FakeThread | undefined;
  const arm = onceListed(discord, () => {
    newer = [...discord.post(2, { to: busy }), ...discord.post(1, { to: old })];
    started = discord.thread({ replies: 1 });
  });
  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel });
  assert.match(reply.text, /^Delete every post in <#200>, pinned ones included\?/);
  arm();
  const said = await report(discord.press(discord.moderator, confirm, token));
  assert.equal(said, 'Deleted 15 posts and 155 messages in posts that stay from <#200>. 2 posts kept, for something newer.');
  assert.deepEqual(discord.threads, [busy, old, started]);
  assert.deepEqual([...ids(busy), ...ids(old)], newer);
  assert.ok(old.archived && old.locked);
  assert.equal(started?.messages.length, 2);
  assert.ok(!logged.join().includes('Secret'));
});

test('S6.2: `user` deletes the posts that person started with everything in them, and no other post', async (t) => {
  const { discord, ask, report, channel } = await beginForum(t);
  const anns = [discord.thread({ daysOld: 1, by: ann }), discord.thread({ daysOld: 20, by: ann, archived: true })];
  for (const post of anns) discord.post(3, { daysOld: 1, by: bob, to: post });
  const bobs = discord.thread({ daysOld: 2, by: bob });
  discord.post(4, { daysOld: 1, by: ann, to: bobs });
  const before = ids(bobs);
  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel, user: ann.id });
  assert.match(reply.text, /^Delete every post started by <@501> in <#200>, .*\nRight now that is 2 posts\.\n.*with all their replies, also those by other people\./);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 2 posts from <#200>\./);
  assert.deepEqual(discord.threads, [bobs]);
  assert.deepEqual(ids(bobs), before);
});

test('S6.2: a post by that person with a newer reply keeps only that, whoever wrote the rest', async (t) => {
  const { discord, ask, report, channel } = await beginForum(t);
  const post = discord.thread({ daysOld: 1, by: ann });
  discord.post(3, { daysOld: 1, by: bob, to: post });
  let newer: Snowflake[] = [];
  const arm = onceListed(discord, () => { newer = discord.post(1, { by: ann, to: post }); });
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel, user: ann.id });
  arm();
  const said = await report(discord.press(discord.moderator, confirm, token));
  assert.match(said, /^Deleted 0 posts and 4 messages in posts that stay from <#200>\. 1 post kept, for something newer\./);
  assert.deepEqual(ids(post), newer);
});

for (const [from, going] of [['bots', [robot, hook]], ['people', [ann, bob]]] as const) {
  test(`S6.3: \`from\` ${from} looks at who started the post, and keeps one whose first message is gone`, async (t) => {
    const { discord, ask, report, channel } = await beginForum(t);
    const all = [ann, robot, bob, hook].map((by, i) => discord.thread({ daysOld: i + 1, by, archived: i > 1 }));
    // Replies say nothing about who started it.
    for (const post of all) discord.post(1, { daysOld: 1, by: robot, to: post });
    for (const post of all) discord.post(1, { daysOld: 1, by: ann, to: post });
    const unknown = discord.thread({ daysOld: 6, by: going[0], replies: 2 });
    loseFirst(unknown);
    const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel, from });
    assert.match(reply.text, /\nRight now that is 2 posts\.\n/);
    assert.match(reply.text, /A post whose first message is gone stays too/);
    const said = await report(discord.press(discord.moderator, confirm, token));
    assert.match(said, /^Deleted 2 posts from <#200>\. 1 post kept, for something newer, or because the first message is gone\./);
    assert.deepEqual(discord.threads, [...all.filter((post) => !going.some((by) => by.id === post.owner)), unknown]);
    assert.equal(unknown.messages.length, 2);
  });
}

test('S6.3: without `from`, a post whose first message is gone is deleted like any other', async (t) => {
  const { discord, clearForum } = await beginForum(t);
  loseFirst(discord.thread({ daysOld: 1, by: ann, replies: 2 }));
  assert.equal(await clearForum({ user: ann.id }), 'Deleted 1 post from <#200>. Everything else was left alone.');
  assert.deepEqual(discord.threads, []);
});

test('S6.4: with `keep-pinned`, a pinned post stays whole, and one that holds a pinned message stays with that', async (t) => {
  const { discord, ask, report, channel } = await beginForum(t);
  const pinned = discord.thread({ daysOld: 1, replies: 3, pinned: true });
  const holding = discord.thread({ daysOld: 20, replies: 3, archived: true });
  const [pin] = discord.post(1, { daysOld: 19, pinned: true, to: holding });
  discord.thread({ daysOld: 2, replies: 3 });
  const before = ids(pinned);
  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel, 'keep-pinned': true });
  assert.match(reply.text, /Pinned posts stay as they are\./);
  const said = await report(discord.press(discord.moderator, confirm, token));
  assert.match(said, /^Deleted 1 post and 4 messages in posts that stay from <#200>\. 2 posts kept, for something newer or pinned\./);
  assert.deepEqual(discord.threads, [pinned, holding]);
  assert.deepEqual(ids(pinned), before);
  assert.deepEqual(ids(holding), [pin]);
});

test('S6.5: the preview counts posts, not messages, and only those that match', async (t) => {
  const { discord, ask, channel } = await beginForum(t);
  for (let i = 0; i < 3; i++) discord.thread({ daysOld: i + 1, by: ann, replies: 7 });
  discord.thread({ daysOld: 9, by: bob, replies: 7, archived: true });
  discord.thread({ daysOld: 10, by: bob, replies: 7, pinned: true });
  const count = async (options: object) => /Right now that is (.*)\./.exec((await ask(discord.moderator, 'clear', { channel, ...options })).reply.text)?.[1];
  assert.equal(await count({}), '5 posts');
  assert.equal(await count({ user: ann.id }), '3 posts');
  assert.equal(await count({ last: 1 }), '1 post');
  assert.equal(await count({ last: 4, 'keep-pinned': true }), '4 posts');
  assert.equal(await count({ last: 9, 'keep-pinned': true }), '4 posts');
  assert.equal(discord.deletes().length, 0);
});

test('S6.6: without Manage Threads, clearing a forum is refused and names that permission, for the person and for the bot', async (t) => {
  const { discord, ask, channel, stop, start } = await beginForum(t);
  discord.thread({ daysOld: 1 });
  const person = (await ask(discord.helper, 'clear', { channel })).reply;
  assert.match(person.text, /^You need .*\*\*Manage Threads\*\* in <#200>/);
  await stop();
  discord.rolePermissions.set(discord.moderatorRole, 1n << 13n);
  discord.rolePermissions.set(discord.helperRole, (1n << 13n) | (1n << 34n));
  await start();
  const bot = (await ask(discord.helper, 'clear', { channel })).reply;
  assert.match(bot.text, /^I need \*\*Manage Threads\*\* in <#200>/);
  assert.equal(person.buttons.length + bot.buttons.length, 0);
  assert.equal(discord.threads.length, 1);
});

for (const request of [1, 3]) test(`\`last\` takes the newest matching posts, and a restart after deletion ${request} takes no others`, async (t) => {
  const { discord, folder, ask, stop, start, channel } = await beginForum(t, {});
  const posts = Array.from({ length: 12 }, (_, i) => discord.thread({ daysOld: i + 1, by: i % 2 === 0 ? ann : bob, replies: 1 }));
  await stop();
  const running = await program(discord, folder);
  discord.intercept = async (r) => {
    if (discord.deletes().length !== request || running.killed()) return null;
    // Discord deletes it, but the bot does not live to hear so.
    discord.threads = discord.threads.filter((one) => r.path !== `/channels/${one.id}`);
    await running.kill();
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel, last: 4, user: ann.id });
  discord.press(discord.moderator, confirm, token);
  await running.gone;
  discord.intercept = () => null;
  const left = discord.threads.length;
  assert.equal(left, 12 - request);
  await start();
  await until('the end', async () => /Everything else was left alone/.test((await ask(discord.moderator, 'clears')).reply.text));
  const newest = new Set([0, 2, 4, 6].map((i) => posts[i]));
  assert.deepEqual(discord.threads, posts.filter((post) => !newest.has(post)));
});

test('with `last` and `keep-pinned`, pinned posts are not counted among the newest', async (t) => {
  const { discord, clearForum } = await beginForum(t);
  const posts = Array.from({ length: 6 }, (_, i) => discord.thread({ daysOld: i + 1, pinned: i === 0 }));
  assert.match(await clearForum({ last: 2, 'keep-pinned': true }), /^Deleted 2 posts from /);
  assert.deepEqual(discord.threads, [posts[0], ...posts.slice(3)]);
});

test('`before` and `after` are about when a post was started, not about its replies', async (t) => {
  const { discord, clearForum } = await beginForum(t);
  const [recent, middle, old] = [2, 10, 30].map((daysOld) => discord.thread({ daysOld }));
  assert.ok(recent && middle && old);
  for (const post of [recent, middle, old]) discord.post(1, { daysOld: 1, to: post });
  const day = (ago: number) => new Date(discord.now() - ago * 86_400_000).toISOString().slice(0, 10);
  assert.match(await clearForum({ before: day(5), after: day(20) }), /^Deleted 1 post from /);
  assert.deepEqual(discord.threads, [recent, old]);
});

test('killed inside a post that stays, the bot finishes that post and the forum', async (t) => {
  const { discord, folder, ask, stop, start, channel } = await beginForum(t, {});
  const holding = discord.thread({ daysOld: 1, replies: 450 });
  const [pin] = discord.post(1, { daysOld: 1, pinned: true, to: holding });
  discord.thread({ daysOld: 2, replies: 2 });
  await stop();
  const running = await program(discord, folder);
  discord.intercept = async () => {
    if (discord.requests.filter((r) => r.path.endsWith('/bulk-delete')).length >= 2 && !running.killed()) await running.kill();
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel, 'keep-pinned': true });
  discord.press(discord.moderator, confirm, token);
  await running.gone;
  discord.intercept = () => null;
  assert.ok(holding.messages.length > 1);
  await start();
  await until('the end', async () => /1 post kept, for something newer or pinned/.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.deepEqual(discord.threads, [holding]);
  assert.deepEqual(ids(holding), [pin]);
});

test('a post that someone deletes while its start is looked up is not a problem', async (t) => {
  const { discord, clearForum } = await beginForum(t);
  const [first] = [1, 2, 3].map((daysOld) => discord.thread({ daysOld, by: robot }));
  assert.ok(first);
  let looked = 0;
  discord.intercept = (r) => {
    if (r.method !== 'GET' || !r.path.endsWith(`/messages/${first.id}`)) return null;
    looked += 1;
    // The preview looks first.
    if (looked === 2) discord.threads = discord.threads.filter((one) => one !== first);
    return null;
  };
  assert.match(await clearForum({ from: 'bots' }), /^Deleted 2 posts from /);
  assert.deepEqual(discord.threads, []);
});

test('inside a post, `/clear` says how to clear the forum and does nothing, and naming the forum works', async (t) => {
  const { discord, ask, report, channel } = await beginForum(t);
  const post = discord.thread({ daysOld: 1, replies: 2 });
  discord.commandsIn = post.id;
  const refused = (await ask()).reply;
  assert.match(refused.text, /^I can only clear .* name it with `channel`\. Nothing was deleted\.$/);
  assert.equal(refused.buttons.length, 0);
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel });
  const pressed = discord.press(discord.moderator, confirm, token);
  assert.match(await report(pressed), /^Deleted 1 post from <#200>\. The forum is clean\.$/);
  assert.deepEqual(discord.threads, []);
});

test('with `last`, posts whose first message is gone are counted as kept, also when no post matches', async (t) => {
  const { discord, clearForum } = await beginForum(t);
  const lost = [3, 9].map((daysOld) => discord.thread({ daysOld, replies: 1 }));
  for (const post of lost) loseFirst(post);
  assert.match(await clearForum({ from: 'bots', last: 5 }), /^Deleted 0 posts from <#200>\. 2 posts kept, /);
  discord.thread({ daysOld: 5, by: robot });
  const person = discord.thread({ daysOld: 6, by: ann });
  assert.match(await clearForum({ from: 'bots', last: 5 }), /^Deleted 1 post from <#200>\. 2 posts kept, /);
  // One that is newer than those meant takes the place of none of them.
  for (const daysOld of [4, 7]) discord.thread({ daysOld, by: robot });
  assert.match(await clearForum({ from: 'bots', last: 2 }), /^Deleted 2 posts from <#200>\. 1 post kept, /);
  assert.deepEqual(discord.threads, [...lost, person]);
});

test('confirming a second clear of the same forum names the forum, not the channel of the command', async (t) => {
  const { discord, ask, channel, text } = await beginForum(t);
  for (let i = 0; i < 5; i++) discord.thread({ daysOld: 2 + i });
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') await wait(200);
    return null;
  };
  const [first, second] = [await ask(discord.moderator, 'clear', { channel }), await ask(discord.moderator, 'clear', { channel })];
  discord.press(discord.moderator, first.confirm, first.token);
  await until('the first deletion', () => discord.deletes().length > 0);
  const answer = discord.press(discord.moderator, second.confirm, second.token);
  await until('the refusal', () => /^<#200> is already being cleared\./.test(text(answer) ?? ''));
});

for (const inside of [true, false]) {
  test(`once the reply has expired, progress is ${inside ? 'never posted in a post, where it would count as a newer reply' : 'posted in the channel of the command, in posts'}`, async (t) => {
    const { discord, ask, channel, logged } = await beginForum(t);
    const post = discord.thread({ daysOld: 1, replies: 2 });
    for (let i = 0; i < 5; i++) discord.thread({ daysOld: 2 + i, replies: 2 });
    if (inside) discord.commandsIn = post.id;
    discord.intercept = async (r) => {
      if (r.method === 'DELETE') await wait(30);
      return null;
    };
    const { token, confirm } = await ask(discord.moderator, 'clear', { channel });
    discord.expired.add(discord.press(discord.moderator, confirm, token));
    await until('the end', () => logged.some((line) => line.includes('"clear.ended"')));
    const posted = discord.requests.filter((r) => r.method === 'POST' && /^\/channels\/\d+\/messages$/.test(r.path)).map((r) => r.path);
    assert.deepEqual(posted, inside ? [] : [`/channels/${discord.office.id}/messages`]);
    assert.deepEqual(discord.threads, []);
    if (!inside) await until('the final count', () => /^Clearing another channel.*\b6 posts deleted/.test(discord.office.messages.at(-1)?.content ?? ''));
  });
}

test('another channel can be named, and only that one is cleared', async (t) => {
  const { discord, ask, clear, channel } = await begin(t, quick).then((bot) => ({ ...bot, channel: bot.discord.channelId }));
  discord.commandsIn = discord.office.id;
  discord.post(3, { daysOld: 1 });
  const stays = discord.post(2, { daysOld: 1, to: discord.office });
  assert.match((await ask(discord.member, 'clear', { channel })).reply.text, /^You need \*\*Manage Messages\*\*.* in <#200> /);
  assert.match(await clear(discord.moderator, { channel }), /^Deleted 3 messages from <#200>\./);
  assert.equal(discord.messages.length, 0);
  assert.ok(stays.every((id) => discord.office.messages.some((m) => m.id === id)));
});

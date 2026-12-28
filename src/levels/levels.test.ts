import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { ChannelId, GuildId, Millis, RoleId, Snowflake, UserId } from '../core/index.ts';
import { openStore } from '../store/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser } from '../testing/browser.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { openPage } from '../testing/page.ts';
import { createLevels, levelForXp } from './index.ts';
import type { GatewayDispatchPayload } from 'discord-api-types/v10';
import { Picture } from '../discord/picture.ts';

const owner = '700' as Snowflake;
const [ann, bea, marker] = ['600', '10000', '999'] as Snowflake[] as [Snowflake, Snowflake, Snowflake];

interface Row { userId: string; xp: number; level: number; rank: number; xpIntoLevel: number; xpForNextLevel: number }
interface Page { items: Row[]; next: string | null }

/** The bot with the server's owner signed in, and levels on unless a test says otherwise. */
async function running(t: TestContext, { on = true } = {}) {
  const bot = await begin(t);
  const { discord } = bot;
  for (const who of [owner, ann, bea]) discord.memberRoles.set(who, []);
  const person = browser(bot);
  await person.signIn(owner);
  const at = `/api/servers/${discord.guildId}`;
  const headers = { origin: 'http://localhost:8080', 'content-type': 'application/json' };
  /** The leaderboard comes with a way in of its own, which signs in again after a restart. */
  let reader = person;
  const board = async (query = '') => reader.open(`${at}/leaderboard${query}`);
  const leaders = async (): Promise<Row[]> => ((await board()).json() as Page).items;
  const xp = async () => Object.fromEntries((await leaders()).map((one) => [one.userId, one.xp]));
  const change = async (config: Record<string, unknown>, enabled = true) => {
    const saved = ((await reader.open(`${at}/settings`)).json() as { levels: { config: object; revision: number } }).levels;
    const answer = await reader.open(`${at}/settings/levels`, { method: 'PUT', headers, body: { enabled, config: { ...saved.config, ...config }, revision: saved.revision } });
    assert.equal(answer.status, 200, answer.text);
  };
  const said = async (user: Snowflake, command: string, options: Record<string, string | number> = {}) => {
    const token = discord.command(user, command, options);
    await until(`an answer to /${command}`, () => bot.text(token));
    const reply = discord.replies.get(token)?.[0];
    assert.ok(reply);
    return reply;
  };
  /** Waits until everything sent so far has been counted: a last message from somebody else has been. */
  let marks = 0;
  const counted = async () => {
    const who = `${marker}${++marks}` as Snowflake;
    discord.say(who);
    await until('the messages to be counted', async () => (await xp())[who] !== undefined);
    const { [who]: _, ...rest } = await xp();
    return Object.fromEntries(Object.entries(rest).filter(([id]) => !id.startsWith(marker) || id === marker));
  };
  const signInAgain = async () => {
    reader = browser(bot);
    await reader.signIn(owner);
  };
  if (on) await said(owner, 'feature', { feature: 'levels', state: 'on' });
  return { ...bot, running: bot, person, board, leaders, xp, change, said, counted, signInAgain };
}

test('S22.1 a message a minute earns XP; a bot or a webhook earns none', async (t) => {
  const { discord, said, counted } = await running(t);
  discord.say(ann);
  discord.say(bea);
  discord.say('601' as Snowflake, { bot: true });
  discord.say('602' as Snowflake, { webhook: true });
  discord.say(discord.botId);
  discord.advance(30_000);
  discord.say(ann);
  assert.deepEqual(await counted(), { [ann]: 20, [bea]: 20 });
  discord.advance(31_000);
  discord.say(ann);
  assert.deepEqual(await counted(), { [ann]: 40, [bea]: 20 });
  assert.match((await said(ann, 'rank')).text, /with 40 XP/);
});

test('S22.2 the same message delivered twice earns XP once', async (t) => {
  const { discord, change, counted, stop, start, signInAgain } = await running(t);
  // With no wait between messages, only what is known of the message itself can stop it counting twice.
  await change({ cooldownSeconds: 0 });
  const sent = discord.say(ann);
  discord.dispatch('MESSAGE_CREATE', sent);
  assert.deepEqual(await counted(), { [ann]: 20 });
  await stop();
  await start();
  await signInAgain();
  discord.dispatch('MESSAGE_CREATE', sent);
  assert.deepEqual(await counted(), { [ann]: 20 });
});

test('S22.3 levels begin at 100 and 255 XP', async (t) => {
  assert.deepEqual([0, 99, 100, 254, 255, 474, 475].map(levelForXp), [0, 0, 1, 1, 2, 2, 3]);
  const { discord, change, counted, leaders } = await running(t);
  await change({ cooldownSeconds: 0, xpPerMessage: 99 });
  discord.say(ann);
  await counted();
  const of = async () => (await leaders()).find((one) => one.userId === ann);
  assert.deepEqual([(await of())?.level, (await of())?.xpIntoLevel, (await of())?.xpForNextLevel], [0, 99, 100]);
  await change({ xpPerMessage: 1 });
  discord.advance(1);
  discord.say(ann);
  await counted();
  assert.deepEqual([(await of())?.xp, (await of())?.level, (await of())?.xpIntoLevel, (await of())?.xpForNextLevel], [100, 1, 0, 155]);
  await change({ xpPerMessage: 155 });
  discord.advance(1);
  discord.say(ann);
  await counted();
  assert.deepEqual([(await of())?.xp, (await of())?.level], [255, 2]);
});

test('S22.4 /rank and /leaderboard are seen by everyone and list what the dashboard lists, ties by member ID', async (t) => {
  const { discord, change, said, leaders, board, counted, person } = await running(t);
  await change({ cooldownSeconds: 0 });
  assert.equal((await said(ann, 'leaderboard')).text, 'Nobody has any XP yet.');
  assert.equal((await said(ann, 'rank')).text, `<@${ann}> has no XP yet.`);
  // 10000 is after 600 as a number, though not as text.
  discord.say(bea);
  discord.say(ann);
  await counted();
  discord.advance(1);
  // Three messages, a millisecond apart so that each is a message of its own time.
  for (let at = 0; at < 3; at++) {
    discord.say('500' as Snowflake);
    discord.advance(1);
  }
  await counted();

  const rank = await said(ann, 'rank', { member: bea });
  assert.equal(rank.private, false);
  assert.match(rank.text, new RegExp(`^<@${bea}> is level 0, number \\d+ on the leaderboard, with 20 XP\\.\\n80 XP to level 1\\.$`));
  const listed = await leaders();
  const order = listed.map((one) => one.userId).filter((id) => [ann, bea, '500'].includes(id));
  assert.deepEqual(order, ['500', ann, bea]);
  assert.deepEqual(listed.map((one) => one.rank), listed.map((_, at) => at + 1));
  const shown = await said(ann, 'leaderboard');
  assert.equal(shown.private, false);
  assert.deepEqual([...shown.text.matchAll(/<@(\d+)>/g)].map((found) => found[1]), listed.slice(0, 10).map((one) => one.userId));
  // Any other command stays private.
  assert.equal((await said(ann, 'about')).private, true);

  for (let at = 0; at < 60; at++) discord.say(`7${1000 + at}` as Snowflake);
  await until('everybody to be listed', async () => (await board()).json().next !== null);
  const first = (await board()).json() as Page;
  assert.equal(first.items.length, 50);
  const rest = (await board(`?after=${first.next}`)).json() as Page;
  assert.equal(rest.items[0]?.rank, 51);
  assert.equal((await board('?after=x')).status, 400);
  assert.match((await said(ann, 'leaderboard')).text, /The whole list is on the dashboard/);

  const page = await openPage(t, person, `#/servers/${discord.guildId}`);
  await until('the leaderboard on the page', () => page.text.includes('Member 500: level 0, 60 XP'));
});

test('S22.5 nothing is earned in an excluded channel or its threads, and new rates apply to the next message', async (t) => {
  const { discord, change, counted, stop, start, signInAgain, person } = await running(t);
  const quiet = discord.addChannel('quiet');
  const thread = discord.thread({ parentId: quiet.id });
  const open = discord.thread({});
  const stage = discord.addChannel('talk', { type: 13 });
  const media = discord.addChannel('pictures', { type: 16 });
  await change({ excludedChannelIds: [quiet.id, stage.id, media.id], cooldownSeconds: 0 });
  const page = await openPage(t, person, `#/servers/${discord.guildId}`);
  // Looked for among the channels to exclude, because the page names channels in other places too.
  const offered = () => page.all((one) => one.tag === 'fieldset').map((one) => one.text).find((text) => text.startsWith('Channels where nothing is earned')) ?? '';
  await until('the dashboard to offer every channel that holds messages', () => offered().includes('talk') && offered().includes('pictures'));
  discord.say(ann, { channelId: stage.id });
  discord.say(ann, { channelId: quiet.id });
  discord.say(ann, { channelId: thread.id });
  discord.say(bea, { channelId: open.id });
  assert.deepEqual(await counted(), { [bea]: 20 });
  // Threads that were there before the bot connected are known too.
  await stop();
  await start();
  await signInAgain();
  discord.say(ann, { channelId: thread.id });
  assert.deepEqual(await counted(), { [bea]: 20 });
  await change({ xpPerMessage: 5 });
  discord.advance(1);
  discord.say(bea);
  assert.deepEqual(await counted(), { [bea]: 25 });
});

test('S22.6 XP outlasts a restart; with levels off, as they are at first, nothing is earned', async (t) => {
  const { discord, said, board, change, counted, stop, start, signInAgain } = await running(t, { on: false });
  discord.say(ann);
  assert.match((await said(ann, 'rank')).text, /Levels are turned off/);
  assert.match((await said(ann, 'leaderboard')).text, /Levels are turned off/);
  assert.equal((await board()).status, 409);
  await said(owner, 'feature', { feature: 'levels', state: 'on' });
  discord.advance(61_000);
  discord.say(bea);
  assert.deepEqual(await counted(), { [bea]: 20 });
  await stop();
  await start();
  await signInAgain();
  assert.deepEqual(await counted(), { [bea]: 20 });
  await change({}, false);
  discord.advance(61_000);
  discord.say(bea);
  assert.match((await said(bea, 'rank')).text, /Levels are turned off/);
  await change({}, true);
  assert.deepEqual(await counted(), { [bea]: 20 });
});

test('S22.5 an excluded channel that a clear replaces stays excluded', async (t) => {
  const { discord, ask, change, counted, person } = await running(t);
  const channels = 1n << 4n;
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | channels);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  const old = discord.addChannel('plans');
  await change({ excludedChannelIds: [old.id] });
  const { token, confirm } = await ask(discord.moderator, 'clear', { method: 'recreate', channel: old.id });
  discord.press(discord.moderator, confirm, token);
  const made = () => discord.others.find((one) => one.name === 'plans' && one.id !== old.id);
  await until('the channel to be replaced', () => !discord.others.some((one) => one.id === old.id) && made() !== undefined);
  const at = `/api/servers/${discord.guildId}`;
  const levels = async () => ((await person.open(`${at}/settings`)).json() as { levels: { config: { excludedChannelIds: string[] }; revision: number } }).levels;
  await until('the new channel to be excluded', async () => (await levels()).config.excludedChannelIds[0] === made()?.id);
  discord.say(ann, { channelId: made()?.id });
  assert.deepEqual(await counted(), {});
});

const guildId = '100' as GuildId;
const [first, second, third] = ['1', '2', '3'] as Snowflake[] as [UserId, UserId, UserId];
const [lounge, idle, hidden] = ['11', '12', '13'] as Snowflake[] as [ChannelId, ChannelId, ChannelId];
const [bronze, silver] = ['21', '22'] as Snowflake[] as [RoleId, RoleId];
const defaults = { xpPerMessage: 20, cooldownSeconds: 60, xpPerVoiceMinute: 5, excludedChannelIds: [hidden], rewards: [] as { level: number; roleId: RoleId }[] };

/** The levels module alone, so that each minute of Discord's clock can be named. */
function alone(t: TestContext, config: Partial<typeof defaults> = {}) {
  const folder = dataFolder(t);
  const opened = openStore(folder.path);
  assert.ok(opened.ok);
  const store = opened.value;
  folder.closeFirst(() => store.close());
  const given: [UserId, RoleId][] = [];
  const notes: unknown[] = [];
  const refuse = new Set<RoleId>();
  let now = 100 * 60_000;
  const levels = createLevels({
    access: { botCanGrant: (_: GuildId, role: RoleId) => refuse.has(role) ? { ok: false, error: { module: 'access', code: 'botOutranked' } } : { ok: true } } as never,
    discord: {
      guild: () => ({ afkChannelId: idle, roles: new Map([[bronze, { name: 'Bronze' }]]) }),
      requests: () => ({
        addRole: async (user: UserId, role: RoleId) => {
          given.push([user, role]);
          return { ok: true };
        },
      }),
      serverTime: () => now,
    } as never,
    settings: { read: () => ({ enabled: true, config: { ...defaults, ...config }, revision: 1 }) } as never,
    journal: { add: (_: unknown, __: GuildId, entry: unknown) => notes.push(entry) } as never,
    store,
    log: () => {},
  });
  // The first look only notes the minute.
  void levels.tick(now as Millis);
  const xp = (user: UserId) => store.read((tx) => tx.levels.xp(guildId, user));
  /** Moves the clock on by whole minutes, looking several times in each as the app does. */
  const pass = async (minutes: number) => {
    for (let at = 0; at < minutes * 4; at++) {
      now += 15_000;
      await levels.tick(now as Millis);
    }
  };
  const sits = (user: UserId, channelId: ChannelId | null) => levels.onVoicePresence({ guildId, userId: user, channelId });
  return { levels, xp, pass, sits, given, notes, refuse, later: (ms: number) => (now += ms) };
}

test('S23.1 two together in voice for ten minutes earn 50 XP each; one alone earns none', async (t) => {
  const { xp, pass, sits } = alone(t);
  sits(first, lounge);
  await pass(10);
  assert.equal(xp(first), 0);
  sits(second, lounge);
  await pass(10);
  assert.deepEqual([xp(first), xp(second)], [50, 50]);
  sits(second, null);
  await pass(10);
  assert.deepEqual([xp(first), xp(second)], [50, 50]);
});

test('S23.1 time that no tick saw is not made up', async (t) => {
  const { levels, xp, sits, later } = alone(t);
  sits(first, lounge);
  sits(second, lounge);
  await levels.tick(later(10 * 60_000) as Millis);
  assert.equal(xp(first), 0);
  const next = later(60_000);
  await levels.tick(next as Millis);
  // Neither the same minute again nor a clock set a little back counts twice.
  await levels.tick(next as Millis);
  await levels.tick((next - 60_000) as Millis);
  await levels.tick(next as Millis);
  assert.equal(xp(first), 5);
});

test('S23.2 the idle channel and excluded channels earn nothing, and a rate of 0 turns voice off', async (t) => {
  const { xp, pass, sits } = alone(t);
  for (const channel of [idle, hidden]) {
    sits(first, channel);
    sits(second, channel);
    await pass(3);
  }
  assert.deepEqual([xp(first), xp(second)], [0, 0]);
  const off = alone(t, { xpPerVoiceMinute: 0 });
  off.sits(first, lounge);
  off.sits(second, lounge);
  await off.pass(5);
  assert.equal(off.xp(first), 0);
});

test('S23.3 each reward is given as its level is reached, two at once where two are passed, and none is taken away', async (t) => {
  const rewards = [{ level: 1, roleId: bronze }, { level: 2, roleId: silver }, { level: 2, roleId: bronze }];
  const one = alone(t, { rewards, xpPerVoiceMinute: 100 });
  one.sits(first, lounge);
  one.sits(second, lounge);
  await one.pass(1);
  assert.deepEqual(one.given, [[first, bronze], [second, bronze]]);
  // 200 XP reaches no further level.
  await one.pass(1);
  assert.equal(one.given.length, 2);
  await one.pass(1);
  assert.deepEqual(one.given.slice(2).map((pair) => pair.join(' ')).sort(), [`${first} ${bronze}`, `${first} ${silver}`, `${second} ${bronze}`, `${second} ${silver}`]);
  // Staying there gives nothing again.
  await one.pass(1);
  assert.equal(one.given.length, 6);
  const both = alone(t, { rewards, xpPerMessage: 1000 });
  await both.levels.onMessage({ guildId, authorId: third, channelId: lounge, parentId: null, at: 0 as Millis, system: false, bot: false, webhook: false } as never);
  assert.deepEqual(both.given, [[third, bronze], [third, silver]]);
});

test('S23.4 a returning member is given the rewards of the levels reached, and a failure is noted once an hour', async (t) => {
  const { levels, xp, pass, sits, given, notes, refuse, later } = alone(t, { rewards: [{ level: 1, roleId: bronze }, { level: 50, roleId: silver }], xpPerVoiceMinute: 100 });
  sits(first, lounge);
  sits(second, lounge);
  await pass(2);
  assert.equal(xp(first), 200);
  given.length = 0;
  await levels.onMemberJoined(guildId, first);
  await levels.onMemberJoined(guildId, third);
  assert.deepEqual(given, [[first, bronze]]);
  refuse.add(bronze);
  await levels.onMemberJoined(guildId, first);
  await levels.onMemberJoined(guildId, second);
  assert.equal(notes.length, 1);
  later(3_600_000);
  await levels.onMemberJoined(guildId, first);
  assert.equal(notes.length, 2);
  assert.deepEqual(given, [[first, bronze]]);
});

test('S23.4 S23.5 reward roles are set on the dashboard, given for voice time and given again to who comes back', async (t) => {
  const bot = await running(t);
  const { discord, person, change, said, xp } = bot;
  const [botRole, low, top] = ['810', '801', '820'] as Snowflake[] as [Snowflake, Snowflake, Snowflake];
  discord.rolePermissions.set(botRole, 1n << 28n);
  for (const [id, name, position] of [[low, 'Regular', 5], [botRole, 'Bot', 10], [top, 'Top', 20]] as const) {
    discord.extraRoles.push({ id, name, position, managed: false });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: discord.role(id, name, position) });
  }
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  const at = `/api/servers/${discord.guildId}`;
  const put = async (rewards: unknown[]) => {
    const saved = ((await person.open(`${at}/settings`)).json() as { levels: { config: object; revision: number } }).levels;
    return person.open(`${at}/settings/levels`, { method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: { enabled: true, config: { ...saved.config, rewards }, revision: saved.revision } });
  };
  const above = await put([{ level: 1, roleId: top }]);
  assert.equal(above.status, 409, above.text);
  assert.match(above.text, /botOutranked/);
  // Somebody who may manage the server, but whose own role ranks below the one chosen.
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | (1n << 5n) | (1n << 28n));
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  const lower = browser(bot);
  await lower.signIn(discord.moderator);
  const saved = ((await lower.open(`${at}/settings`)).json() as { levels: { config: object; revision: number } }).levels;
  const outranked = await lower.open(`${at}/settings/levels`, { method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: { enabled: true, config: { ...saved.config, rewards: [{ level: 1, roleId: low }] }, revision: saved.revision } });
  assert.equal(outranked.status, 403, outranked.text);
  assert.match(outranked.text, /your highest role/);
  const many = await put(Array.from({ length: 51 }, (_, level) => ({ level: level + 1, roleId: low })));
  assert.equal(many.status, 400, many.text);
  // Switching levels on judges every reward's role; saving while they are on judges only the new ones.
  await change({ rewards: [{ level: 1, roleId: low }], xpPerVoiceMinute: 100 });
  const putAsLower = async (enabled: boolean) => {
    const now = ((await lower.open(`${at}/settings`)).json() as { levels: { config: object; revision: number } }).levels;
    return lower.open(`${at}/settings/levels`, { method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: { enabled, config: now.config, revision: now.revision } });
  };
  assert.equal((await putAsLower(true)).status, 200);
  await change({}, false);
  const switched = await putAsLower(true);
  assert.equal(switched.status, 403, switched.text);
  await change({}, true);
  const page = await openPage(t, person, `#/servers/${discord.guildId}`);
  const chosen = () => page.all((one) => one.attributes.get('name') === 'rewardRole').map((one) => one.value);
  await until('the reward on the dashboard', () => chosen().includes(low));
  await page.button('Add a reward').click();
  assert.deepEqual(chosen(), [low, '']);
  await page.all((one) => one.tag === 'button' && one.text === 'Remove')[1]!.click();
  assert.deepEqual(chosen(), [low]);
  // What the form holds is what is saved.
  await page.button('Add a reward').click();
  page.all((one) => one.attributes.get('name') === 'rewardLevel')[1]!.value = '7';
  page.all((one) => one.attributes.get('name') === 'rewardRole')[1]!.value = low;
  page.named('xpPerVoiceMinute').value = '150';
  const form = page.one((one) => one.tag === 'form' && one.all((inner) => inner.attributes.get('name') === 'xpPerVoiceMinute').length === 1);
  await Promise.all((form.listeners.get('submit') ?? []).map((listener) => listener({ shiftKey: false, preventDefault: () => {} })));
  await until('the form to be saved', async () => {
    const { config } = ((await person.open(`${at}/settings`)).json() as { levels: { config: { xpPerVoiceMinute: number; rewards: unknown[] } } }).levels;
    return config.xpPerVoiceMinute === 150 && config.rewards.length === 2;
  });
  discord.inVoice(ann, discord.channelId);
  discord.inVoice(bea, discord.channelId);
  // Someone who is not a person is no company, and earns nothing.
  discord.inVoice('601' as Snowflake, discord.channelId, { bot: true });
  /** Lets minutes of Discord's clock go by; a command tells the bot what time it is. */
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute++) {
      discord.advance(60_000);
      await said(owner, 'rank');
      await new Promise((done) => setTimeout(done, 60));
    }
  };
  await minutes(2);
  await until('the reward of both', () => [ann, bea].every((who) => discord.memberRoles.get(who)?.includes(low)));
  assert.equal((await xp())['601'], undefined);
  discord.leave(ann);
  discord.memberRoles.set(ann, []);
  discord.join(ann);
  await until('the reward again', () => discord.memberRoles.get(ann)?.includes(low));
  // Nobody is given a role before agreeing to the server's rules.
  discord.leave(ann);
  discord.memberRoles.set(ann, []);
  discord.join(ann, { pending: true });
  await new Promise((done) => setTimeout(done, 150));
  assert.ok(!discord.memberRoles.get(ann)?.includes(low));
  discord.updateMember(ann);
  await until('the reward after agreeing', () => discord.memberRoles.get(ann)?.includes(low));
  // Who is in a voice channel already is known after a restart too.
  const before = (await xp())[bea]!;
  await bot.stop();
  await bot.start();
  await bot.signInAgain();
  await minutes(3);
  await until('voice time to be counted after a restart', async () => (await xp())[bea]! > before);
});

const event = (t: string, d: object) => ({ op: 0, s: 1, t, d }) as unknown as GatewayDispatchPayload;
const state = (user: string, channel: string | null, bot = false) => event('VOICE_STATE_UPDATE', { guild_id: '100', user_id: user, channel_id: channel, member: { user: { id: user, bot } } });
const left = (user: string) => ({ guildId: '100', userId: user, channelId: null });

/** A server as Discord sends it, with these in one voice channel. */
const server = (there: { id: string; bot?: boolean }[]) => event('GUILD_CREATE', {
  id: '100', name: 'Office', owner_id: '700', member_count: 3, features: [], channels: [], roles: [], threads: [],
  members: there.map(({ id, bot = false }) => ({ user: { id, bot }, roles: [] })),
  voice_states: there.map(({ id }) => ({ user_id: id, channel_id: '11' })),
});

test('S23.1 who is in voice when a server arrives is told, without the bots', () => {
  const picture = new Picture();
  assert.deepEqual(picture.apply(server([{ id: '1' }, { id: '2', bot: true }])), [{ guildId: '100', userId: '1', channelId: '11' }]);
  assert.deepEqual(picture.apply(state('2', '12', true)), []);
  // Muting is no move.
  assert.deepEqual(picture.apply(state('1', '11')), []);
});

test('S23.1 who is in voice is forgotten when the server cannot be seen', () => {
  const lost = [event('GUILD_DELETE', { id: '100', unavailable: true }), event('GUILD_DELETE', { id: '100' }), event('READY', { user: { id: '300' }, guilds: [] })];
  for (const how of lost) {
    const picture = new Picture();
    picture.apply(server([{ id: '1' }]));
    assert.deepEqual(picture.apply(how), [left('1')], how.t ?? '');
  }
  // A server sent again takes the place of what was known.
  const picture = new Picture();
  picture.apply(server([{ id: '1' }]));
  assert.deepEqual(picture.apply(server([{ id: '2' }])), [left('1'), { guildId: '100', userId: '2', channelId: '11' }]);
});

const headers = { origin: 'http://localhost:8080', 'content-type': 'application/json' };
const [botRole, reward] = ['810', '801'] as Snowflake[] as [Snowflake, Snowflake];

/** The bot able to give a role that is the reward of level 1, which the moderator ranks below and may not give. */
async function rewarding(t: TestContext) {
  const bot = await running(t);
  const { discord, change, said } = bot;
  discord.rolePermissions.set(botRole, 1n << 28n);
  for (const [id, name, position] of [[reward, 'Regular', 5], [botRole, 'Bot', 10]] as const) {
    discord.extraRoles.push({ id, name, position, managed: false });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: discord.role(id, name, position) });
  }
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  /** Gives the moderator's role these permissions on top, at the bottom of the roles. */
  const also = (bits: bigint) => {
    discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | bits);
    discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  };
  await change({ rewards: [{ level: 1, roleId: reward }] });
  const correct = async (user: Snowflake, member: Snowflake, by: number, reason?: string) => (await said(user, 'xp', { member, change: by, ...(reason ? { reason } : {}) })).text;
  return { ...bot, also, correct };
}

const corrections = (bot: { folder: { path: string } }) => {
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  try {
    return db.prepare("SELECT details FROM log_entry WHERE kind = 'levels' AND summary = 'XP was corrected' ORDER BY id").all().map((row) => JSON.parse(String(row.details)) as unknown);
  } finally {
    db.close();
  }
};

test('S24.1 S24.4 XP is added and taken away, never below zero, each logged, and a role once given stays', async (t) => {
  const bot = await rewarding(t);
  const { discord, correct, xp } = bot;
  assert.match(await correct(owner, ann, 100, 'ran the quiz'), /now has 100 XP and is level 1\. Before: 0 XP\./);
  assert.ok(discord.memberRoles.get(ann)?.includes(reward));
  assert.match(await correct(owner, ann, 500), /now has 600 XP/);
  assert.equal((await xp())[ann], 600);
  const taken = await correct(owner, ann, -1000, 'a mistake');
  assert.match(taken, /now has 0 XP and is level 0\. Before: 600 XP\./);
  assert.match(taken, new RegExp(`Kept, although it is for a higher level: <@&${reward}>`));
  assert.equal((await xp())[ann], undefined);
  assert.ok(discord.memberRoles.get(ann)?.includes(reward));
  assert.deepEqual(corrections(bot), [
    { actor: owner, member: ann, change: 100, reason: 'ran the quiz' },
    { actor: owner, member: ann, change: 500, reason: null },
    { actor: owner, member: ann, change: -1000, reason: 'a mistake' },
  ]);
});

test('S24.3 S24.6 a correction is refused to who may not make it, and changes nothing', async (t) => {
  const bot = await rewarding(t);
  const { discord, also, correct, xp } = bot;
  const mod = discord.moderator;
  const nothing = async () => {
    assert.deepEqual(corrections(bot), []);
    assert.equal((await xp())[ann], undefined);
    assert.ok(!discord.memberRoles.get(ann)?.includes(reward));
  };
  assert.match(await correct(mod, ann, 50), /You need \*\*Manage Server\*\*/);
  also(1n << 5n);
  assert.match(await correct(mod, ann, 100), /you need \*\*Manage Roles\*\*/);
  also(1n << 28n);
  assert.match(await correct(mod, ann, 100), /your highest role/);
  discord.memberRoles.set(bea, [discord.moderatorRole]);
  assert.match(await correct(mod, bea, 5), /your highest role/);
  assert.match(await correct(mod, owner, 5), /Only the server owner can correct their own XP/);
  assert.match(await correct(owner, discord.botId, 5), /I earn none/);
  assert.match(await correct(owner, '555' as Snowflake, 5), /is not in this server/);
  discord.intercept = (r) => (r.path === `/guilds/${discord.guildId}/members/601` ? { status: 200, body: { user: { id: '601', username: 'handle', bot: true }, roles: [] } } : null);
  assert.match(await correct(owner, '601' as Snowflake, 5), /is a bot/);
  discord.intercept = () => null;
  assert.match(await correct(owner, ann, 0), /other than 0/);
  await nothing();
  // Below the reward's level no role is at stake, and their own XP is theirs to correct.
  assert.match(await correct(mod, mod, 50), /now has 50 XP/);
  assert.match(await correct(owner, owner, 5), /now has 5 XP/);
});

test('S24.7 the dashboard corrects XP with the same refusals', async (t) => {
  const bot = await rewarding(t);
  const { discord, person, also, xp } = bot;
  const post = (who: typeof person, member: string, body: unknown, from = headers) => who.open(`/api/servers/${discord.guildId}/members/${member}/xp`, { method: 'POST', headers: from, body });
  also((1n << 5n) | (1n << 28n));
  const lower = browser(bot);
  await lower.signIn(discord.moderator);
  const outranked = await post(lower, ann, { change: 100, reason: '' });
  assert.equal(outranked.status, 403, outranked.text);
  assert.equal((await post(person, '555', { change: 5 })).status, 400);
  assert.equal((await post(person, ann, { change: '5' })).status, 400);
  assert.equal((await post(person, ann, { change: 1.5 })).status, 400);
  assert.equal((await post(person, ann, { change: 5, reason: 'x'.repeat(401) })).status, 400);
  assert.equal((await post(person, ann, { change: 5, more: 1 })).status, 400);
  assert.equal((await post(person, ann, { change: 5 }, { ...headers, origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await xp())[ann], undefined);

  const page = await openPage(t, person, `#/servers/${discord.guildId}`);
  await until('the form', () => page.all((one) => one.attributes.get('name') === 'xpChange').length === 1);
  const fill = async (change: string) => {
    page.named('xpMember').value = `<@${ann}>`;
    page.named('xpChange').value = change;
    page.named('xpReason').value = 'from the page';
    await page.button('Change XP').click();
  };
  const shown = (wanted: RegExp) => page.all((one) => one.tag === 'p' && wanted.test(one.text)).length > 0;
  await fill('lots');
  await until('the refusal of a word', () => shown(/Give a whole number/));
  await fill('150');
  await until('what was done', () => shown(/Now 150 XP and level 1\. Before: 0 XP\. Given: Regular\./));
  await fill('-150');
  await until('what was kept', () => shown(/Kept, although it is for a higher level: Regular\./));
  assert.deepEqual(corrections(bot), [
    { actor: owner, member: ann, change: 150, reason: 'from the page' },
    { actor: owner, member: ann, change: -150, reason: 'from the page' },
  ]);
});

test('S24.6 a correction is refused while levels are off, or beyond the limits', async (t) => {
  const bot = await rewarding(t);
  const { correct, said, xp } = bot;
  assert.match(await correct(owner, ann, 1_000_000_001), /at most 1,000,000,000 either way/);
  assert.match(await correct(owner, ann, -1_000_000_001), /at most 1,000,000,000 either way/);
  await said(owner, 'feature', { feature: 'levels', state: 'off' });
  assert.match(await correct(owner, ann, 5), /turned off/);
  await said(owner, 'feature', { feature: 'levels', state: 'on' });
  assert.equal((await xp())[ann], undefined);
  assert.deepEqual(corrections(bot), []);
});

test('S24.3 a member who has not agreed to the rules gets the XP now and no role yet; a broken reason is made whole', async (t) => {
  const bot = await rewarding(t);
  const { discord, correct } = bot;
  discord.intercept = (r) => (r.path === `/guilds/${discord.guildId}/members/602` ? { status: 200, body: { user: { id: '602', username: 'new' }, roles: [], pending: true } } : null);
  assert.match(await correct(owner, '602' as Snowflake, 150, 'half \ud800'), /now has 150 XP/);
  discord.intercept = () => null;
  assert.equal(discord.requests.filter((r) => r.method === 'PUT' && r.path.endsWith(`/members/602/roles/${reward}`)).length, 0);
  assert.deepEqual(corrections(bot), [{ actor: owner, member: '602', change: 150, reason: 'half \ufffd' }]);
});

/** The levels module alone, with a journal and a judge of roles of the test's choosing. */
function corrector(t: TestContext, add: () => void, { rewards = [] as { level: number; roleId: RoleId }[], judging = (_: RoleId[]) => {} } = {}) {
  const folder = dataFolder(t);
  const opened = openStore(folder.path);
  assert.ok(opened.ok);
  const store = opened.value;
  folder.closeFirst(() => store.close());
  const levels = createLevels({
    access: {
      check: async () => ({ ok: true }), checkRank: async () => ({ ok: true }), botCanGrant: () => ({ ok: true }),
      checkGrantable: async (_: unknown, roles: RoleId[]) => {
        judging(roles);
        return { ok: true };
      },
    } as never,
    discord: {
      fetchMember: async () => ({ ok: true, value: { isBot: false, pendingScreening: false, roleIds: [] } }),
      requests: () => ({ addRole: async () => ({ ok: true }) }), serverTime: () => 0,
    } as never,
    settings: { read: () => ({ enabled: true, config: { ...defaults, rewards }, revision: 1 }) } as never,
    journal: { add } as never,
    store,
    log: () => {},
  });
  const actor = { guildId, userId: owner as string as UserId, via: 'command' } as const;
  return {
    store, adjust: (change: number) => levels.adjustXp(actor, ann as string as UserId, change, ''),
    xp: () => store.read((tx) => tx.levels.xp(guildId, ann as string as UserId)),
  };
}

test('S24.2 a correction whose log entry cannot be saved leaves the XP as it was', async (t) => {
  const bare = corrector(t, () => { throw new Error('no room for the entry'); });
  bare.store.transaction((tx) => { tx.guilds.ensure(guildId, 0 as Millis); tx.levels.correct(guildId, ann as string as UserId, 100); });
  await assert.rejects(bare.adjust(500), /no room for the entry/);
  assert.equal(bare.xp(), 100);
});

test('S24.5 XP earned while Discord is asked is kept, and a reward it brings into reach is judged too', async (t) => {
  const asked: RoleId[][] = [];
  const bare = corrector(t, () => {}, {
    rewards: [{ level: 1, roleId: '801' as RoleId }, { level: 2, roleId: '802' as RoleId }],
    // A member who earns while the actor is judged: enough that the same correction now reaches a second reward.
    judging: (roles) => {
      asked.push(roles);
      if (asked.length === 1) bare.store.transaction((tx) => {
        tx.guilds.ensure(guildId, 0 as Millis);
        tx.levels.creditVoice(guildId, ann as string as UserId, 200);
      });
    },
  });
  const corrected = await bare.adjust(100);
  assert.ok(corrected.ok);
  assert.deepEqual(asked, [['801'], ['802']]);
  assert.deepEqual([corrected.value.before, corrected.value.after, corrected.value.rewardsGiven], [200, 300, ['802']]);
  assert.equal(bare.xp(), 300);
});

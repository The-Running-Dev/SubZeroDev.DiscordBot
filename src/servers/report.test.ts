import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin } from '../testing/bot.ts';
import { browser } from '../testing/browser.ts';
import { openPage } from '../testing/page.ts';

const owner = '700' as Snowflake;
const [high, gift, prize] = ['801', '802', '803'] as Snowflake[] as [Snowflake, Snowflake, Snowflake];
const bit = (at: number) => 1n << BigInt(at);
const [ban, manageServer, manageMessages, send, view] = [bit(2), bit(5), bit(13), bit(11), bit(10)];
/** Everything the bot asks for when it is invited. */
const everything = 1116961090646n;

/** A server where the bot has everything, and its owner signed in to the dashboard. */
async function setUp(t: TestContext) {
  const bot = await begin(t);
  const { discord } = bot;
  const allow = (permissions: bigint) => {
    discord.rolePermissions.set(discord.moderatorRole, permissions);
    discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 10) });
  };
  allow(everything);
  discord.memberRoles.set(owner, []);
  const person = browser(bot);
  await person.signIn(owner);
  const at = `/api/servers/${discord.guildId}`;
  const headers = { origin: 'http://localhost:8080' };
  const report = async (as = person) => {
    const answer = await as.open(`${at}/permissions`);
    assert.equal(answer.status, 200, answer.text);
    return answer.json();
  };
  const set = async (feature: string, enabled: boolean, config: object = {}, revision = 0) => {
    const answer = await person.open(`${at}/settings/${feature}`, { method: 'PUT', headers, body: { enabled, config, revision } });
    assert.equal(answer.status, 200, answer.text);
  };
  /** A channel where the bot is denied this. */
  const shut = (name: string, denied: bigint) => discord.addChannel(name, { overwrites: [{ id: discord.botId, type: 1, allow: '0', deny: String(denied) }] });
  const page = async () => (await openPage(t, person, `#/servers/${discord.guildId}`)).text;
  return { bot, discord, person, at, headers, allow, report, set, shut, page };
}

const gap = (feature: string, capability: string, missing: string[], channelIds: string[] = [], rest: object = {}) =>
  ({ feature, capability, missing, channelIds, hiddenChannels: 0, roleIds: [], ...rest });

test('S25.1 a permission taken from the bot in one channel is named with the channel, until it is given back', async (t) => {
  const { discord, report, shut, page } = await setUp(t);
  const news = shut('news', manageMessages);
  assert.deepEqual(await report(), [gap('clearing', 'clearInPlace', ['manageMessages'], [news.id])]);
  assert.match(await page(), /Clearing, deleting messages: I need Manage Messages in # news\./);

  news.overwrites = [];
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(news));
  assert.deepEqual(await report(), []);
  assert.match(await page(), /Nothing is missing for what is turned on\./);
});

test('S25.2 a permission the bot lacks everywhere is named for the whole server', async (t) => {
  const { allow, report, page, discord } = await setUp(t);
  allow(everything & ~ban);
  assert.deepEqual(await report(), [gap('moderation', 'ban', ['banMembers'])]);
  assert.match(await page(), /Moderation, banning members: I need Ban Members in the whole server\./);

  discord.addChannel('news');
  allow(everything & ~manageMessages);
  assert.deepEqual(await report(), [gap('clearing', 'clearInPlace', ['manageMessages'])]);
});

test('S25.3 a welcome, goodbye or log channel the bot cannot post in is listed under its feature', async (t) => {
  const { report, set, shut } = await setUp(t);
  const [log, hello, bye] = [shut('log', send), shut('hello', send), shut('bye', send)];
  await set('general', true, { logChannelId: log.id, timeZone: 'UTC' });
  await set('welcome', true, { channelId: hello.id, text: 'Hello {member}' });
  await set('goodbye', true, { channelId: bye.id, text: 'Bye {member}' });
  assert.deepEqual(await report(), [
    gap('general', 'post', ['sendMessages'], [log.id]),
    gap('welcome', 'post', ['sendMessages'], [hello.id]),
    gap('goodbye', 'post', ['sendMessages'], [bye.id]),
  ]);
});

test('S25.4 an automatic, self-chosen or reward role that has moved above the bot is listed', async (t) => {
  const { discord, person, at, headers, report, set, page } = await setUp(t);
  const roles = [[high, 'High'], [gift, 'Gift'], [prize, 'Prize']] as const;
  const place = (id: Snowflake, name: string, position: number, event = 'GUILD_ROLE_UPDATE') => {
    const known = discord.extraRoles.find((one) => one.id === id);
    if (known) known.position = position;
    else discord.extraRoles.push({ id, name, position, managed: false });
    discord.dispatch(event, { guild_id: discord.guildId, role: discord.role(id, name, position) });
  };
  for (const [id, name] of roles) place(id, name, 1, 'GUILD_ROLE_CREATE');
  await set('autoRoles', true, { roleIds: [high] });
  await set('selfRoles', true);
  const made = await person.open(`${at}/self-roles`, {
    method: 'POST', headers, body: { channelId: discord.channelId, text: 'Pick', style: 'buttons', onePick: false, options: [{ roleId: gift, label: 'Gift', emoji: null }] },
  });
  assert.equal(made.status, 201, made.text);
  await set('levels', true, { xpPerMessage: 20, cooldownSeconds: 60, xpPerVoiceMinute: 5, excludedChannelIds: [], rewards: [{ level: 5, roleId: prize }] });
  assert.deepEqual(await report(), []);

  for (const [id, name] of roles) place(id, name, 20);
  const above = (feature: string, role: Snowflake) => gap(feature, 'grantRoles', [], [], { roleIds: [role] });
  assert.deepEqual(await report(), [above('autoRoles', high), above('selfRoles', gift), above('levels', prize)]);
  assert.match(await page(), /Automatic roles, giving roles: High ranks equal to or above my highest role\./);

  // Without Manage Roles as well, both are said at once.
  discord.rolePermissions.set(discord.moderatorRole, everything & ~bit(28));
  place(discord.moderatorRole, 'Moderator', 10);
  assert.deepEqual((await report()).filter((one: { feature: string }) => one.feature === 'autoRoles'), [gap('autoRoles', 'grantRoles', ['manageRoles']), above('autoRoles', high)]);
});

test('a self-role channel where the bot cannot attach files is not listed', async (t) => {
  const { discord, person, at, headers, report, set, shut } = await setUp(t);
  discord.extraRoles.push({ id: gift, name: 'Gift', position: 1, managed: false });
  discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: discord.role(gift, 'Gift', 1) });
  const room = shut('roles', bit(15));
  await set('selfRoles', true);
  const made = await person.open(`${at}/self-roles`, {
    method: 'POST', headers, body: { channelId: room.id, text: 'Pick', style: 'buttons', onePick: false, options: [{ roleId: gift, label: 'Gift', emoji: null }] },
  });
  assert.equal(made.status, 201, made.text);
  assert.deepEqual(await report(), []);
});

test('S25.5 a feature that is off is not listed', async (t) => {
  const { allow, report, set, shut } = await setUp(t);
  const hello = shut('hello', send);
  allow(everything & ~ban & ~manageMessages);
  await set('welcome', false, { channelId: hello.id, text: 'Hello {member}' });
  await set('clearing', false);
  await set('moderation', false, { rule: null });
  assert.deepEqual(await report(), []);
});

test('S25.6 channels the reader cannot see are given only as a number', async (t) => {
  const { bot, discord, report, shut } = await setUp(t);
  discord.rolePermissions.set(discord.helperRole, manageServer);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  const seen = shut('news', manageMessages);
  const secret = shut('secret', manageMessages);
  secret.overwrites.push({ id: discord.helperRole, type: 0, allow: '0', deny: String(view) });
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(secret));
  const reader = browser(bot);
  await reader.signIn(discord.helper);
  assert.deepEqual(await report(reader), [gap('clearing', 'clearInPlace', ['manageMessages'], [seen.id], { hiddenChannels: 1 })]);
  const text = (await openPage(t, reader, `#/servers/${discord.guildId}`)).text;
  assert.match(text, /in # news, 1 channel you cannot see\./);
  assert.doesNotMatch(text, /secret/);
});

test('S25.7 with nothing missing the page says so, and without Manage Server it is refused', async (t) => {
  const { bot, discord, at, report, page } = await setUp(t);
  assert.deepEqual(await report(), []);
  assert.match(await page(), /Nothing is missing for what is turned on\./);
  const member = browser(bot);
  await member.signIn(discord.member);
  assert.equal((await member.open(`${at}/permissions`)).status, 403);
  assert.doesNotMatch((await openPage(t, member, `#/servers/${discord.guildId}`)).text, /Missing permissions/);
});

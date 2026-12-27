import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { GuildId, Millis, Snowflake } from '../core/index.ts';
import type { MemberView } from '../discord/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import { openPage } from '../testing/page.ts';
import { createRoles } from './index.ts';

const owner = '700' as Snowflake;
const [regular, high, top, managed, botRole, newcomer, second] = ['801', '802', '820', '805', '810', '901', '902'] as Snowflake[] as [Snowflake, Snowflake, Snowflake, Snowflake, Snowflake, Snowflake, Snowflake];
const manageServer = 1n << 5n;
const manageRoles = 1n << 28n;

interface Saved { enabled: boolean; config: Record<string, unknown>; revision: number }

/** The bot with a role of its own above the ones to be given, and people signed in who set it up. */
async function running(t: TestContext) {
  const bot = await begin(t, {}, undefined, {}, { postingEvery: 20 });
  const { discord } = bot;
  discord.memberRoles.set(owner, []);
  const addRole = (id: Snowflake, name: string, position: number, isManaged = false) => {
    discord.extraRoles.push({ id, name, position, managed: isManaged });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: { ...discord.role(id, name, position), managed: isManaged } });
  };
  discord.rolePermissions.set(botRole, manageRoles);
  addRole(regular, 'Regular', 1);
  addRole(high, 'High', 5);
  addRole(managed, 'Managed', 1, true);
  addRole(botRole, 'Bot', 10);
  addRole(top, 'Top', 20);
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  return { bot, ...bot, ...(await signedIn(bot, owner)) };
}

async function signedIn(bot: Running, userId: Snowflake) {
  const person = browser(bot);
  await person.signIn(userId);
  const at = `/api/servers/${bot.discord.guildId}`;
  const settings = async () => (await person.open(`${at}/settings`)).json() as Record<'welcome' | 'goodbye' | 'autoRoles', Saved>;
  const put = async (feature: 'welcome' | 'goodbye' | 'autoRoles', enabled: boolean, config: Record<string, unknown>) =>
    person.open(`${at}/settings/${feature}`, { method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: { enabled, config, revision: (await settings())[feature].revision } });
  const save = async (feature: 'welcome' | 'goodbye' | 'autoRoles', config: Record<string, unknown>) => {
    const saved = await put(feature, true, config);
    assert.equal(saved.status, 200, saved.text);
  };
  const log = async () => (await person.open(`${at}/log`)).json().items as { kind: string; summary: string; details: Record<string, unknown> }[];
  return { person, settings, put, save, log };
}

type Posted = { content: string; allowed_mentions: unknown };
const posts = ({ discord }: Running) => discord.requests.filter((r) => r.method === 'POST' && r.path === `/channels/${discord.channelId}/messages`).map((r) => r.body as Posted);
const posted = (bot: Running, count: number) => until(`${count} posts`, () => posts(bot).length >= count && posts(bot));
const given = ({ discord }: Running) => discord.requests.filter((r) => r.method === 'PUT' && r.path.includes('/roles/')).map((r) => r.path);
const gives = (user: Snowflake, role: Snowflake) => `/guilds/100/members/${user}/roles/${role}`;
/** Long enough for what the stand-in sent to have been acted on. */
const settle = () => wait(150);

test('S19.1 a joining member is greeted with the placeholders filled in, and only they can be notified', async (t) => {
  const { bot, discord, save } = await running(t);
  await save('welcome', { channelId: discord.channelId, text: 'Hi {member}, welcome to {server}, you are number {count}' });
  discord.join(newcomer);
  const [welcome] = await posted(bot, 1);
  assert.equal(welcome?.content, 'Hi <@901>, welcome to Server, you are number 4');
  assert.deepEqual(welcome?.allowed_mentions, { parse: [], users: ['901'] });
});

test('S19.2 a member who leaves gets one goodbye with their name and nobody is notified; both are off until turned on', async (t) => {
  const { bot, discord, save, settings } = await running(t);
  const before = await settings();
  assert.deepEqual([before.welcome.enabled, before.goodbye.enabled, before.autoRoles.enabled], [false, false, false]);
  discord.join(newcomer);
  discord.leave(newcomer);
  await settle();
  assert.equal(posts(bot).length, 0);
  await save('goodbye', { channelId: discord.channelId, text: '{member} has left {server}, {count} remain' });
  discord.join(second);
  discord.leave(second, { name: 'Sam' });
  await posted(bot, 1);
  await settle();
  assert.deepEqual(posts(bot).map((one) => [one.content, one.allowed_mentions]), [['Sam has left Server, 3 remain', { parse: [] }]]);
});

test('S19.3 a name or text with @everyone or a role mention notifies nobody', async (t) => {
  const { bot, discord, save } = await running(t);
  await save('welcome', { channelId: discord.channelId, text: '@everyone <@&600> hello {member}' });
  await save('goodbye', { channelId: discord.channelId, text: 'bye {member}' });
  discord.join(newcomer, { name: '@everyone' });
  await posted(bot, 1);
  discord.leave(newcomer, { name: '@everyone <@&600> **{count}**' });
  const [welcome, goodbye] = await posted(bot, 2);
  assert.deepEqual(welcome?.allowed_mentions, { parse: [], users: ['901'] });
  assert.deepEqual(goodbye?.allowed_mentions, { parse: [] });
  // Formatting and mentions in a name are shown, not applied, and a placeholder in a name stays a name.
  assert.equal(goodbye?.content, 'bye @everyone \\<@&600\\> \\*\\*{count}\\*\\*');
});

test('S19.4 a joining member gets the chosen roles, after rule screening where there is any', async (t) => {
  const { bot, discord, save } = await running(t);
  await save('welcome', { channelId: discord.channelId, text: 'hi {member}' });
  await save('autoRoles', { roleIds: [regular, high] });
  discord.join(newcomer);
  await until('both roles', () => given(bot).length === 2);
  assert.deepEqual(given(bot), [gives(newcomer, regular), gives(newcomer, high)]);
  assert.deepEqual(discord.memberRoles.get(newcomer), [regular, high]);

  discord.join(second, { pending: true });
  await posted(bot, 2);
  await settle();
  assert.equal(given(bot).length, 2);
  discord.updateMember(second, { pending: true });
  discord.updateMember(second);
  discord.updateMember(second);
  await until('the roles of the second', () => given(bot).length === 4);
  await settle();
  assert.deepEqual(given(bot).slice(2), [gives(second, regular), gives(second, high)]);
});

test('S19.5 a role at or above the admin or the bot, or managed by an integration, cannot be chosen', async (t) => {
  const { bot, discord, put, settings } = await running(t);
  discord.rolePermissions.set(discord.helperRole, manageServer | manageRoles);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  const admin = await signedIn(bot, discord.helper);
  const refused = async (answer: Promise<{ status: number; text: string }>, status: number, says: RegExp) => {
    const got = await answer;
    assert.equal(got.status, status, got.text);
    assert.match(got.text, says);
  };
  await refused(admin.put('autoRoles', true, { roleIds: [high] }), 403, /your highest role/);
  await refused(admin.put('autoRoles', true, { roleIds: [discord.helperRole] }), 403, /your highest role/);
  await refused(put('autoRoles', true, { roleIds: [top] }), 409, /above mine/);
  await refused(put('autoRoles', true, { roleIds: [botRole] }), 409, /above mine/);
  await refused(put('autoRoles', true, { roleIds: [managed] }), 400, /integration/);
  await refused(put('autoRoles', true, { roleIds: [discord.guildId] }), 400, /gone or is managed/);
  assert.deepEqual((await settings()).autoRoles, { enabled: false, config: { roleIds: [] }, revision: 0 });
  assert.equal((await admin.put('autoRoles', true, { roleIds: [regular] })).status, 200);

  // A role kept from before is left alone, but switching the feature on judges it again.
  assert.equal((await put('autoRoles', false, { roleIds: [high] })).status, 200);
  await refused(admin.put('autoRoles', true, { roleIds: [high] }), 403, /your highest role/);

  discord.rolePermissions.set(discord.helperRole, manageServer);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  await refused(admin.put('autoRoles', false, { roleIds: [regular] }), 403, /needs Manage Roles/);
  discord.rolePermissions.set(botRole, 0n);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(botRole, 'Bot', 10) });
  await refused(put('autoRoles', true, { roleIds: [regular] }), 409, /I need Manage Roles/);
});

test('S19.5 the dashboard says why a chosen role is refused, and keeps what was ticked', async (t) => {
  const { person } = await running(t);
  const page = await openPage(t, person, '#/servers/100');
  const made = page.one((one) => one.tag === 'form' && one.all((box) => box.attributes.get('name') === 'autoRole').length > 0);
  const boxes = made.all((box) => box.tag === 'input');
  assert.equal(boxes.find((box) => box.value === managed)?.disabled, true);
  for (const box of boxes) if (box.value === top || box.attributes.get('name') !== 'autoRole') box.checked = true;
  await Promise.all((made.listeners.get('submit') ?? []).map((listener) => listener({ shiftKey: false, preventDefault: () => {} })));
  assert.match(made.text, /ranks equal to or above mine/);
  assert.equal(boxes.find((box) => box.value === top)?.checked, true);
});

test('S19.6 the same join delivered twice gives one welcome', async (t) => {
  const { bot, discord, save } = await running(t);
  await save('welcome', { channelId: discord.channelId, text: 'hi {member}' });
  discord.join(newcomer, { joinedAt: '2026-01-01T00:00:00.000Z' });
  discord.join(newcomer, { joinedAt: '2026-01-01T00:00:00.000Z' });
  await posted(bot, 1);
  await settle();
  assert.equal(posts(bot).length, 1);
  // Joining again is a new join.
  discord.leave(newcomer);
  discord.join(newcomer, { joinedAt: '2026-01-02T00:00:00.000Z' });
  await posted(bot, 2);
});

test('S19.2 a leave delivered twice gives one goodbye and counts one member less', async (t) => {
  const { bot, discord, save } = await running(t);
  await save('goodbye', { channelId: discord.channelId, text: '{member} left, {count} remain' });
  discord.join(newcomer);
  discord.leave(newcomer);
  discord.leave(newcomer);
  await posted(bot, 1);
  await settle();
  assert.deepEqual(posts(bot).map((one) => one.content), ['Newcomer left, 3 remain']);
  // Having joined again, they can leave again.
  discord.join(newcomer, { joinedAt: '2026-01-03T00:00:00.000Z' });
  discord.leave(newcomer, { name: 'https://example.com/a discord.gg/b' });
  await posted(bot, 2);
  assert.equal(posts(bot)[1]?.content, 'https:\u200b/\u200b/example.com\u200b/a discord.gg\u200b/b left, 3 remain');
});

test('S19.7 when a role can no longer be given, the member is still welcomed and the log says it once', async (t) => {
  const { bot, discord, save, log } = await running(t);
  await save('welcome', { channelId: discord.channelId, text: 'hi {member}' });
  await save('autoRoles', { roleIds: [high, regular] });
  discord.extraRoles.find((one) => one.id === high)!.position = 30;
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(high, 'High', 30) });
  discord.join(newcomer);
  discord.join(second);
  await posted(bot, 2);
  await until('the other role of both', () => given(bot).length === 2);
  await settle();
  // What Discord would refuse is not asked of it.
  assert.deepEqual(given(bot).sort(), [gives(newcomer, regular), gives(second, regular)]);
  const entries = (await log()).filter((entry) => entry.kind === 'problem');
  assert.deepEqual(entries.map((entry) => [entry.summary, entry.details.role, entry.details.cause]), [['An automatic role could not be given', 'High', 'The role ranks equal to or above mine']]);
});

test('S19.7 the next entry comes after an hour, and each feature has its own', async () => {
  let now = 1_000_000;
  const added: string[] = [];
  const roles = createRoles({
    access: { botCanGrant: () => ({ ok: false, error: { module: 'access', code: 'botOutranked' } }) } as never,
    discord: {
      guild: () => ({ name: 'Server', memberCount: 1, roles: new Map() }) as never,
      requests: () => ({ post: async () => ({ ok: false, error: { module: 'discord', code: 'forbidden' } }) }) as never,
      serverTime: () => now as Millis,
    } as never,
    settings: { read: (_, feature) => ({ enabled: true, revision: 1, config: feature === 'autoRoles' ? { roleIds: ['801'] } : { channelId: '200', text: 'hi' } }) as never },
    journal: { add: (_, __, entry) => { added.push(entry.summary); return '1' as never; } },
    store: { transaction: (run: (tx: never) => unknown) => run(undefined as never) } as never,
    log: () => {},
  });
  const member = { userId: '901', roleIds: [], pendingScreening: false } as unknown as MemberView;
  const join = () => roles.onMemberJoined('100' as GuildId, member);
  await join();
  await join();
  assert.equal(added.length, 2);
  now += 3_599_999;
  await join();
  assert.equal(added.length, 2);
  now += 1;
  await join();
  assert.equal(added.length, 4);
});

test('S19.8 a text over 1,500 characters and an 11th role are refused', async (t) => {
  const { bot, discord, put } = await running(t);
  const long = 'a'.repeat(1501);
  for (const feature of ['welcome', 'goodbye'] as const) {
    assert.equal((await put(feature, true, { channelId: discord.channelId, text: long })).status, 400);
    assert.equal((await put(feature, true, { channelId: discord.channelId, text: long.slice(1) })).status, 200);
    assert.equal((await put(feature, true, { channelId: null, text: 'hi' })).status, 400);
    assert.equal((await put(feature, true, { channelId: discord.channelId, text: '  ' })).status, 400);
    assert.equal((await put(feature, true, { channelId: '12345', text: 'hi' })).status, 400);
  }
  const eleven = Array.from({ length: 11 }, (_, at) => String(840 + at));
  const refused = await put('autoRoles', true, { roleIds: eleven });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.text, /at most 10/);
  assert.equal(bot.discord.requests.filter((r) => r.path.includes('/roles/')).length, 0);
});

test('/feature switches the three, and says what is missing', async (t) => {
  const { bot, discord, save } = await running(t);
  const feature = async (name: string, state: string) => (await bot.ask(owner, 'feature', { feature: name, state })).reply.text ?? '';
  assert.match(await feature('welcome', 'on'), /channel and text on the dashboard first/);
  await save('welcome', { channelId: discord.channelId, text: 'hi {member}' });
  assert.match(await feature('welcome', 'off'), /The welcome is now off/);
  assert.match(await feature('welcome', 'on'), /The welcome is now on/);
  assert.match(await feature('goodbye', 'on'), /channel and text on the dashboard first/);
  await save('goodbye', { channelId: discord.channelId, text: 'bye {member}' });
  assert.match(await feature('goodbye', 'off'), /The goodbye is now off/);
  assert.match(await feature('goodbye', 'on'), /The goodbye is now on/);
  assert.match(await feature('autoRoles', 'on'), /Automatic roles are now on/);
});

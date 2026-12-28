import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import type { FakeRow } from '../testing/discord.ts';
import { openPage } from '../testing/page.ts';

const owner = '700' as Snowflake;
const [red, blue, high, managed, botRole] = ['801', '802', '820', '805', '810'] as Snowflake[] as [Snowflake, Snowflake, Snowflake, Snowflake, Snowflake];
const manageServer = 1n << 5n;
const manageRoles = 1n << 28n;

interface Option { roleId: Snowflake; label: string; emoji: string | null }
interface View { id: string; channelId: Snowflake; messageId: Snowflake | null; missing: boolean; text: string; style: string; onePick: boolean; options: Option[] }

const offer = (roleId: Snowflake, label: string, emoji: string | null = null): Option => ({ roleId, label, emoji });
const colours = [offer(red, 'Red'), offer(blue, 'Blue', '🔵')];

/** Sends what a signed-in person's browser sends. */
async function signedIn(bot: Running, userId: Snowflake) {
  const person = browser(bot);
  await person.signIn(userId);
  const at = `/api/servers/${bot.discord.guildId}/self-roles`;
  const headers = { origin: 'http://localhost:8080', 'content-type': 'application/json' };
  const input = (changes: Record<string, unknown> = {}) => ({ channelId: bot.discord.channelId, text: 'Pick a colour', style: 'buttons', onePick: false, options: colours, ...changes });
  const create = (changes: Record<string, unknown> = {}) => person.open(at, { method: 'POST', headers, body: input(changes) });
  const made = async (changes: Record<string, unknown> = {}): Promise<View> => {
    const answer = await create(changes);
    assert.equal(answer.status, 201, answer.text);
    return answer.json();
  };
  const update = (id: string, changes: Record<string, unknown> = {}) => person.open(`${at}/${id}`, { method: 'PUT', headers, body: input(changes) });
  const remove = (id: string) => person.open(`${at}/${id}`, { method: 'DELETE', headers });
  const list = async (): Promise<View[]> => (await person.open(at)).json();
  return { person, create, made, update, remove, list };
}

/** The bot with a role of its own above the ones to be chosen, and the server's owner signed in. */
async function running(t: TestContext) {
  const bot = await begin(t);
  const { discord } = bot;
  discord.memberRoles.set(owner, []);
  const addRole = (id: Snowflake, name: string, position: number, isManaged = false) => {
    discord.extraRoles.push({ id, name, position, managed: isManaged });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: { ...discord.role(id, name, position), managed: isManaged } });
  };
  discord.rolePermissions.set(botRole, manageRoles);
  addRole(red, 'Red', 1);
  addRole(blue, 'Blue', 1);
  addRole(managed, 'Managed', 1, true);
  addRole(botRole, 'Bot', 10);
  addRole(high, 'High', 20);
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  const admin = await signedIn(bot, owner);
  const enable = async () => {
    const answer = discord.command(owner, 'feature', { feature: 'selfRoles', state: 'on' });
    await until('self roles on', () => bot.text(answer));
  };
  await enable();

  const shown = (id: Snowflake | null) => discord.messages.find((one) => one.id === id);
  const buttons = (rows: FakeRow[] = []) => rows.flatMap((row) => row.components);
  /** Presses or picks, and waits for what the member is told. */
  const choose = async (view: View, id: string, values?: string[], user = discord.member) => {
    const token = discord.choose(user, view.messageId as Snowflake, id, values);
    return until('an answer to the choice', () => bot.text(token));
  };
  const held = (user = discord.member) => [...(discord.memberRoles.get(user) ?? [])].sort();
  return { ...bot, ...admin, running: bot, shown, buttons, choose, held };
}

test('S20.1 a button gives its role and takes it away again; a menu leaves exactly what was chosen', async (t) => {
  const { discord, made, shown, buttons, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [high]);
  const view = await made();
  assert.equal(shown(view.messageId)?.content, 'Pick a colour');
  assert.deepEqual(buttons(shown(view.messageId)?.components).map((one) => [one.custom_id, one.label, one.emoji?.name]), [
    [`selfrole:${red}`, 'Red', undefined], [`selfrole:${blue}`, 'Blue', '🔵'],
  ]);
  assert.equal(await choose(view, `selfrole:${red}`), `You now have <@&${red}>.`);
  assert.equal(await choose(view, `selfrole:${blue}`), `You now have <@&${blue}>.`);
  assert.deepEqual(held(), [red, blue, high]);
  assert.equal(await choose(view, `selfrole:${red}`), `You no longer have <@&${red}>.`);
  assert.deepEqual(held(), [blue, high]);

  const menu = await made({ style: 'menu', options: colours });
  const [list] = buttons(shown(menu.messageId)?.components);
  assert.deepEqual([list?.type, list?.max_values, list?.options?.map((one) => one.value)], [3, 2, [red, blue]]);
  await choose(menu, 'selfrole', [red]);
  assert.deepEqual(held(), [red, high]);
  await choose(menu, 'selfrole', [red, blue]);
  assert.deepEqual(held(), [red, blue, high]);
  await choose(menu, 'selfrole', []);
  // What the message does not offer stays.
  assert.deepEqual(held(), [high]);
});

test('S20.2 with one pick only, a second choice takes the first away, also when both come at once', async (t) => {
  const { discord, made, shown, buttons, choose, held } = await running(t);
  const view = await made({ onePick: true });
  await choose(view, `selfrole:${red}`);
  assert.equal(await choose(view, `selfrole:${blue}`), `You now have <@&${blue}>. You no longer have <@&${red}>.`);
  assert.deepEqual(held(), [blue]);

  discord.memberRoles.set(discord.member, []);
  // Changing a role is slow here, so the second press is looked at while the first is still at work.
  discord.intercept = async (request) => {
    if (request.method === 'PUT' && request.path.includes('/roles/')) await wait(150);
    return null;
  };
  await Promise.all([choose(view, `selfrole:${red}`), choose(view, `selfrole:${blue}`)]);
  assert.equal(held().length, 1);
  discord.intercept = () => null;

  const menu = await made({ style: 'menu', onePick: true });
  assert.equal(buttons(shown(menu.messageId)?.components)[0]?.max_values, 1);
  discord.memberRoles.set(discord.member, [red]);
  await choose(menu, 'selfrole', [blue]);
  assert.deepEqual(held(), [blue]);
});

test('S20.3 offering needs Manage Server and Manage Roles, and only roles below the person and the bot', async (t) => {
  const { discord, running: bot, create, list } = await running(t);
  const allow = (bits: bigint) => {
    discord.rolePermissions.set(discord.helperRole, bits);
    discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  };
  const refused = async (answer: Promise<{ status: number; text: string }>, status: number, says: RegExp) => {
    const got = await answer;
    assert.equal(got.status, status, got.text);
    assert.match(got.text, says);
  };
  const helper = await signedIn(bot, discord.helper);
  allow(manageRoles);
  await refused(helper.create(), 403, /Manage Server/);
  allow(manageServer);
  await refused(helper.create(), 403, /Manage Roles/);
  allow(manageServer | manageRoles);
  await refused(helper.create({ options: [offer(high, 'High')] }), 403, /your highest role/);
  await refused(create({ options: [offer(red, 'Red'), offer(high, 'High')] }), 409, /above mine/);
  await refused(create({ options: [offer(managed, 'Managed')] }), 400, /integration/);
  assert.deepEqual(await list(), []);
  assert.equal(discord.messages.length, 0);
  assert.equal((await helper.create()).status, 201);
});

test('S20.3 a role that has moved above the bot is not given, and nothing is taken for it', async (t) => {
  const { discord, made, choose, held } = await running(t);
  const view = await made({ onePick: true });
  await choose(view, `selfrole:${red}`);
  discord.extraRoles.find((one) => one.id === blue)!.position = 15;
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(blue, 'Blue', 15) });
  await wait(50);
  assert.match(await choose(view, `selfrole:${blue}`), /could not give or take <@&802>/);
  assert.deepEqual(held(), [red]);
});

test('S20.4 editing changes the posted message, and removing it deletes the message', async (t) => {
  const { discord, made, update, remove, list, shown, buttons, choose, held } = await running(t);
  const view = await made();
  const changed = await update(view.id, { text: 'Pick one', onePick: true, options: [offer(blue, 'Sky')] });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(discord.messages.length, 1);
  assert.equal(shown(view.messageId)?.content, 'Pick one');
  assert.deepEqual(buttons(shown(view.messageId)?.components).map((one) => one.label), ['Sky']);
  // A press on what it offered before changes nothing.
  assert.match(await choose(view, `selfrole:${red}`), /no longer offers that/);
  assert.deepEqual(held(), []);

  const style = await update(view.id, { style: 'menu' });
  assert.equal(style.status, 400, style.text);
  const gone = await remove(view.id);
  assert.equal(gone.status, 200, gone.text);
  assert.equal(discord.messages.length, 0);
  assert.deepEqual(await list(), []);
});

test('S20.4 moving it to another channel posts it there and deletes the old one', async (t) => {
  const { discord, made, update } = await running(t);
  const view = await made();
  const moved = await update(view.id, { channelId: discord.office.id });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(discord.messages.length, 0);
  assert.equal(discord.office.messages.length, 1);
  assert.equal(moved.json().messageId, discord.office.messages[0]?.id);
});

test('S20.4 a message deleted by hand is marked as gone', async (t) => {
  const { discord, made, list } = await running(t);
  const view = await made();
  discord.dispatch('MESSAGE_DELETE', { id: view.messageId, channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
});

test('S20.4 the dashboard posts, changes and removes', async (t) => {
  const { discord, person, running: bot, shown } = await running(t);
  const page = await openPage(t, person, '#/servers/100');
  const section = page.one((one) => one.attributes.get('id') === 'selfRoles');
  assert.match(section.text, /There are no such messages\./);
  section.named('selfRoleChannel').value = discord.channelId;
  section.named('selfRoleText').value = 'From the page';
  section.named('selfRoleStyle').value = 'buttons';
  section.named(`offer-${red}`).checked = true;
  section.named(`emoji-${red}`).value = ' 🔴 ';
  await section.button('Post message').click();
  assert.match(section.text, /Posted\./);
  const [message] = bot.discord.messages;
  assert.equal(message?.content, 'From the page');
  await section.button('Change').click();
  section.named('selfRoleText').value = 'Changed on the page';
  await section.button('Save changes').click();
  assert.equal(shown(message!.id)?.content, 'Changed on the page');
  await section.button('Remove').click();
  assert.match(section.text, /Removed\./);
  assert.equal(discord.messages.length, 0);
});

test('S20.5 the preview of a clear says how many of these messages the channel holds', async (t) => {
  const { discord, made, ask } = await running(t);
  discord.post(3);
  assert.doesNotMatch((await ask()).reply.text, /choose roles/);
  await made();
  await made({ style: 'menu' });
  assert.match((await ask()).reply.text, /This channel holds 2 messages where members choose roles\./);
});

test('S20.5 a clear that deletes such a message leaves it marked as gone', async (t) => {
  const { discord, made, clear, list } = await running(t);
  const view = await made();
  await clear();
  assert.equal(discord.messages.length, 0);
  // Discord tells the bot of each message it deletes.
  discord.dispatch('MESSAGE_DELETE_BULK', { ids: [view.messageId], channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
});

test('S20.6 a 26th option and a 51st message are refused', async (t) => {
  const { discord, create, list } = await running(t);
  const many = Array.from({ length: 26 }, (_, i) => offer(String(900 + i) as Snowflake, `Role ${i}`));
  const over = await create({ options: many });
  assert.equal(over.status, 400, over.text);
  assert.match(over.text, /at most 25/);
  for (let i = 0; i < 50; i += 1) assert.equal((await create()).status, 201);
  const last = await create();
  assert.equal(last.status, 429, last.text);
  assert.equal((await list()).length, 50);
  assert.equal(discord.messages.length, 50);
});

/** Also lets the bot manage channels. `replace` recreates a channel and answers the new one. */
async function recreating(t: TestContext) {
  const bot = await running(t);
  const { discord, ask, text } = bot;
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | (1n << 4n));
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  const room = discord.addChannel('plans');
  const replace = async () => {
    const { token, confirm } = await ask(owner, 'clear', { method: 'recreate', channel: room.id });
    assert.notEqual(confirm, '', text(token));
    discord.press(owner, confirm, token);
    await until('the report', () => /^Replaced/.test(text(token) ?? ''), 10_000);
    return discord.others.find((one) => one.name === 'plans')!.id;
  };
  return { ...bot, room, replace };
}

/** Holds back the next request of this kind until `release` is called, then gives it `answer` if there is one. */
function hold(discord: Running['discord'], method: string, path: RegExp, answer: { status: number; body: unknown } | null = null) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  discord.intercept = async (request) => {
    if (!held && request.method === method && path.test(request.path)) {
      held = true;
      await gate;
      return answer;
    }
    return null;
  };
  return { waiting: () => until('the held request', () => held), release: () => release() };
}

test('S20.5 a recreate leaves the record on the new channel, marked as gone', async (t) => {
  const { room, replace, made, list } = await recreating(t);
  await made({ channelId: room.id });
  const next = await replace();
  assert.notEqual(next, room.id);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing]), [[next, true]]);
});

test('S20.4 a recreate that happens while a change is being saved is not undone', async (t) => {
  const { discord, room, replace, made, update, list } = await recreating(t);
  const view = await made({ channelId: room.id });
  const held = hold(discord, 'PATCH', /\/messages\/\d+$/);
  const changing = update(view.id, { channelId: room.id, text: 'Changed' });
  await held.waiting();
  const next = await replace();
  held.release();
  assert.equal((await changing).status, 200);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing, one.text]), [[next, true, 'Changed']]);
});

test('S20.4 a recreate that happens while a message is being posted is not undone', async (t) => {
  const { discord, room, replace, create, list } = await recreating(t);
  // Discord took the message before the channel went, and its answer is still on the way.
  const held = hold(discord, 'POST', new RegExp(`^/channels/${room.id}/messages$`), { status: 200, body: { id: '900000000000000001' } });
  const making = create({ channelId: room.id });
  await held.waiting();
  const next = await replace();
  held.release();
  assert.equal((await making).status, 201);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing]), [[next, true]]);
});

test('S20.4 a deletion noticed while a change is being saved stands', async (t) => {
  const { discord, made, update, list } = await running(t);
  const view = await made();
  const held = hold(discord, 'PATCH', /\/messages\/\d+$/);
  const changing = update(view.id, { text: 'Changed' });
  await held.waiting();
  discord.dispatch('MESSAGE_DELETE', { id: view.messageId, channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
  held.release();
  assert.equal((await changing).status, 200);
  assert.equal((await list())[0]?.missing, true);
});

test('S20.2 when the other role cannot be given, the one that was taken comes back', async (t) => {
  const { discord, made, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [red]);
  const view = await made({ onePick: true });
  discord.intercept = (request) => (request.method === 'PUT' && request.path.endsWith(`/roles/${blue}`) ? { status: 403, body: { code: 50013, message: 'refused' } } : null);
  assert.match(await choose(view, `selfrole:${blue}`), /could not give or take <@&802>/);
  assert.deepEqual(held(), [red]);
});

test('S20.2 when the other role may have been given after all, nothing is given back', async (t) => {
  const { discord, made, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [red]);
  const view = await made({ onePick: true });
  // Discord gives the role and then fails to say so.
  discord.intercept = (request) => {
    if (request.method !== 'PUT' || !request.path.endsWith(`/roles/${blue}`)) return null;
    discord.memberRoles.set(discord.member, [...held(), blue]);
    return { status: 502, body: {} };
  };
  await choose(view, `selfrole:${blue}`);
  assert.deepEqual(held(), [blue]);
});

test('S20 an emoji is one emoji', async (t) => {
  const { create } = await running(t);
  for (const emoji of ['🔴', '❤', '1️⃣', '🇧🇬', '👨‍👩‍👧', '<:party:12345678901234567>']) {
    assert.equal((await create({ options: [offer(red, 'Red', emoji)] })).status, 201, emoji);
  }
  for (const emoji of ['🔴🔵', '1🔴', '©', '®', '™', '🇧', '\u20E3', 'x']) {
    assert.equal((await create({ options: [offer(red, 'Red', emoji)] })).status, 400, emoji);
  }
});

test('S20.4 the dashboard keeps a channel it cannot list while the message is changed', async (t) => {
  const { discord, person, made } = await running(t);
  const room = discord.addChannel('plans');
  await made({ channelId: room.id });
  discord.removeChannel(room);
  const page = await openPage(t, person, '#/servers/100');
  const section = page.one((one) => one.attributes.get('id') === 'selfRoles');
  await section.button('Change').click();
  assert.match(section.text, /A channel you cannot see/);
  assert.equal(section.named('selfRoleChannel').value, room.id);
});
